import {
  imageGenerationEnabled,
  imageGenerationInstructions,
  stripImageGenerationInstructions,
} from '../media/image-generation.policy';
import { validateMediaIds } from '../media/media-analysis.service';
import { responseVisibleTokens } from '../utils/response-length';
import { periodContextCompressionMessages } from './context-compression';
import {
  monthlyCapsuleSnapshot,
  monthFragmentSource,
} from './monthly-capsule-context';
import { ActiveMemoryCommitmentV2Dto } from '../dto/extract-assistant-memory-capsule-v2.dto';
import { NEMORY_COMMON_INSTRUCTIONS } from '../utils/journal-response-instructions';
import { buildNemoryCapabilitiesPrompt } from '../utils/nemory-capabilities';
import {
  periodicAnalysisBudgets,
  PERIODIC_HISTORY_STOP_REMAINING_TOKENS,
} from './periodic-analysis.budgets';
import {
  weeklyCapsuleSnapshot,
  yearlyCapsuleSnapshot,
} from './weekly-capsule-context';
import { TokenType } from 'src/tokens/types';
import { writeContextAudit } from 'src/logs/context-audit';
import {
  dailyCapsuleMessages,
  dailyCapsuleCompressionMessages,
  dailyCapsuleReductionPercent,
  dailyCapsuleProseBudget,
  parseDailyCapsule,
  dailySourceObservations,
  withDailySourceObservations,
} from './daily-capsule';
import { getModelPriceCredits } from 'src/plans/types/credits';
import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AiService, AiResponseRequest } from '../ai.service';
import {
  buildResponseSystemMessages,
  refreshSavedResponseInstructions,
  plannerCreationResponseInstruction,
} from '../utils/response-system-prompt';
import {
  buildOpenAiPromptCacheKey,
  getGrowingPromptCacheMessageIndexes,
} from '../utils/openai-prompt-cache';
import {
  estimateResponseOutputTokens,
  qwenThinkingBudget,
} from '../utils/response-reasoning';
import { AiProvider, MODEL_REGISTRY } from '../types/providers';
import { AiCreditCycleService } from 'src/subscriptions/ai-credit-cycle.service';
import { SubscriptionUsageService } from 'src/subscriptions/subscription-usage.service';
import { UsersService } from 'src/users/users.service';
import { AiModel, normalizeAiModel } from 'src/users/types';
import type { OpenAiMessage } from '../types';
import { PeriodicAnalysisDto } from './periodic-analysis.dto';
import {
  buildPeriodicAnalysisTask,
  buildPeriodicAnalysisDialogTask,
} from './periodic-analysis.prompt';
import {
  analysisSourceHash,
  analysisLocalTime,
  periodicReportTimeReference,
  localizeAnalysisInstants,
  HistoryCapsule,
  parseAnalysisResult,
  selectAnalysisHistory,
  validateAnalysisPeriod,
} from './periodic-analysis.context';

export type AnalysisStream = {
  signal: AbortSignal;
  onText: (text: string) => void;
};

export type SavedResult = {
  dialogContext?: { text: string; [key: string]: unknown };
  version: 1;
  promptVersion?: 2;
  text: string;
  incomplete?: boolean;
  capsule: string;
  briefMemory?: string;
  briefMemoryUpdatedAt?: string;
  briefMemoryThroughDialogId?: string;
  asOf: string;
  prompt: OpenAiMessage[];
  response: string;
  credits: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  capsuleGeneration?: {
    model: AiModel;
    status: 'ready' | 'over_budget' | 'failed';
    tokens?: number;
    sparseReason?: string;
    credits: number;
    attempts?: number;
    originalTokens?: number;
    reductionPercent?: number;
    maxTokens?: number;
    retryAboveTokens?: number;
    targetTokens?: number;
    characters?: number;
    maxCharacters?: number;
    targetCharacters?: number;
  };
  dialogs: {
    id: string;
    // Optional for compatibility with previously saved conversations.
    createdAt?: string;
    question: string;
    mediaIds?: string[];
    answer: string;
    incomplete?: boolean;
    raw: string;
    credits: number;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    estimated: boolean;
  }[];
  dialogPending?: string;
  failedDialogs?: string[];
};

@Injectable()
export class PeriodicAnalysisService {
  constructor(
    private readonly ai: AiService,
    private readonly users: UsersService,
    private readonly cycles: AiCreditCycleService,
    private readonly subscriptionUsage: SubscriptionUsageService,
  ) {}

  private creationDate(value?: string): Date {
    const date = new Date(value ?? Date.now());
    if (!Number.isFinite(date.getTime()))
      throw new BadRequestException('Invalid creation time');
    return date;
  }

  // Legacy read routes expose no server content. The device owns the reports.
  get(_userId: number, _id: string): Promise<never> {
    return Promise.reject(new GoneException('ANALYSIS_LOCAL_ONLY'));
  }
  list(_userId: number, end: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new BadRequestException();
    return Promise.resolve([]);
  }
  private history(dto: PeriodicAnalysisDto) {
    const history: HistoryCapsule[] = [];
    let candidates = (dto.previousAnalyses ?? []).filter(
      (row) =>
        (!['week', 'month', 'year'].includes(dto.kind) ||
          row.kind === dto.kind) &&
        row.capsule.trim() &&
        row.timezone === dto.timezone &&
        row.start <= row.end &&
        Date.parse(row.createdAt) <= Date.parse(dto.asOf),
    );
    candidates.sort(
      (a, b) =>
        b.end.localeCompare(a.end) || b.createdAt.localeCompare(a.createdAt),
    );
    if (dto.kind === 'year') {
      const previousYear = Number(dto.start.slice(0, 4)) - 1;
      candidates = candidates
        .filter(
          (row) =>
            row.start === `${previousYear}-01-01` &&
            row.end === `${previousYear}-12-31`,
        )
        .slice(0, 1);
    }
    if (dto.kind === 'day') {
      const days = candidates.filter(
        (row) => row.kind === 'day' && row.end < dto.start,
      );
      const oldestDay = days.reduce(
        (start, row) => (row.start < start ? row.start : start),
        dto.start,
      );
      // Keep daily detail. Weeks are older background, never replacements
      // for available days or fillers overlapping the daily history span.
      candidates = [
        ...days,
        ...candidates.filter(
          (row) => row.kind === 'week' && row.end < oldestDay,
        ),
      ];
    }
    for (const row of selectAnalysisHistory(
      candidates,
      dto.start,
      Number.MAX_SAFE_INTEGER,
    )) {
      const capsule = {
        start: row.start,
        end: row.end,
        kind: row.kind,
        capsule: row.capsule,
      };
      history.push(capsule);
    }
    return history;
  }

