import { readJournalHistory } from '../utils/journal-history';
import { imageGenerationEnabled } from '../media/image-generation.policy';
import { writeContextAudit } from '../../logs/context-audit';
import { responseVisibleTokens } from '../utils/response-length';
import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AiService } from '../ai.service';
import { UsersService } from 'src/users/users.service';
import { AiCreditCycleService } from 'src/subscriptions/ai-credit-cycle.service';
import { SubscriptionUsageService } from 'src/subscriptions/subscription-usage.service';
import { normalizeAiModel } from 'src/users/types';
import { BasePlanIds } from 'src/plans/types';
import { TokenType } from 'src/tokens/types';
import { buildConversationSystemPrompt } from '../utils/response-system-prompt';
import {
  buildOpenAiPromptCacheKey,
  getGrowingPromptCacheMessageIndexes,
} from '../utils/openai-prompt-cache';
import { MODEL_REGISTRY } from '../types/providers';
import { analysisLocalTime } from '../periodic-analysis/periodic-analysis.context';
import type { AnalysisStream } from '../periodic-analysis/periodic-analysis.service';
import type { ConversationDto } from './conversation.dto';
import type { OpenAiMessage } from '../types';
import {
  buildConversationTask,
  conversationMessages,
} from './conversation.context';

@Injectable()
export class ConversationService {
  constructor(
    private readonly ai: AiService,
    private readonly users: UsersService,
    private readonly cycles: AiCreditCycleService,
    private readonly subscriptions: SubscriptionUsageService,
  ) {}

  async reply(userId: number, dto: ConversationDto, stream: AnalysisStream) {
    if (dto.expectedUserId !== userId)
      throw new ConflictException('Conversation account changed');
    if (!dto.question.trim() && !dto.mediaIds?.length)
      throw new Error('Question is empty');
    const user = await this.users.findById(userId, ['settings']);
    if (!user) throw new NotFoundException('User not found');
    const model = normalizeAiModel(user.settings.aiModel);
    const plan = await this.subscriptions.getEffectiveAiBasePlanId(userId);
    const visibleTokens = responseVisibleTokens(plan, 'conversation');
    const limit =
      plan === BasePlanIds.PRO_M1
        ? 12000
        : plan === BasePlanIds.BASE_M1
          ? 9000
          : 6000;
    const languageBlock = this.ai.buildLanguageBlock(
      user.settings.conversationLanguage,
    );
    const { system, plannerExecution } = buildConversationSystemPrompt({
      mode: 'dialog',
      identity: 'conversation',
      journalMemoryEnabled: dto.journalMemoryEnabled === true,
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
      userName: null,
      timeContext: {
        timeZone: dto.timezone,
        nowLocalText: analysisLocalTime(
          dto.contextCreatedAt ?? dto.createdAt,
          dto.timezone,
        ),
        locale:
          user.settings.conversationLanguage ?? user.settings.lang ?? 'en',
      },
      aboutMe: '',
      metricsBlock: '',
      goalsPrompt: '',
      stylesBlock: await this.ai.getStylesBlock(userId, 'dialog', {
        compact: 'minimal',
        includeLengthExecution: false,
      }),
      languageBlock,
      isFirstEntry: false,
      generateShortReflection: false,
      task: buildConversationTask(
        visibleTokens,
        dto.plannerCreationSupported === true &&
          dto.plannerCreationVersion === 2 &&
          (dto.plannerChatActions && dto.plannerChangesSupported
            ? 'chat'
            : dto.plannerChangesSupported === true),
        dto.plannerCreationSupported === true,
        dto.plannerCreationVersion,
        dto.journalMemoryEnabled === true,
      ),
    });
    // Media resolution expects the question last; Terra subsequently moves
    // this request-only history notice behind it, outside the cached prefix.
    const withPlannerExecution = (items: OpenAiMessage[]) =>
      plannerExecution
        ? items.map((item, i) =>
            i === items.length - 2
              ? {
                  ...item,
                  content: `${item.content}\n\n[RESPONSE_TASK]\n${plannerExecution}\n[/RESPONSE_TASK]`,
                }
              : item,
          )
        : items;
    const journalHistory = dto.journalMemoryEnabled
      ? readJournalHistory(dto.journalMemoryContext)
      : null;
    // The opt-in snapshot follows the system prompt. Count the actual role sequence.
    const expandJournal = (items: OpenAiMessage[]) =>
      journalHistory ? [items[0], ...journalHistory, ...items.slice(2)] : items;
    const { messages: history, omittedTurns } = conversationMessages(
      system,
      dto,
      limit,
      (items) => {
        const expanded = withPlannerExecution(expandJournal(items));
        return (
          this.ai.countStringTokens(
            expanded.map((item) => item.content),
            model,
          ) +
          expanded.length * 8
        );
      },
    );
    const messages = withPlannerExecution(expandJournal(history));
    stream.signal.throwIfAborted();
    writeContextAudit('conversation.context.assembled', {
      traceId: dto.requestId,
      conversationId: dto.conversationId,
      model,
      plan,
      limit,
      visibleTokens,
      omittedTurns,
      suppliedPairs: dto.history.length,
      compressed: !!dto.dialogContext,
      messages,
    });
    if (!(await this.cycles.claimExecution(userId, dto.requestId)))
      throw new ConflictException('CONVERSATION_REQUEST_ALREADY_SUBMITTED');
    const result = await this.ai.executeResponse({
      userId,
      model,
      mode: 'dialog',
      messages,
      response: { format: 'text', stream: true },
      responseLanguageBlock: languageBlock,
      onToken: stream.onText,
      runtime: {
        signal: stream.signal,
        plannerReview:
          dto.plannerChangesSupported === true &&
          dto.plannerCreationSupported === true &&
          dto.plannerCreationVersion === 2,
        outputLimit: visibleTokens,
        outputPurpose: 'tier_response',
        webSearchSupported: dto.webSearchSupported === true,
      },
      cache: {
        key: buildOpenAiPromptCacheKey({
          modelId: MODEL_REGISTRY[model].providerModelId,
          scope: 'conversation',
          userId,
          resourceId: dto.conversationId,
        }),
        openAiPrefix: system,
        anthropicPrefix: system,
        // Cache through the last message of the frozen journal snapshot.
        messageIndexes: getGrowingPromptCacheMessageIndexes(
          messages,
          dto.journalMemoryEnabled === true && dto.journalMemoryContext?.trim()
            ? (journalHistory?.length ?? 1)
            : undefined,
        ),
      },
      accounting: {
        traceId: dto.requestId,
        operation: 'generate_conversation_response',
        tokenType: TokenType.CONVERSATION,
        cycleComplete: dto.plannerCreationVersion !== 2,
      },
    });
    if (
      dto.plannerCreationVersion === 2 &&
      (!result.fullText.trim() ||
        result.finishReason === 'length' ||
        result.finishReason === 'max_tokens')
    )
      this.ai.completeAiPromptUsageCycle(
        dto.requestId,
        'conversation_incomplete',
      );
    if (!result.fullText.trim()) throw new Error('CONVERSATION_EMPTY_RESPONSE');
    // Content remains on the device. Preserve a length-limited answer with an explicit flag.
    return {
      requestId: dto.requestId,
      conversationId: dto.conversationId,
      text: result.fullText,
      omittedTurns,
      incomplete:
        result.finishReason === 'length' ||
        result.finishReason === 'max_tokens',
    };
  }
}