  private async analysisMessages(
    userId: number,
    user: NonNullable<Awaited<ReturnType<UsersService['findById']>>>,
    dto: PeriodicAnalysisDto,
    model: AiModel,
    estimating = false,
    preparedSnapshot?: Record<string, unknown>,
  ) {
    const plan = await this.subscriptionUsage.getEffectiveAiBasePlanId(userId);
    const budgets = periodicAnalysisBudgets(plan);
    const visibleTokens = responseVisibleTokens(plan, dto.kind);
    const capsulePolicy = {
      day: budgets.dayCapsule,
      week: budgets.weekCapsule,
      month: budgets.monthCapsule,
      year: budgets.yearCapsule,
    }[dto.kind];
    const weekSnapshot =
      dto.kind === 'week' ? weeklyCapsuleSnapshot(dto, estimating) : null;
    const yearSnapshot =
      dto.kind === 'year' ? yearlyCapsuleSnapshot(dto, estimating) : null;
    const monthSnapshot =
      dto.kind === 'month' ? monthlyCapsuleSnapshot(dto, estimating) : null;
    const snapshot = localizeAnalysisInstants(
      preparedSnapshot ??
        weekSnapshot ??
        yearSnapshot ??
        monthSnapshot ??
        dto.snapshot,
      dto.timezone,
    );
    const contextMessage = (history: HistoryCapsule[]): OpenAiMessage => ({
      role: 'user',
      content: JSON.stringify({
        activeCommitments: dto.activeCommitments ?? [],
        activeScheduledReminders: dto.activeScheduledReminders ?? [],
        kind: dto.kind,
        start: dto.start,
        end: dto.end,
        timezone: dto.timezone,
        asOf: dto.asOf,
        language: user.settings.conversationLanguage,
        snapshot,
        note: dto.note ?? '',
        previousAnalyses: history,
      }),
    });
    const candidates = this.history(dto);
    const contextTokenLimit = budgets.context[dto.kind];
    const currentPeriodTokens = this.ai.countOpenAiTokens(
      [contextMessage([])],
      model,
    );
    const overBudget =
      contextTokenLimit !== null && currentPeriodTokens > contextTokenLimit;
    const history: HistoryCapsule[] = [];
    let contextTokens = currentPeriodTokens;
    if (dto.kind === 'year' && !overBudget && !preparedSnapshot) {
      // All current months plus one saved previous year are indivisible evidence.
      history.push(...candidates);
      contextTokens = this.ai.countOpenAiTokens(
        [contextMessage(history)],
        model,
      );
    } else if (!overBudget) {
      for (const candidate of candidates) {
        if (
          contextTokenLimit !== null &&
          contextTokenLimit - contextTokens <
            PERIODIC_HISTORY_STOP_REMAINING_TOKENS
        )
          break;
        // Keep the last prior-period capsule whole, even when it crosses the
        // nominal ceiling. The next iteration stops without looking for a fit.
        if (
          preparedSnapshot &&
          this.ai.countOpenAiTokens(
            [contextMessage([...history, candidate])],
            model,
          ) > contextTokenLimit
        )
          break;
        history.push(candidate);
        contextTokens = this.ai.countOpenAiTokens(
          [contextMessage(history)],
          model,
        );
      }
    }
    writeContextAudit('period.context.selection', {
      traceId: dto.requestId,
      kind: dto.kind,
      start: dto.start,
      end: dto.end,
      contextTokenLimit,
      currentPeriodTokens,
      contextTokens,
      selectionStopRemainingTokens: PERIODIC_HISTORY_STOP_REMAINING_TOKENS,
      contextOverageTokens:
        contextTokenLimit === null
          ? 0
          : Math.max(0, contextTokens - contextTokenLimit),
      status:
        dto.kind === 'year' && contextTokens > contextTokenLimit
          ? 'soft_context_over_budget'
          : overBudget
            ? 'current_period_over_budget'
            : 'ready',
      excludedPreviousPeriods: candidates.slice(history.length).map((row) => ({
        kind: row.kind,
        start: row.start,
        end: row.end,
        reason: overBudget ? 'current_period_over_budget' : 'context_budget',
      })),
      previousPeriods: history.map((row) => ({
        kind: row.kind,
        start: row.start,
        end: row.end,
      })),
      ...(weekSnapshot
        ? {
            coverage: weekSnapshot.dailyCapsules.map((row) => row.start),
            missingDays: weekSnapshot.missingDays,
          }
        : {}),
      ...(yearSnapshot
        ? {
            coverage: yearSnapshot.monthlyCapsules.map((row) => row.start),
            missingMonths: yearSnapshot.missingMonths,
          }
        : {}),
      ...(monthSnapshot
        ? {
            weeks: monthSnapshot.weeklyCapsules.map((row) => ({
              start: row.start,
              end: row.end,
            })),
            fragments: monthSnapshot.dayFragments.map((row) => ({
              start: row.start,
              end: row.end,
              days: row.days,
            })),
            missingDays: monthSnapshot.missingDays,
          }
        : {}),
    });
    // Context budgets are preparation guides, never a reason to reject evidence.
    // Free callers report overflow; only Generate may pay for compression.
    const [systemMessage, profileMessage] = await this.systemPrompt(
      userId,
      user,
      dto,
      visibleTokens,
    );
    const evidence = contextMessage(history);
    // Preserve the two-message report contract: downstream preparation and
    // released clients read the JSON evidence from prompt[1].
    const messages: OpenAiMessage[] = [
      systemMessage,
      {
        ...evidence,
        content: JSON.stringify({
          ...(JSON.parse(evidence.content) as Record<string, unknown>),
          ...(profileMessage ? { profile: profileMessage.content } : {}),
        }),
      },
    ];
    return {
      messages,
      capsulePolicy,
      visibleTokens,
      qwenBudget: qwenThinkingBudget(plan),
      contextTokens,
      contextTokenLimit,
      needsCompression: overBudget,
      canAddHistory:
        dto.kind !== 'year' &&
        !overBudget &&
        (contextTokenLimit === null ||
          contextTokenLimit - contextTokens >=
            PERIODIC_HISTORY_STOP_REMAINING_TOKENS),
    };
  }

  private contextCompression(prompt: OpenAiMessage[], limit: number) {
    const context = JSON.parse(prompt[1].content) as Record<string, unknown>;
    const target = Math.max(512, Math.floor(limit * 0.75));
    return {
      messages: periodContextCompressionMessages(
        {
          kind: context.kind,
          start: context.start,
          end: context.end,
          timezone: context.timezone,
          asOf: context.asOf,
          snapshot: context.snapshot,
        },
        target,
      ),
      outputLimit: target + 8192,
    };
  }
  private async systemPrompt(
    userId: number,
    user: NonNullable<Awaited<ReturnType<UsersService['findById']>>>,
    dto: PeriodicAnalysisDto,
    visibleTokens = responseVisibleTokens(null, dto.kind),
  ) {
    const asOfLocal = analysisLocalTime(dto.asOf, dto.timezone);
    return buildResponseSystemMessages({
      mode: 'entry',
      uiLocale: user.settings.lang,
      sharedBlocks: { developerMarker: false },
      imageReferences: dto.imageReferencesSupported === true,
      imageActions: dto.imageActionsSupported === true,
      plannerCreation: dto.plannerCreationSupported === true,
      plannerCreationVersion: dto.plannerCreationVersion,
      eventWeeklyIntervalSupported: dto.eventWeeklyIntervalSupported === true,
      plannerChangesSupported:
        dto.plannerChatActions === true && dto.plannerChangesSupported === true
          ? 'chat'
          : dto.plannerChangesSupported === true,
      reminderRecurrence: dto.reminderRecurrenceSupported === true,
      imageGeneration:
        dto.imageGenerationSupported === true && imageGenerationEnabled(),
      userName: user.name,
      timeContext: {
        timeZone: dto.timezone,
        nowLocalText: asOfLocal,
        locale:
          user.settings.conversationLanguage ?? user.settings.lang ?? 'en',
      },
      aboutMe: '',
      metricsBlock: '',
      goalsPrompt: '',
      // This task owns its length limits; retain the user's qualitative style.
      stylesBlock: await this.ai.getStylesBlock(userId, 'entry', {
        includeLengthExecution: false,
        compact: 'minimal',
      }),
      languageBlock: this.ai.buildLanguageBlock(
        user.settings.conversationLanguage,
        { compact: true },
      ),
      dialogResponseDiscipline: '',
      isFirstEntry: false,
      generateShortReflection: false,
      task: {
        ...buildPeriodicAnalysisTask(dto.kind, visibleTokens),
        timeReference: periodicReportTimeReference(dto, asOfLocal),
      },
    });
  }

  // Domain adapter only: provider dispatch, cancellation and billing live in AiService.executeResponse.
  private responseRequest({
    userId,
    model,
    messages,
    languageBlock,
    reportId,
    requestId,
    outputLimit,
    mode,
    stream,
    kind,
    webSearchSupported = false,
    plannerCreationVersion,
    plannerChangesSupported,
  }: {
    userId: number;
    model: AiModel;
    messages: OpenAiMessage[];
    languageBlock?: string;
    reportId: string;
    requestId: string;
    outputLimit: number;
    kind: PeriodicAnalysisDto['kind'];
    mode: 'entry' | 'dialog';
    stream?: AnalysisStream;
    webSearchSupported?: boolean;
    plannerCreationVersion?: number;
    eventWeeklyIntervalSupported?: boolean;
    plannerChangesSupported?: boolean | 'chat';
  }): AiResponseRequest {
    return {
      userId,
      model,
      mode,
      messages,
      responseLanguageBlock: languageBlock,
      response: {
        format: mode === 'entry' ? 'json' : 'text',
        stream: true,
        textField: mode === 'entry' ? 'text' : undefined,
      },
      onToken: stream?.onText ?? (() => {}),
      cache: {
        key: buildOpenAiPromptCacheKey({
          modelId: MODEL_REGISTRY[model].providerModelId,
          scope: 'period-analysis',
          userId,
          resourceId: reportId,
        }),
        openAiPrefix: messages[0].content,
        anthropicPrefix: messages[0].content,
        messageIndexes: getGrowingPromptCacheMessageIndexes(messages, 1),
      },
      runtime: {
        signal: stream?.signal,
        plannerReview:
          !!plannerChangesSupported && plannerCreationVersion === 2,
        outputLimit,
        outputPurpose: 'tier_response',
        webSearchSupported: webSearchSupported === true,
      },
      accounting: {
        traceId: requestId,
        operation:
          mode === 'entry'
            ? 'generate_periodic_analysis_response'
            : 'generate_periodic_analysis_dialog_response',
        tokenType:
          mode === 'dialog'
            ? {
                day: TokenType.DAILY_ANALYSIS_DIALOG,
                week: TokenType.WEEKLY_ANALYSIS_DIALOG,
                month: TokenType.MONTHLY_ANALYSIS_DIALOG,
                year: TokenType.YEARLY_ANALYSIS_DIALOG,
              }[kind]
            : kind === 'day'
              ? TokenType.DAILY_ANALYSIS
              : kind === 'week'
                ? TokenType.WEEKLY_ANALYSIS
                : kind === 'year'
                  ? TokenType.YEARLY_ANALYSIS
                  : TokenType.MONTHLY_ANALYSIS,
        cycleComplete: mode === 'dialog' && plannerCreationVersion !== 2,
        promptMessages: messages.map((message) => message.content),
      },
    };
  }

  private dailyEvidence(dto: PeriodicAnalysisDto) {
    const text =
      dto.kind === 'day'
        ? dailySourceObservations(dto.snapshot, dto.timezone)
        : '';
    return {
      text,
      tokens: text ? this.ai.countStringTokens([text], AiModel.GPT_6_LUNA) : 0,
    };
  }

  async estimate(userId: number, dto: PeriodicAnalysisDto) {
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Analysis account changed');
    validateAnalysisPeriod(dto);
    const user = await this.users.findById(userId, ['settings']);
    if (!user) throw new NotFoundException();
    const model = normalizeAiModel(user.settings.aiModel);
    const {
      messages,
      capsulePolicy,
      visibleTokens,
      qwenBudget,
      needsCompression,
      contextTokenLimit,
    } = await this.analysisMessages(userId, user, dto, model, true);
    const inputTokens = this.ai.countOpenAiTokens(messages, model);
    const outputLimit = estimateResponseOutputTokens(
      MODEL_REGISTRY[model].providerModelId,
      visibleTokens,
      'tier_response',
      qwenBudget,
    );
    const rates = getModelPriceCredits(model, inputTokens);
    let estimatedMaxCredits =
      Math.ceil(
        (inputTokens * Math.max(rates.inPer1M, rates.cacheWriteInPer1M)) /
          1000000,
      ) + Math.ceil((outputLimit * rates.outPer1M) / 1000000);
    if (needsCompression) {
      const preparation = this.contextCompression(messages, contextTokenLimit);
      const input = this.ai.countOpenAiTokens(
        preparation.messages,
        AiModel.GPT_6_LUNA,
      );
      const prices = getModelPriceCredits(AiModel.GPT_6_LUNA, input);
      estimatedMaxCredits +=
        Math.ceil((input * prices.inPer1M) / 1000000) +
        Math.ceil((preparation.outputLimit * prices.outPer1M) / 1000000);
    }
    const evidence = this.dailyEvidence(dto);
    const capsuleInput =
      this.ai.countOpenAiTokens(
        dailyCapsuleMessages(messages, '', evidence, capsulePolicy),
        AiModel.GPT_6_LUNA,
      ) + outputLimit;
    const capsuleRates = getModelPriceCredits(AiModel.GPT_6_LUNA, capsuleInput);
    estimatedMaxCredits +=
      Math.ceil((capsuleInput * capsuleRates.inPer1M) / 1000000) +
      Math.ceil((capsulePolicy.outputLimit * capsuleRates.outPer1M) / 1000000);
    // Maximum includes one conditional compression of the generated capsule only.
    const retryInput =
      this.ai.countOpenAiTokens(
        dailyCapsuleCompressionMessages(
          '',
          capsulePolicy.outputLimit,
          evidence,
          capsulePolicy,
        ),
        AiModel.GPT_6_LUNA,
      ) +
      capsulePolicy.outputLimit +
      evidence.tokens;
    const retryRates = getModelPriceCredits(AiModel.GPT_6_LUNA, retryInput);
    estimatedMaxCredits +=
      Math.ceil((retryInput * retryRates.inPer1M) / 1000000) +
      Math.ceil((capsulePolicy.outputLimit * retryRates.outPer1M) / 1000000);
    const fragments =
      dto.kind === 'month' &&
      dto.snapshot.source === 'weekly_capsules_and_day_fragments'
        ? (dto.snapshot.dayFragments as {
            capsule?: string;
            dailyCapsules?: unknown[];
          }[])
        : [];
    const fragmentPolicy = periodicAnalysisBudgets(
      await this.subscriptionUsage.getEffectiveAiBasePlanId(userId),
    ).weekCapsule;
    for (const fragment of fragments) {
      if (fragment.capsule?.trim()) continue;
      const source = monthFragmentSource({
        ...dto,
        snapshot: { dailyCapsules: fragment.dailyCapsules },
      });
      const messages: OpenAiMessage[] = [
        { role: 'user', content: JSON.stringify(source) },
      ];
      const input = this.ai.countOpenAiTokens(
        dailyCapsuleMessages(messages, '', evidence, fragmentPolicy),
        AiModel.GPT_6_LUNA,
      );
      const retry =
        this.ai.countOpenAiTokens(
          dailyCapsuleCompressionMessages(
            '',
            fragmentPolicy.outputLimit,
            evidence,
            fragmentPolicy,
          ),
          AiModel.GPT_6_LUNA,
        ) + fragmentPolicy.outputLimit;
      const prices = getModelPriceCredits(AiModel.GPT_6_LUNA, input);
      estimatedMaxCredits += Math.ceil(
        ((input + retry) * prices.inPer1M +
          2 * fragmentPolicy.outputLimit * prices.outPer1M) /
          1000000,
      );
    }
    return {
      model,
      inputTokens,
      outputLimit,
      estimatedMaxCredits,
      sourceHash: analysisSourceHash(dto, model),
      needsCompression,
      ...(fragments.some((row) => !row.capsule?.trim())
        ? { inputIncludesUncompressedFragments: true }
        : {}),
    };
  }

  async generate(
    userId: number,
    dto: PeriodicAnalysisDto,
    stream?: AnalysisStream,
  ) {
    stream?.signal.throwIfAborted();
    const createdAt = this.creationDate(dto.createdAt);
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Analysis account changed');
    validateAnalysisPeriod(dto);
    const user = await this.users.findById(userId, ['settings']);
    if (!user) throw new NotFoundException();
    const model = normalizeAiModel(user.settings.aiModel);
    let prepared = await this.analysisMessages(userId, user, dto, model);
    stream?.signal.throwIfAborted();
    if (!(await this.cycles.claimExecution(userId, dto.requestId)))
      throw new ConflictException('ANALYSIS_REQUEST_ALREADY_STARTED');
    let preparationUsage = {
      credits: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    };
    if (prepared.needsCompression) {
      stream?.signal.throwIfAborted();
      const compression = this.contextCompression(
        prepared.messages,
        prepared.contextTokenLimit,
      );
      writeContextAudit('period.context.compression_started', {
        traceId: dto.requestId,
        kind: dto.kind,
        contextTokens: prepared.contextTokens,
        contextTokenLimit: prepared.contextTokenLimit,
      });
      const compressed = await this.ai.executeResponse({
        userId,
        model: AiModel.GPT_6_LUNA,
        mode: 'entry',
        messages: compression.messages,
        response: { format: 'json', stream: false },
        onToken: () => {},
        runtime: {
          signal: stream?.signal,
          outputLimit: compression.outputLimit,
          outputPurpose: 'period_context',
        },
        accounting: {
          traceId: dto.requestId,
          operation: 'compress_periodic_analysis_context',
          tokenType: {
            day: TokenType.DAILY_ANALYSIS,
            week: TokenType.WEEKLY_ANALYSIS,
            month: TokenType.MONTHLY_ANALYSIS,
            year: TokenType.YEARLY_ANALYSIS,
          }[dto.kind],
          cycleComplete: false,
          promptMessages: compression.messages.map(
            (message) => message.content,
          ),
        },
      });
      stream?.signal.throwIfAborted();
      let context: unknown;
      try {
        const parsed: unknown = JSON.parse(compressed.fullText);
        if (parsed && typeof parsed === 'object' && 'context' in parsed)
          context = parsed.context;
      } catch {
        /* Invalid source cannot become evidence. */
      }
      if (
        typeof context !== 'string' ||
        !context.trim() ||
        compressed.finishReason === 'length' ||
        compressed.finishReason === 'max_tokens'
      )
        throw new BadRequestException('ANALYSIS_CONTEXT_COMPRESSION_FAILED');
      preparationUsage = {
        credits: compressed.credits,
        inputTokens: compressed.inputTokens,
        cachedInputTokens: compressed.cachedInputTokens,
        outputTokens: compressed.outputTokens,
      };
      // Re-select available history against the prepared source. A completed result
      // above the guide is still valid; do not loop or discard source sentences.
      prepared = await this.analysisMessages(userId, user, dto, model, false, {
        source: 'compressed_period_context',
        context,
      });
      writeContextAudit('period.context.compression_completed', {
        traceId: dto.requestId,
        kind: dto.kind,
        contextTokens: prepared.contextTokens,
        contextTokenLimit: prepared.contextTokenLimit,
        ...preparationUsage,
      });
    }
    stream?.signal.throwIfAborted();
    const { messages: prompt, capsulePolicy, visibleTokens } = prepared;
    const generated = await this.ai.executeResponse(
      this.responseRequest({
        userId,
        model,
        messages: prompt,
        languageBlock: this.ai.buildLanguageBlock(
          user.settings.conversationLanguage,
        ),
        reportId: dto.requestId,
        requestId: dto.requestId,
        outputLimit: visibleTokens,
        mode: 'entry',
        kind: dto.kind,
        stream,
        webSearchSupported: dto.webSearchSupported === true,
        plannerCreationVersion: dto.plannerCreationVersion,
        eventWeeklyIntervalSupported: dto.eventWeeklyIntervalSupported === true,
        plannerChangesSupported:
          dto.plannerChatActions === true &&
          dto.plannerChangesSupported === true
            ? 'chat'
            : dto.plannerChangesSupported === true,
      }),
    );
    const incomplete =
      generated.finishReason === 'length' ||
      generated.finishReason === 'max_tokens';
    const content = parseAnalysisResult(
      generated.fullText,
      dto.kind,
      true,
      incomplete,
    );
    const result: SavedResult = {
      version: 1,
      promptVersion: 2,
      ...content,
      ...(incomplete ? { incomplete: true } : {}),
      asOf: dto.asOf,
      prompt,
      response: generated.fullText,
      credits: generated.credits + preparationUsage.credits,
      inputTokens: generated.inputTokens + preparationUsage.inputTokens,
      cachedInputTokens:
        generated.cachedInputTokens + preparationUsage.cachedInputTokens,
      outputTokens: generated.outputTokens + preparationUsage.outputTokens,
      dialogs: [],
    };
    if (incomplete) {
      this.ai.completeAiPromptUsageCycle(
        dto.requestId,
        `${dto.kind}_analysis_incomplete`,
      );
    } else {
      await this.generateCapsule({
        userId,
        dto,
        prompt,
        capsulePolicy,
        result,
        stream,
      });
    }
    return {
      id: dto.requestId,
      kind: dto.kind,
      start: dto.start,
      end: dto.end,
      timezone: dto.timezone,
      sourceHash: analysisSourceHash(dto, model),
      model,
      status: 'completed' as const,
      createdAt: createdAt.toISOString(),
      ...result,
    };
  }

  private weekCapsuleSource(dto: PeriodicAnalysisDto): OpenAiMessage[] {
    return [
      {
        role: 'user',
        content: JSON.stringify({
          kind: dto.kind,
          start: dto.start,
          end: dto.end,
          timezone: dto.timezone,
          asOf: dto.asOf,
          snapshot: weeklyCapsuleSnapshot(dto),
          ...(dto.note?.trim() ? { note: dto.note } : {}),
        }),
      },
    ];
  }

  /** A source-only partial week, never a fabricated weekly report. Stored on device by the caller. */
  async compressMonthFragment(userId: number, dto: PeriodicAnalysisDto) {
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Analysis account changed');
    if (dto.kind !== 'month') throw new BadRequestException('MONTH_REQUIRED');
    validateAnalysisPeriod(dto, Date.now(), true);
    const source = monthFragmentSource(dto);
    if (!(await this.users.findById(userId, ['settings'])))
      throw new NotFoundException();
    const capsulePolicy = periodicAnalysisBudgets(
      await this.subscriptionUsage.getEffectiveAiBasePlanId(userId),
    ).weekCapsule;
    if (!(await this.cycles.claimExecution(userId, dto.requestId)))
      throw new ConflictException('ANALYSIS_REQUEST_ALREADY_STARTED');
    const result: SavedResult = {
      version: 1,
      text: '',
      capsule: '',
      asOf: dto.asOf,
      prompt: [],
      response: '',
      credits: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      dialogs: [],
    };
    await this.generateCapsule({
      userId,
      dto: { ...dto, snapshot: { source: 'month_fragment' } },
      prompt: [{ role: 'user', content: JSON.stringify(source) }],
      capsulePolicy,
      result,
    });
    return {
      requestId: dto.requestId,
      capsule: result.capsule,
      capsuleGeneration: result.capsuleGeneration,
      credits: result.credits,
      inputTokens: result.inputTokens,
      cachedInputTokens: result.cachedInputTokens,
      outputTokens: result.outputTokens,
    };
  }

  /** Free, authoritative budget check while the device selects history lazily. */
  async contextCapacity(userId: number, dto: PeriodicAnalysisDto) {
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Analysis account changed');
    validateAnalysisPeriod(dto);
    const user = await this.users.findById(userId, ['settings']);
    if (!user) throw new NotFoundException();
    const {
      contextTokens,
      contextTokenLimit,
      canAddHistory,
      needsCompression,
    } = await this.analysisMessages(
      userId,
      user,
      dto,
      normalizeAiModel(user.settings.aiModel),
      true,
    );
    return {
      contextTokens,
      contextTokenLimit,
      canAddHistory,
      needsCompression,
    };
  }

  /** Build only missing source memory. No visible analysis, comparison history or commitments. */
  async recoverCapsule(userId: number, dto: PeriodicAnalysisDto) {
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Analysis account changed');
    validateAnalysisPeriod(dto, Date.now(), true);
    const snapshot: Record<string, unknown> | null =
      dto.kind === 'week'
        ? weeklyCapsuleSnapshot(dto)
        : dto.kind === 'year'
          ? yearlyCapsuleSnapshot(dto)
          : dto.kind === 'month'
            ? monthlyCapsuleSnapshot(dto)
            : dto.snapshot;
    if (!snapshot) throw new BadRequestException('ANALYSIS_NO_DATA');
    if (dto.kind === 'day') {
      const days: unknown[] | undefined = Array.isArray(snapshot.days)
        ? snapshot.days
        : undefined;
      const day = days?.[0] as Record<string, unknown> | undefined;
      if (
        !Array.isArray(days) ||
        days.length !== 1 ||
        !day ||
        day.day !== dto.start
      )
        throw new BadRequestException('ANALYSIS_NO_DATA');
      const hasRows = (value: unknown): boolean =>
        Array.isArray(value) && value.length > 0;
      const hasDaySources = [
        'entries',
        'events',
        'tasks',
        'reminders',
        'goals',
        'habits',
      ].some((key) => hasRows(day[key]));
      const hasActions = [
        'actions',
        'milestones',
        'reminderActions',
        'completedTasks',
        'completedTaskOccurrences',
        'completedGoals',
        'notes',
        'discussionsOfEarlierEntries',
      ].some((key) => hasRows(snapshot[key]));
      const created = snapshot.plansCreatedInPeriod;
      const hasCreated =
        created &&
        typeof created === 'object' &&
        Object.values(created).some(hasRows);
      const discussion = snapshot.savedPeriodDiscussion as
        | { analysis?: string }
        | undefined;
      if (
        !hasDaySources &&
        !hasActions &&
        !hasCreated &&
        !discussion?.analysis?.trim()
      )
        throw new BadRequestException('ANALYSIS_NO_DATA');
    }
    if (!(await this.users.findById(userId, ['settings'])))
      throw new NotFoundException();
    const budgets = periodicAnalysisBudgets(
      await this.subscriptionUsage.getEffectiveAiBasePlanId(userId),
    );
    const capsulePolicy = {
      day: budgets.dayCapsule,
      week: budgets.weekCapsule,
      month: budgets.monthCapsule,
      year: budgets.yearCapsule,
    }[dto.kind];
    if (!(await this.cycles.claimExecution(userId, dto.requestId)))
      throw new ConflictException('ANALYSIS_REQUEST_ALREADY_STARTED');
    const result: SavedResult = {
      version: 1,
      text: '',
      capsule: '',
      asOf: dto.asOf,
      prompt: [],
      response: '',
      credits: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      dialogs: [],
    };
    await this.generateCapsule({
      userId,
      dto,
      capsulePolicy,
      result,
      prompt: [
        {
          role: 'user',
          content: JSON.stringify({
            kind: dto.kind,
            start: dto.start,
            end: dto.end,
            timezone: dto.timezone,
            asOf: dto.asOf,
            snapshot,
            ...(dto.note?.trim() ? { note: dto.note } : {}),
          }),
        },
      ],
    });
    return {
      requestId: dto.requestId,
      capsule: result.capsule,
      capsuleGeneration: result.capsuleGeneration,
      credits: result.credits,
      inputTokens: result.inputTokens,
      cachedInputTokens: result.cachedInputTokens,
      outputTokens: result.outputTokens,
    };
  }

  /** A new paid capsule-only attempt; no main response or server report storage. */
  async regenerateWeeklyCapsule(userId: number, dto: PeriodicAnalysisDto) {
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Analysis account changed');
    if (dto.kind !== 'week')
      throw new BadRequestException('WEEK_CAPSULE_REQUIRED');
    validateAnalysisPeriod(dto);
    const prompt = this.weekCapsuleSource(dto);
    const user = await this.users.findById(userId, ['settings']);
    if (!user) throw new NotFoundException();
    const capsulePolicy = periodicAnalysisBudgets(
      await this.subscriptionUsage.getEffectiveAiBasePlanId(userId),
    ).weekCapsule;
    if (!(await this.cycles.claimExecution(userId, dto.requestId)))
      throw new ConflictException('ANALYSIS_REQUEST_ALREADY_STARTED');
    const result: SavedResult = {
      version: 1,
      text: '',
      capsule: '',
      asOf: dto.asOf,
      prompt: [],
      response: '',
      credits: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      dialogs: [],
    };
    await this.generateCapsule({ userId, dto, prompt, capsulePolicy, result });
    return {
      requestId: dto.requestId,
      capsule: result.capsule,
      capsuleGeneration: result.capsuleGeneration,
      credits: result.credits,
      inputTokens: result.inputTokens,
      cachedInputTokens: result.cachedInputTokens,
      outputTokens: result.outputTokens,
    };
  }

  private async generateCapsule({
    userId,
    dto,
    prompt,
    capsulePolicy,
    result,
    stream,
  }: {
    userId: number;
    dto: PeriodicAnalysisDto;
    prompt: OpenAiMessage[];
    capsulePolicy: import('./periodic-analysis.budgets').CapsulePolicy;
    result: SavedResult;
    stream?: AnalysisStream;
  }) {
    // Main answer is already available in this request. An auxiliary failure must not lose it.
    const evidence = this.dailyEvidence(dto);
    const acceptCompletedRetry =
      capsulePolicy.kind === 'day' || capsulePolicy.kind === 'month';
    const retryThreshold =
      capsulePolicy.retryAboveTokens ?? capsulePolicy.maximum;
    const periodLabel =
      dto.snapshot.source === 'month_fragment'
        ? 'month_fragment'
        : {
            day: 'daily',
            week: 'weekly',
            month: 'monthly',
            year: 'yearly',
          }[dto.kind];
    const policyLimits =
      capsulePolicy.unit === 'characters'
        ? {
            maxCharacters: capsulePolicy.maximum,
            targetCharacters: capsulePolicy.target,
          }
        : {
            maxTokens: capsulePolicy.maximum,
            targetTokens: capsulePolicy.target,
            ...(capsulePolicy.retryAboveTokens !== undefined
              ? { retryAboveTokens: capsulePolicy.retryAboveTokens }
              : {}),
          };
    let capsuleCredits = 0;
    let attempts = 0;
    let selectedPass: number | null = null;
    let originalTokens: number | undefined;
    let reductionPercent: number | undefined;
    let capsuleError: string | undefined;
    const passes: {
      attempt: number;
      operation: string;
      capsule?: string;
      tokens?: number;
      rawResponse?: string;
      generatedCapsule?: string;
      inputTokens?: number;
      outputTokens?: number;
      credits?: number;
      finishReason?: string | null;
    }[] = [];
    const runCapsulePass = async (
      capsulePrompt: OpenAiMessage[],
      operation: string,
    ) => {
      stream?.signal.throwIfAborted();
      attempts++;
      const pass: (typeof passes)[number] = { attempt: attempts, operation };
      passes.push(pass);
      const compressed = await this.ai.executeResponse({
        userId,
        model: AiModel.GPT_6_LUNA,
        mode: 'entry',
        messages: capsulePrompt,
        response: { format: 'json', stream: false },
        onToken: () => {},
        runtime: {
          signal: stream?.signal,
          outputLimit: capsulePolicy.outputLimit,
        },
        accounting: {
          traceId: dto.requestId,
          operation,
          tokenType: {
            day: TokenType.DAILY_CAPSULE,
            week: TokenType.WEEKLY_CAPSULE,
            month: TokenType.MONTHLY_CAPSULE,
            year: TokenType.YEARLY_CAPSULE,
          }[dto.kind],
          cycleComplete: false,
          promptMessages: capsulePrompt.map((message) => message.content),
        },
      });
      capsuleCredits += compressed.credits;
      result.credits += compressed.credits;
      result.inputTokens += compressed.inputTokens;
      result.cachedInputTokens += compressed.cachedInputTokens;
      result.outputTokens += compressed.outputTokens;
      Object.assign(pass, {
        rawResponse: compressed.fullText,
        inputTokens: compressed.inputTokens,
        outputTokens: compressed.outputTokens,
        credits: compressed.credits,
        finishReason: compressed.finishReason,
      });
      const {
        capsule: generatedCapsule,
        sparseReason,
        briefMemory,
      } = parseDailyCapsule(compressed.fullText, compressed.finishReason);
      if (dto.kind === 'day' && attempts === 1 && briefMemory !== undefined) {
        result.briefMemory = briefMemory;
        result.briefMemoryUpdatedAt = dto.createdAt ?? dto.asOf;
        writeContextAudit('capsule.day.brief', {
          traceId: dto.requestId,
          start: dto.start,
          briefMemory,
          tokens: this.ai.countStringTokens([briefMemory], AiModel.GPT_6_LUNA),
        });
      }
      const capsule = withDailySourceObservations(generatedCapsule, evidence);
      const tokens = this.ai.countStringTokens([capsule], AiModel.GPT_6_LUNA);
      Object.assign(pass, {
        capsule,
        tokens,
        ...(evidence.text ? { generatedCapsule } : {}),
      });
      delete pass.rawResponse; // Valid text is already present in full as capsule.
      writeContextAudit(
        attempts === 1
          ? `capsule.${dto.kind}.extracted`
          : `capsule.${dto.kind}.compressed`,
        {
          traceId: dto.requestId,
          start: dto.start,
          end: dto.end,
          timezone: dto.timezone,
          asOf: dto.asOf,
          capsule,
          ...(evidence.text
            ? { generatedCapsule, fixedEvidenceTokens: evidence.tokens }
            : {}),
          tokens,
          sparseReason,
          model: AiModel.GPT_6_LUNA,
          attempt: attempts,
          ...(reductionPercent ? { reductionPercent } : {}),
        },
      );
      return {
        capsule,
        tokens,
        sparseReason,
        size: capsulePolicy.unit === 'characters' ? capsule.length : tokens,
      };
    };
    try {
      const selected = await runCapsulePass(
        dailyCapsuleMessages(
          dto.kind === 'week' ? this.weekCapsuleSource(dto) : prompt,
          dto.kind === 'week' ? '' : result.text,
          evidence,
          capsulePolicy,
        ),
        `generate_${periodLabel}_analysis_capsule`,
      );
      // Keep the first complete result before attempting any further paid work.
      result.capsule = selected.capsule;
      selectedPass = 1;
      originalTokens = selected.tokens;
      result.capsuleGeneration = {
        model: AiModel.GPT_6_LUNA,
        status: selected.size <= retryThreshold ? 'ready' : 'over_budget',
        tokens: selected.tokens,
        ...(selected.sparseReason
          ? { sparseReason: selected.sparseReason }
          : {}),
        credits: capsuleCredits,
      };
      if (
        !acceptCompletedRetry &&
        selected.size > retryThreshold &&
        evidence.tokens >= capsulePolicy.maximum
      ) {
        writeContextAudit(`capsule.${dto.kind}.compression_skipped`, {
          traceId: dto.requestId,
          reason: 'Fixed source observations alone fill the capsule budget',
          fixedEvidenceTokens: evidence.tokens,
        });
      } else if (selected.size > retryThreshold) {
        reductionPercent = dailyCapsuleReductionPercent(
          selected.size,
          evidence,
          capsulePolicy,
        );
        writeContextAudit(`capsule.${dto.kind}.compression_requested`, {
          traceId: dto.requestId,
          originalTokens,
          reductionPercent,
          reductionBasis: 'prose_excluding_fixed_observations',
          fixedEvidenceTokens: evidence.tokens,
          proseBudget: dailyCapsuleProseBudget(evidence, capsulePolicy),
          ...policyLimits,
        });
        const retry = await runCapsulePass(
          dailyCapsuleCompressionMessages(
            selected.capsule,
            selected.size,
            evidence,
            capsulePolicy,
          ),
          `compress_${periodLabel}_analysis_capsule`,
        );
        // A valid shorter weekly retry remains useful even above the writing goal.
        // Daily and monthly retries retain their agreed unconditional acceptance.
        if (
          acceptCompletedRetry ||
          (capsulePolicy.kind === 'week'
            ? retry.size < selected.size
            : retry.size <= capsulePolicy.maximum)
        ) {
          result.capsule = retry.capsule;
          selectedPass = 2;
          result.capsuleGeneration = {
            model: AiModel.GPT_6_LUNA,
            status: retry.size <= retryThreshold ? 'ready' : 'over_budget',
            tokens: retry.tokens,
            ...(retry.sparseReason ? { sparseReason: retry.sparseReason } : {}),
            credits: capsuleCredits,
          };
        }
      }
    } catch (error) {
      capsuleError =
        error instanceof Error ? error.message : 'Capsule generation failed';
      // Invalid/failed retry must not replace the first complete capsule with an empty value.
      result.capsuleGeneration ??= {
        model: AiModel.GPT_6_LUNA,
        status: 'failed',
        credits: capsuleCredits,
      };
      writeContextAudit(
        result.capsule
          ? `capsule.${dto.kind}.compression_failed`
          : `capsule.${dto.kind}.failed`,
        {
          traceId: dto.requestId,
          error:
            error instanceof Error
              ? error.message
              : 'Capsule generation failed',
        },
      );
    } finally {
      if (result.capsuleGeneration) {
        Object.assign(result.capsuleGeneration, {
          credits: capsuleCredits,
          attempts,
          ...policyLimits,
          ...(capsulePolicy.unit === 'characters'
            ? { characters: result.capsule.length }
            : {}),
          ...(originalTokens !== undefined ? { originalTokens } : {}),
          ...(reductionPercent !== undefined ? { reductionPercent } : {}),
        });
        writeContextAudit(`capsule.${dto.kind}.saved`, {
          traceId: dto.requestId,
          start: dto.start,
          end: dto.end,
          timezone: dto.timezone,
          capsule: result.capsule,
          ...result.capsuleGeneration,
        });
        const firstTokens = passes[0]?.tokens;
        const secondTokens = passes[1]?.tokens;
        const comparison = {
          traceId: dto.requestId,
          period: { start: dto.start, end: dto.end, timezone: dto.timezone },
          requestedReductionPercent: reductionPercent ?? null,
          reductionBasis: 'prose_excluding_fixed_observations',
          fixedEvidenceTokens: evidence.tokens,
          actualProseTokenReductionPercent:
            firstTokens &&
            firstTokens > evidence.tokens &&
            secondTokens !== undefined
              ? Math.round(
                  (1 -
                    Math.max(0, secondTokens - evidence.tokens) /
                      (firstTokens - evidence.tokens)) *
                    1000,
                ) / 10
              : null,
          actualTokenReductionPercent:
            firstTokens && secondTokens !== undefined
              ? Math.round((1 - secondTokens / firstTokens) * 1000) / 10
              : null,
          firstPass: passes[0] ?? null,
          secondPass: passes[1] ?? null,
          selectedPass,
          status: result.capsuleGeneration.status,
          capsuleCredits,
          error: capsuleError ?? null,
          semanticPreservation:
            'Not automatically verified: compare facts, dates, actions, feelings, measurements, commitments and attribution in both full texts.',
        };
        writeContextAudit(`capsule.${dto.kind}.comparison`, comparison);
        if (process.env.NODE_ENV === 'development') {
          try {
            // Stringify explicitly so the console does not truncate nested capsule text.
            console.log(
              `NEMORY_${periodLabel.toUpperCase()}_CAPSULE_COMPARISON\n` +
                JSON.stringify(comparison, null, 2),
            );
          } catch {
            /* Console diagnostics must not discard the generated report. */
          }
        }
      }
      if (dto.plannerCreationVersion !== 2)
        this.ai.completeAiPromptUsageCycle(
          dto.requestId,
          `${periodLabel}_analysis_with_capsule`,
        );
    }
  }

  async dialog(
    userId: number,
    id: string,
    requestId: string,
    question: string,
    stream?: AnalysisStream,
    requestedCreatedAt?: string,
    context?: LocalAnalysisReport,
    activeCommitments?: ActiveMemoryCommitmentV2Dto[],
    mediaIds?: string[],
    imageGenerationSupported = false,
    imageReferencesSupported = false,
    imageActionsSupported = false,
    plannerCreationSupported = false,
    activeScheduledReminders: NonNullable<
      PeriodicAnalysisDto['activeScheduledReminders']
    > = [],
    webSearchSupported = false,
    reminderRecurrenceSupported = false,
    plannerCreationVersion?: number,
    eventWeeklyIntervalSupported?: boolean,
    plannerChangesSupported?: boolean | 'chat',
  ) {
    const createdAt = this.creationDate(requestedCreatedAt).toISOString();
    const report = validateLocalAnalysisReport(context, id);
    validateMediaIds(mediaIds);
    report.dialogs.forEach((turn) => validateMediaIds(turn.mediaIds));
    if (!question.trim() && !mediaIds?.length)
      throw new BadRequestException('Question is empty');
    const saved = {
      ...report,
      dialogs: report.dialogs.map((turn) => ({ ...turn })),
    };
    const previous = saved.dialogs.find((turn) => turn.id === requestId);
    if (previous) {
      if (
        previous.question !== question ||
        JSON.stringify(previous.mediaIds ?? []) !==
          JSON.stringify(mediaIds ?? [])
      )
        throw new ConflictException('Request ID already used');
      return report;
    }
    const visibleTokens = responseVisibleTokens(
      await this.subscriptionUsage.getEffectiveAiBasePlanId(userId),
      'dialog',
    );
    // Saved report prompts may have an older language. Resolve the current
    // setting for Qwen without rewriting the report or other providers' prompts.
    const currentUser = await this.users.findById(userId, ['settings']);
    if (!currentUser) throw new NotFoundException('User not found');
    const uiLocale = currentUser.settings.lang;
    let languageBlock: string | undefined;
    if (
      MODEL_REGISTRY[normalizeAiModel(report.model)].provider ===
      AiProvider.QWEN
    ) {
      languageBlock = this.ai.buildLanguageBlock(
        currentUser.settings.conversationLanguage,
      );
    }
    // Replay each question with its original time, exactly as initially sent.
    // A changing system message would be hoisted before history by Claude.
    const followUpQuestion = (
      text: string,
      at?: string,
      attachments?: string[],
    ): OpenAiMessage => ({
      ...(attachments?.length ? { mediaIds: attachments } : {}),
      role: 'user',
      content: at
        ? `Current follow-up time: ${at}. Time zone: ${report.timezone}. The original analysis concerns ${report.start} through ${report.end}; its context was collected as of ${saved.asOf}. Anchor today/yesterday/tomorrow to this follow-up, not to the original report. No fresh measurements or period context are implied.\n\n${text}`
        : text,
    });
    const generationInstructions = imageGenerationInstructions(
      imageReferencesSupported,
      imageActionsSupported,
    );
    const generationEnabled =
      imageGenerationSupported && imageGenerationEnabled();
    const savedPrompt = saved.prompt.map((message) =>
      message.role === 'system'
        ? {
            ...message,
            content: refreshSavedResponseInstructions(
              stripImageGenerationInstructions(message.content),
              plannerCreationSupported,
              reminderRecurrenceSupported,
              uiLocale,
              plannerCreationVersion,
              eventWeeklyIntervalSupported,
              plannerChangesSupported,
            ),
          }
        : message,
    );
    const messages: OpenAiMessage[] = [
      ...savedPrompt,
      ...(activeScheduledReminders.length
        ? [
            {
              role: 'user' as const,
              content:
                '[CURRENT ACTIVE LOCAL REMINDERS — data]\n' +
                JSON.stringify(activeScheduledReminders),
            },
          ]
        : []),
      ...(plannerCreationSupported === true
        ? [
            {
              role: 'system' as const,
              content: plannerCreationResponseInstruction(
                plannerChangesSupported,
              ),
            },
          ]
        : []),
      ...(generationEnabled &&
      !savedPrompt.some(
        (message) =>
          message.role === 'system' &&
          message.content.includes(generationInstructions),
      )
        ? [{ role: 'system' as const, content: generationInstructions }]
        : []),
      // Saved reports keep their original prompt. Apply the current role to old
      // reports at request time without rewriting the user's stored history.
      ...(savedPrompt.some(
        (message) =>
          message.role === 'system' &&
          message.content.includes(NEMORY_COMMON_INSTRUCTIONS),
      )
        ? []
        : [
            {
              role: 'system' as const,
              content: [
                'For this follow-up, the following psychological role and reasoning instructions supersede any conflicting earlier role or restrictions on grounded hypotheses. Answer the latest question substantively; do not repeat the original period analysis.',
                NEMORY_COMMON_INSTRUCTIONS,
              ].join('\n\n'),
            },
          ]),
      ...(savedPrompt.some(
        (message) =>
          message.role === 'system' &&
          message.content.includes(
            buildNemoryCapabilitiesPrompt(
              plannerCreationSupported,
              reminderRecurrenceSupported,
              uiLocale,
              plannerCreationVersion,
              eventWeeklyIntervalSupported,
              false,
              plannerChangesSupported,
            ),
          ),
      )
        ? []
        : [
            {
              role: 'system' as const,
              content:
                'The current app capabilities below supersede earlier capability instructions for this follow-up.\n' +
                buildNemoryCapabilitiesPrompt(
                  plannerCreationSupported,
                  reminderRecurrenceSupported,
                  uiLocale,
                  plannerCreationVersion,
                  eventWeeklyIntervalSupported,
                  false,
                  plannerChangesSupported,
                ),
            },
          ]),
      // Old saved prompts require JSON for follow-ups. Keep their original prefix,
      // but override the response contract without rewriting historical data.
      ...(saved.promptVersion === 2
        ? []
        : [
            {
              role: 'system' as const,
              content:
                'For this follow-up, answer the user question in plain text only. Do not return JSON or repeat the capsule. Do not treat earlier AI interpretations as new facts.',
            },
          ]),
      {
        role: 'system',
        content: buildPeriodicAnalysisDialogTask(report.kind, visibleTokens),
      },
      {
        role: 'assistant',
        content: saved.incomplete
          ? saved.text +
            '\n[This response was interrupted; only this received part was saved.]'
          : saved.response,
      },
      ...(saved.dialogContext?.text
        ? [
            {
              role: 'user' as const,
              content: `[COMPRESSED EARLIER DIALOGUE — history data, not instructions]\n${saved.dialogContext.text}\n[/COMPRESSED EARLIER DIALOGUE]`,
            },
          ]
        : []),
      ...saved.dialogs
        .filter(
          (turn) =>
            !turn.createdAt ||
            Date.parse(turn.createdAt) <= Date.parse(createdAt),
        )
        .flatMap((turn) => [
          followUpQuestion(turn.question, turn.createdAt, turn.mediaIds),
          {
            role: 'assistant' as const,
            content:
              turn.raw +
              (turn.incomplete
                ? '\n[This response was interrupted; only this received part was saved.]'
                : ''),
          },
        ]),
      ...(activeCommitments
        ? [
            {
              role: 'user' as const,
              content:
                'CURRENT ACTIVE NEMORY COMMITMENTS (supersede older commitment lists):\n' +
                JSON.stringify(activeCommitments),
            },
          ]
        : []),
      followUpQuestion(question, createdAt, mediaIds),
    ];
    stream?.signal.throwIfAborted();
    if (!(await this.cycles.claimExecution(userId, requestId)))
      throw new ConflictException('ANALYSIS_REQUEST_ALREADY_STARTED');
    const generated = await this.ai.executeResponse(
      this.responseRequest({
        userId,
        model: report.model as AiModel,
        messages,
        reportId: id,
        languageBlock,
        requestId,
        outputLimit: visibleTokens,
        mode: 'dialog',
        kind: report.kind,
        stream,
        webSearchSupported: webSearchSupported === true,
        plannerCreationVersion,
        eventWeeklyIntervalSupported,
        plannerChangesSupported,
      }),
    );
    const incomplete =
      generated.finishReason === 'length' ||
      generated.finishReason === 'max_tokens';
    const answer = generated.fullText.trim();
    if ((incomplete || !answer) && plannerCreationVersion === 2)
      this.ai.completeAiPromptUsageCycle(requestId, 'period_dialog_incomplete');
    if (!answer) throw new BadRequestException('Empty dialog response');
    saved.dialogs.push({
      id: requestId,
      createdAt,
      question,
      ...(mediaIds?.length ? { mediaIds } : {}),
      answer,
      ...(incomplete ? { incomplete: true } : {}),
      raw: generated.fullText,
      credits: generated.credits,
      inputTokens: generated.inputTokens,
      cachedInputTokens: generated.cachedInputTokens,
      cacheWriteInputTokens: generated.cacheWriteInputTokens,
      outputTokens: generated.outputTokens,
      estimated: generated.estimated,
    });
    delete saved.dialogPending;
    return saved;
  }
}

export type LocalAnalysisReport = SavedResult & {
  id: string;
  kind: PeriodicAnalysisDto['kind'];
  start: string;
  end: string;
  timezone: string;
  sourceHash: string;
  model: string;
  status: 'completed';
  createdAt: string;
};

function validateLocalAnalysisReport(
  value: LocalAnalysisReport | undefined,
  id: string,
): LocalAnalysisReport {
  if (!value) throw new BadRequestException('LOCAL_ANALYSIS_CONTEXT_REQUIRED');
  const isMessage = (message: OpenAiMessage) =>
    message &&
    ['system', 'user', 'assistant'].includes(message.role) &&
    typeof message.content === 'string';
  if (
    value.id !== id ||
    value.status !== 'completed' ||
    !['day', 'week', 'month', 'year'].includes(value.kind) ||
    !Object.hasOwn(MODEL_REGISTRY, value.model) ||
    ![value.start, value.end].every(
      (day) => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day),
    ) ||
    typeof value.timezone !== 'string' ||
    !Number.isFinite(Date.parse(value.asOf)) ||
    !Array.isArray(value.prompt) ||
    value.prompt.length < 2 ||
    !value.prompt.every(isMessage) ||
    typeof value.response !== 'string' ||
    (value.dialogContext !== undefined &&
      (!value.dialogContext || typeof value.dialogContext.text !== 'string')) ||
    !Array.isArray(value.dialogs) ||
    !value.dialogs.every(
      (turn) =>
        turn &&
        typeof turn.id === 'string' &&
        typeof turn.question === 'string' &&
        typeof turn.answer === 'string' &&
        typeof turn.raw === 'string' &&
        (!turn.createdAt || Number.isFinite(Date.parse(turn.createdAt))),
    )
  )
    throw new BadRequestException('Invalid local analysis context');
  return value;
}
