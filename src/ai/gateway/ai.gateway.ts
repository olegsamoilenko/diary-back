import { Inject, forwardRef } from '@nestjs/common';
import { UsersService } from 'src/users/users.service';
import { authenticateSocket } from 'src/auth/socket-auth';
import { plainToInstance } from 'class-transformer';
import { ConversationService } from '../conversation/conversation.service';
import { ConversationDto } from '../conversation/conversation.dto';
import { writeContextAudit } from '../../logs/context-audit';
import { sanitizeDiagnostic } from '../../logs/sanitizeDiagnostic';
import { validateOrReject } from 'class-validator';
import {
  PeriodicAnalysisService,
  type AnalysisStream,
} from '../periodic-analysis/periodic-analysis.service';
import {
  PeriodicAnalysisDto,
  PeriodicAnalysisDialogDto,
} from '../periodic-analysis/periodic-analysis.dto';
import {
  SubscribeMessage,
  WebSocketGateway,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
} from '@nestjs/websockets';
import { TiktokenModel } from 'tiktoken';
import { AiService } from '../ai.service';
import { withMobileRequestCapture } from '../utils/ai-request-debug';
import type { AiContentMode } from '../ai.service';
import {
  OpenAiMessage,
  AuthenticatedSocket,
  SocketAuthPayload,
  TimeContext,
} from '../types';
import { HttpException, Logger, UseGuards } from '@nestjs/common';
import { PlanGuard, AiCreditCycleId } from '../guards/plan.guard';
import { User } from '../../users/entities/user.entity';
import { WsAuthGuard } from '../guards/ws-auth.guard';
import { JwtService } from '@nestjs/jwt';
import { CryptoService } from 'src/kms/crypto.service';
import { AiModel } from '../../users/types';
import { EntryMetrics } from '../../common/types/metrics';
import { AiResponseMonitoringService } from 'src/ai-response-monitoring/ai-response-monitoring.service';
import { AiErrorReporterService } from 'src/ai-errors/ai-error-reporter.service';
import { BackendAiTimingContext, markBackendAiTiming } from '../ai-timing';
import {
  logServerEntryTiming,
  logServerMemoryReview,
} from '../entry-flow-debug';

@UseGuards(WsAuthGuard, PlanGuard)
@WebSocketGateway({
  cors: { origin: '*' },
})
export class AiGateway implements OnGatewayConnection {
  private readonly logger = new Logger(AiGateway.name);

  private generateForDevice(
    client: AuthenticatedSocket,
    ...args: Parameters<AiService['generateComment']>
  ) {
    const generate = () => this.aiService.generateComment(...args);
    if (!client.data?.captureModelContext) return generate();
    return withMobileRequestCapture(
      args[12] ?? 'entry',
      (context) => {
        if (!client.disconnected) client.emit('ai_debug_context', context);
      },
      generate,
    );
  }

  private emitCreditError(
    client: AuthenticatedSocket,
    error: unknown,
  ): boolean {
    if (!(error instanceof HttpException) || error.getStatus() !== 496)
      return false;
    const response = error.getResponse() as { data?: Record<string, unknown> };
    client.emit('plan_error', {
      statusMessage: 'insufficientAiCredits',
      message: 'insufficientAiCreditsForRequest',
      code: 496,
      errorCode: 'INSUFFICIENT_AI_CREDITS',
      ...response.data,
    });
    return true;
  }

  constructor(
    private readonly aiService: AiService,
    private readonly jwtService: JwtService,
    private readonly crypto: CryptoService,
    private readonly aiResponseMonitoringService: AiResponseMonitoringService,
    private readonly aiErrorReporter: AiErrorReporterService,
    private readonly periodicAnalysis: PeriodicAnalysisService,
    private readonly conversations: ConversationService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
  ) {}

  async handleConnection(client: AuthenticatedSocket) {
    const { appVersion, appBuild, platform } = client.handshake
      .auth as SocketAuthPayload;
    client.data.appVersion = appVersion;
    client.data.appBuild = appBuild;
    client.data.platform = platform;
    if (!(await authenticateSocket(client, this.jwtService, this.usersService)))
      return false;
  }

  private watchStreamDisconnect(client: AuthenticatedSocket) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    client.once('disconnect', cancel);
    if (client.disconnected) cancel();
    return {
      signal: controller.signal,
      cancel,
      dispose: () => client.off('disconnect', cancel),
    };
  }

  private async runPeriodicStream(
    client: AuthenticatedSocket,
    request: object,
    action: (stream: AnalysisStream) => Promise<unknown>,
    eventPrefix = 'periodic_analysis',
  ) {
    if (!client.user?.id || client.disconnected) return;
    const cancellation = this.watchStreamDisconnect(client);
    const startedAt = Date.now();
    try {
      const result = await action({
        signal: cancellation.signal,
        onText: (text) => {
          if (!cancellation.signal.aborted && !client.disconnected)
            client.emit(`${eventPrefix}_chunk`, { text });
        },
      });
      if (!cancellation.signal.aborted && !client.disconnected)
        client.emit(`${eventPrefix}_done`, result);
    } catch (error) {
      writeContextAudit('response.stream.failed', {
        mode: eventPrefix,
        elapsedMs: Date.now() - startedAt,
        aborted: cancellation.signal.aborted,
        disconnected: client.disconnected,
        error: sanitizeDiagnostic(error, {
          userText:
            request && typeof request === 'object' && 'question' in request
              ? request.question
              : undefined,
          request,
        }),
      });
      if (this.emitCreditError(client, error)) return;
      if (!cancellation.signal.aborted && !client.disconnected)
        client.emit(`${eventPrefix}_error`, {
          message:
            error instanceof Error ? error.message : 'Invalid analysis request',
        });
    } finally {
      cancellation.dispose();
    }
  }

  @SubscribeMessage('stream_conversation')
  @AiCreditCycleId('requestId')
  async handleConversation(
    @MessageBody() data: object,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    return this.runPeriodicStream(
      client,
      data,
      async (stream) => {
        const dto = plainToInstance(ConversationDto, data);
        await validateOrReject(dto, {
          whitelist: true,
          forbidNonWhitelisted: true,
          forbidUnknownValues: true,
        });
        return this.conversations.reply(client.user!.id, dto, stream);
      },
      'conversation',
    );
  }

  @SubscribeMessage('stream_periodic_analysis')
  @AiCreditCycleId('requestId')
  async handlePeriodicAnalysis(
    @MessageBody() data: object,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    return this.runPeriodicStream(client, data, async (stream) => {
      const dto = plainToInstance(PeriodicAnalysisDto, data);
      await validateOrReject(dto, {
        whitelist: true,
        forbidUnknownValues: true,
      });
      stream.signal.throwIfAborted();
      return this.periodicAnalysis.generate(client.user!.id, dto, stream);
    });
  }

  @SubscribeMessage('stream_periodic_analysis_dialog')
  @AiCreditCycleId('requestId')
  async handlePeriodicAnalysisDialog(
    @MessageBody() data: object,
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    return this.runPeriodicStream(client, data, async (stream) => {
      const dto = plainToInstance(PeriodicAnalysisDialogDto, data);
      await validateOrReject(dto, {
        whitelist: true,
        forbidUnknownValues: true,
      });
      if (dto.expectedUserId !== client.user!.id)
        throw new Error('Analysis account changed');
      if (!dto.question.trim() && !dto.mediaIds?.length)
        throw new Error('Question is empty');
      stream.signal.throwIfAborted();
      return this.periodicAnalysis.dialog(
        client.user!.id,
        dto.reportId,
        dto.requestId,
        dto.question.trim(),
        stream,
        dto.createdAt,
        dto.report,
        dto.activeCommitments,
        dto.mediaIds,
        dto.imageGenerationSupported === true,
        dto.imageReferencesSupported === true,
        dto.imageActionsSupported === true,
        dto.plannerCreationSupported === true,
        dto.activeScheduledReminders ?? [],
        dto.webSearchSupported === true,
        dto.reminderRecurrenceSupported === true,
        dto.plannerCreationVersion,
        dto.eventWeeklyIntervalSupported === true,
        dto.plannerChatActions === true && dto.plannerChangesSupported === true
          ? 'chat'
          : dto.plannerChangesSupported === true,
      );
    });
  }

  @SubscribeMessage('stream_ai_comment')
  async handleStreamAiComment(
    @MessageBody()
    data: {
      imageGenerationSupported?: boolean;
      imageReferencesSupported?: boolean;
      imageActionsSupported?: boolean;
      plannerCreationSupported?: boolean;
      plannerCreationVersion?: number;
      eventWeeklyIntervalSupported?: boolean;
      plannerChangesSupported?: boolean;
      plannerChatActions?: boolean;
      reminderRecurrenceSupported?: boolean;
      webSearchSupported?: boolean;
      activeScheduledReminders?: import('../dto/extract-assistant-memory-capsule-v2.dto').ActiveScheduledReminderV2Dto[];
      content: string;
      title?: string;
      mediaIds?: string[];
      aiModel: AiModel;
      mood: string;
      aboutMe?: string;
      userMemory: OpenAiMessage;
      assistantMemory: OpenAiMessage;
      assistantCommitment: OpenAiMessage;
      prompt: OpenAiMessage[];
      goalsPrompt: string | null;
      timeContext: TimeContext;
      metrics: EntryMetrics | null;
      isFirstEntry?: boolean;
      generateShortReflection?: boolean;
      timingTraceId?: string;
      supportsStructuredProgress?: boolean;
      contextProtocol?: 'memory_capsules_v2';
      itemDateMs?: number;
      memoryContextJson?: string;
    },
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    const {
      content,
      title,
      aiModel,
      mood,
      aboutMe,
      userMemory,
      assistantMemory,
      assistantCommitment,
      prompt,
      goalsPrompt,
      timeContext,
      metrics,
      isFirstEntry,
      generateShortReflection,
      timingTraceId,
      supportsStructuredProgress,
      contextProtocol,
      itemDateMs,
      memoryContextJson,
    } = data;
    writeContextAudit('request.received', {
      endpoint: 'stream_ai_comment',
      traceId: timingTraceId,
      data,
    });

    const timing: BackendAiTimingContext | undefined = timingTraceId
      ? {
          traceId: timingTraceId,
          flow: 'create_entry',
          startedAtMs: Date.now(),
          marks: [],
        }
      : undefined;
    markBackendAiTiming(this.logger, timing, 'gateway_request_received');

    const userId = Number(client.user?.id);

    if (!userId) {
      client.emit('ai_stream_comment_error', {
        statusMessage: 'invalidUserID',
        message: 'invalidUserID',
      });
      return;
    }

    const serverFlowStartedAt = Date.now();

    if (client.disconnected) return;
    const cancellation = this.watchStreamDisconnect(client);
    try {
      let fullResponse = '';
      let firstResponseChunk = true;

      markBackendAiTiming(this.logger, timing, 'ai_service_start');
      const result = await this.generateForDevice(
        client,
        userId,
        aboutMe ?? '',
        userMemory,
        assistantMemory,
        assistantCommitment,
        prompt,
        goalsPrompt ?? '',
        content,
        timeContext,
        aiModel,
        mood,
        (chunk) => {
          if (client.disconnected) cancellation.cancel();
          if (cancellation.signal.aborted) return;

          fullResponse += chunk;
          if (firstResponseChunk) {
            firstResponseChunk = false;
            logServerEntryTiming({
              traceId: timingTraceId,
              event: 'FIRST_AI_REFLECTION_CHUNK',
              elapsedMs: Date.now() - serverFlowStartedAt,
              data: { characters: chunk.length },
            });
            markBackendAiTiming(
              this.logger,
              timing,
              'structured_first_chunk_emitted',
            );
          }
          client.emit('ai_stream_comment_chunk', { text: chunk });
        },
        'entry',
        metrics,
        undefined,
        undefined,
        [],
        isFirstEntry,
        generateShortReflection === true,
        timing,
        supportsStructuredProgress === true,
        contextProtocol,
        itemDateMs,
        title,
        memoryContextJson,
        data.mediaIds,
        data.imageGenerationSupported === true,
        data.imageReferencesSupported === true,
        data.imageActionsSupported === true,
        cancellation.signal,
        data.plannerCreationSupported === true,
        data.activeScheduledReminders ?? [],
        data.webSearchSupported === true,
        data.reminderRecurrenceSupported === true,
        data.plannerCreationVersion,
        data.eventWeeklyIntervalSupported === true,
        data.plannerChatActions === true &&
          data.plannerChangesSupported === true
          ? 'chat'
          : data.plannerChangesSupported === true,
      );
      markBackendAiTiming(this.logger, timing, 'ai_service_done');

      if (cancellation.signal.aborted || client.disconnected) return;

      if (result.shortText) {
        this.captureMonitoringRecord({
          mode: 'entry',
          content,
          responseText: result.content,
          fullResponseText: result.fullText ?? result.content,
          shortResponseText: result.shortText,
          tags: result.tags ?? [],
          aiModel,
          mood,
          metrics,
        });

        const donePayload = {
          content: result.content,
          fullText: result.fullText ?? result.content,
          shortText: result.shortText,
          tags: result.tags ?? [],
          serverTimings: timing?.marks,
          ...(result.usage ? { usage: result.usage } : {}),
        };
        markBackendAiTiming(this.logger, timing, 'gateway_done_emit_start');
        client.emit('ai_stream_comment_done', donePayload);
        markBackendAiTiming(this.logger, timing, 'gateway_done_emitted');
        return;
      }

      const responseText = result.content || fullResponse;
      this.captureMonitoringRecord({
        mode: 'entry',
        content,
        responseText,
        fullResponseText: result.fullText ?? responseText,
        shortResponseText: result.shortText ?? null,
        tags: result.tags ?? [],
        aiModel,
        mood,
        metrics,
      });

      const donePayload = {
        content: responseText,
        tags: result.tags ?? [],
        ...(result.usage ? { usage: result.usage } : {}),
      };
      logServerMemoryReview({
        step: 3,
        title: 'ВІДПОВІДЬ МОДЕЛІ',
        sourceType: 'entry',
        traceId: timingTraceId,
        userId,
        durationMs: Date.now() - serverFlowStartedAt,
        sections: [{ label: 'ПОВНА РЕФЛЕКСІЯ', value: responseText }],
      });
      client.emit('ai_stream_comment_done', donePayload);
    } catch (e: unknown) {
      if (cancellation.signal.aborted || client.disconnected) return;
      if (this.emitCreditError(client, e)) return;

      this.aiErrorReporter.report({
        operation: 'stream_ai_comment',
        transport: 'websocket',
        error: e,
        userId,
        model: aiModel,
        meta: {
          appVersion: client.data.appVersion,
          appBuild: client.data.appBuild,
          platform: client.data.platform,
        },
      });

      const err =
        e instanceof Error
          ? {
              name: e.name,
              message: e.message,
              stack: e.stack,
            }
          : {
              message: String(e),
            };

      client.emit('ai_stream_comment_error', {
        statusMessage: 'internal',
        message: 'failedToGenerateComment',
        err,
      });
    } finally {
      cancellation.dispose();
    }
  }

  @SubscribeMessage('stream_ai_checkin')
  async handleStreamAiCheckin(
    @MessageBody()
    data: {
      imageGenerationSupported?: boolean;
      imageReferencesSupported?: boolean;
      imageActionsSupported?: boolean;
      plannerCreationSupported?: boolean;
      plannerCreationVersion?: number;
      eventWeeklyIntervalSupported?: boolean;
      plannerChangesSupported?: boolean;
      plannerChatActions?: boolean;
      reminderRecurrenceSupported?: boolean;
      webSearchSupported?: boolean;
      activeScheduledReminders?: import('../dto/extract-assistant-memory-capsule-v2.dto').ActiveScheduledReminderV2Dto[];
      content: string;
      mediaIds?: string[];
      aiModel: AiModel;
      mood: string;
      aboutMe?: string;
      userMemory: OpenAiMessage;
      assistantMemory: OpenAiMessage;
      assistantCommitment: OpenAiMessage;
      prompt: OpenAiMessage[];
      goalsPrompt: string | null;
      timeContext: TimeContext;
      metrics: EntryMetrics | null;
      generateShortReflection?: boolean;
      isFirstEntry?: boolean;
      supportsStructuredProgress?: boolean;
      timingTraceId?: string;
      contextProtocol?: 'memory_capsules_v2';
      itemDateMs?: number;
      memoryContextJson?: string;
    },
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    const {
      content,
      aiModel,
      mood,
      aboutMe,
      userMemory,
      assistantMemory,
      assistantCommitment,
      prompt,
      goalsPrompt,
      timeContext,
      metrics,
      generateShortReflection,
      isFirstEntry,
      supportsStructuredProgress,
      timingTraceId,
      contextProtocol,
      itemDateMs,
      memoryContextJson,
    } = data;

    const userId = Number(client.user?.id);

    if (!userId) {
      client.emit('ai_stream_checkin_error', {
        statusMessage: 'invalidUserID',
        message: 'invalidUserID',
      });
      return;
    }

    const mode: AiContentMode = 'checkin';
    const serverFlowStartedAt = Date.now();
    const timing: BackendAiTimingContext | undefined = timingTraceId
      ? {
          traceId: timingTraceId,
          flow: 'create_checkin',
          startedAtMs: Date.now(),
          marks: [],
        }
      : undefined;
    markBackendAiTiming(this.logger, timing, 'gateway_request_received');

    if (client.disconnected) return;
    const cancellation = this.watchStreamDisconnect(client);
    try {
      let fullResponse = '';
      let firstResponseChunk = true;

      markBackendAiTiming(this.logger, timing, 'ai_service_start');
      const result = await this.generateForDevice(
        client,
        userId,
        aboutMe ?? '',
        userMemory,
        assistantMemory,
        assistantCommitment,
        prompt,
        goalsPrompt ?? '',
        content,
        timeContext,
        aiModel,
        mood,
        (chunk) => {
          if (client.disconnected) cancellation.cancel();
          if (cancellation.signal.aborted) return;

          fullResponse += chunk;
          if (firstResponseChunk) {
            firstResponseChunk = false;
            logServerEntryTiming({
              traceId: timingTraceId,
              event: 'FIRST_AI_REFLECTION_CHUNK',
              elapsedMs: Date.now() - serverFlowStartedAt,
              data: { characters: chunk.length },
            });
            markBackendAiTiming(this.logger, timing, 'first_chunk_emitted');
          }
          client.emit('ai_stream_checkin_chunk', { text: chunk });
        },
        mode,
        metrics,
        undefined,
        undefined,
        [],
        isFirstEntry === true,
        generateShortReflection === true,
        timing,
        supportsStructuredProgress === true,
        contextProtocol,
        itemDateMs,
        undefined,
        memoryContextJson,
        data.mediaIds,
        data.imageGenerationSupported === true,
        data.imageReferencesSupported === true,
        data.imageActionsSupported === true,
        cancellation.signal,
        data.plannerCreationSupported === true,
        data.activeScheduledReminders ?? [],
        data.webSearchSupported === true,
        data.reminderRecurrenceSupported === true,
        data.plannerCreationVersion,
        data.eventWeeklyIntervalSupported === true,
        data.plannerChatActions === true &&
          data.plannerChangesSupported === true
          ? 'chat'
          : data.plannerChangesSupported === true,
      );
      markBackendAiTiming(this.logger, timing, 'ai_service_done');

      if (cancellation.signal.aborted || client.disconnected) return;

      if (result.shortText) {
        this.captureMonitoringRecord({
          mode,
          content,
          responseText: result.content,
          fullResponseText: result.fullText ?? result.content,
          shortResponseText: result.shortText,
          tags: result.tags ?? [],
          aiModel,
          mood,
          metrics,
        });

        const donePayload = {
          content: result.content,
          fullText: result.fullText ?? result.content,
          shortText: result.shortText,
          tags: result.tags ?? [],
          serverTimings: timing?.marks,
          ...(result.usage ? { usage: result.usage } : {}),
        };
        client.emit('ai_stream_checkin_done', donePayload);
        markBackendAiTiming(this.logger, timing, 'gateway_done_emitted');
        return;
      }

      const responseText = result.content || fullResponse;
      this.captureMonitoringRecord({
        mode,
        content,
        responseText,
        fullResponseText: result.fullText ?? responseText,
        shortResponseText: result.shortText ?? null,
        tags: result.tags ?? [],
        aiModel,
        mood,
        metrics,
      });

      const donePayload = {
        content: responseText,
        tags: result.tags ?? [],
        serverTimings: timing?.marks,
        ...(result.usage ? { usage: result.usage } : {}),
      };
      logServerMemoryReview({
        step: 3,
        title: 'ВІДПОВІДЬ МОДЕЛІ',
        sourceType: 'checkin',
        traceId: timingTraceId,
        userId,
        sections: [{ label: 'ПОВНА РЕФЛЕКСІЯ', value: responseText }],
      });
      client.emit('ai_stream_checkin_done', donePayload);
      markBackendAiTiming(this.logger, timing, 'gateway_done_emitted');
    } catch (e: unknown) {
      if (cancellation.signal.aborted || client.disconnected) return;
      if (this.emitCreditError(client, e)) return;

      this.aiErrorReporter.report({
        operation: 'stream_ai_checkin',
        transport: 'websocket',
        error: e,
        userId,
        model: aiModel,
        meta: {
          mode,
          appVersion: client.data.appVersion,
          appBuild: client.data.appBuild,
          platform: client.data.platform,
        },
      });

      const err =
        e instanceof Error
          ? {
              name: e.name,
              message: e.message,
              stack: e.stack,
            }
          : {
              message: String(e),
            };

      client.emit('ai_stream_checkin_error', {
        statusMessage: 'internal',
        message: 'failedToGenerateCheckin',
        err,
      });
    } finally {
      cancellation.dispose();
    }
  }

  @SubscribeMessage('stream_ai_dialog')
  async handleStreamAiDialog(
    @MessageBody()
    data: {
      imageGenerationSupported?: boolean;
      imageReferencesSupported?: boolean;
      imageActionsSupported?: boolean;
      plannerCreationSupported?: boolean;
      plannerCreationVersion?: number;
      eventWeeklyIntervalSupported?: boolean;
      plannerChangesSupported?: boolean;
      plannerChatActions?: boolean;
      reminderRecurrenceSupported?: boolean;
      webSearchSupported?: boolean;
      activeScheduledReminders?: import('../dto/extract-assistant-memory-capsule-v2.dto').ActiveScheduledReminderV2Dto[];
      content: string;
      mediaIds?: string[];
      aiModel: AiModel;
      mood: string;
      metrics: EntryMetrics | null;
      aboutMe?: string;
      entryContent: OpenAiMessage;
      entryAiComment?: OpenAiMessage;
      entryDialogs?: OpenAiMessage[];
      userMemory: OpenAiMessage;
      assistantMemory: OpenAiMessage;
      assistantCommitment: OpenAiMessage;
      prompt: OpenAiMessage[];
      goalsPrompt: string | null;
      timeContext: TimeContext;
      mode?: AiContentMode;
      contextProtocol?: 'memory_capsules_v2';
      timingTraceId?: string;
    },
    @ConnectedSocket() client: AuthenticatedSocket,
  ) {
    const {
      content,
      aiModel,
      mood,
      metrics,
      aboutMe,
      entryContent,
      entryAiComment,
      entryDialogs,
      userMemory,
      assistantMemory,
      assistantCommitment,
      prompt,
      goalsPrompt,
      timeContext,
      mode: requestedMode,
      contextProtocol,
      timingTraceId,
    } = data;
    writeContextAudit('request.received', {
      endpoint: 'stream_ai_dialog',
      traceId: timingTraceId,
      data,
    });

    const userId = Number(client.user?.id);

    if (!userId) {
      client.emit('ai_stream_dialog_error', {
        statusMessage: 'invalidUserID',
        message: 'invalidUserID',
      });
      return;
    }

    const mode: AiContentMode =
      requestedMode === 'checkin_dialog' ? 'checkin_dialog' : 'dialog';
    const timing: BackendAiTimingContext | undefined = timingTraceId
      ? {
          traceId: timingTraceId,
          flow: mode,
          startedAtMs: Date.now(),
          marks: [],
        }
      : undefined;
    markBackendAiTiming(this.logger, timing, 'gateway_request_received');

    if (client.disconnected) return;
    const cancellation = this.watchStreamDisconnect(client);
    try {
      const result = await this.generateForDevice(
        client,
        userId,
        aboutMe ?? '',
        userMemory,
        assistantMemory,
        assistantCommitment,
        prompt,
        goalsPrompt ?? '',
        content,
        timeContext,
        aiModel,
        mood,
        (chunk) => {
          if (client.disconnected) cancellation.cancel();
          if (cancellation.signal.aborted) return;

          client.emit('ai_stream_dialog_chunk', { text: chunk });
        },
        mode,
        metrics,
        entryContent,
        entryAiComment,
        entryDialogs ?? [],
        false,
        false,
        timing,
        false,
        contextProtocol,
        undefined,
        undefined,
        undefined,
        data.mediaIds,
        data.imageGenerationSupported === true,
        data.imageReferencesSupported === true,
        data.imageActionsSupported === true,
        cancellation.signal,
        data.plannerCreationSupported === true,
        data.activeScheduledReminders ?? [],
        data.webSearchSupported === true,
        data.reminderRecurrenceSupported === true,
        data.plannerCreationVersion,
        data.eventWeeklyIntervalSupported === true,
        data.plannerChatActions === true &&
          data.plannerChangesSupported === true
          ? 'chat'
          : data.plannerChangesSupported === true,
      );

      if (cancellation.signal.aborted || client.disconnected) return;

      const fullResponse = result.content;
      this.captureMonitoringRecord({
        mode,
        content,
        responseText: fullResponse,
        aiModel,
        mood,
        metrics,
      });

      logServerMemoryReview({
        step: 3,
        title: 'ВІДПОВІДЬ МОДЕЛІ',
        sourceType: mode,
        traceId: timingTraceId,
        userId,
        durationMs: timing ? Date.now() - timing.startedAtMs : undefined,
        sections: [{ label: 'ПОВНА ВІДПОВІДЬ', value: fullResponse }],
      });

      client.emit('ai_stream_dialog_done', {
        content: fullResponse,
        tags: [],
      });
    } catch (e) {
      if (cancellation.signal.aborted || client.disconnected) return;
      if (this.emitCreditError(client, e)) return;

      this.aiErrorReporter.report({
        operation: 'stream_ai_dialog',
        transport: 'websocket',
        error: e,
        userId,
        model: aiModel,
        meta: {
          mode,
          appVersion: client.data.appVersion,
          appBuild: client.data.appBuild,
          platform: client.data.platform,
        },
      });

      const err =
        e instanceof Error
          ? {
              name: e.name,
              message: e.message,
              stack: e.stack,
            }
          : {
              message: String(e),
            };

      client.emit('ai_stream_dialog_error', {
        statusMessage: 'internal',
        message: 'failedToGenerateDialog',
        err,
      });
    } finally {
      cancellation.dispose();
    }
  }

  private captureMonitoringRecord(params: {
    mode: AiContentMode;
    content: string;
    responseText: string;
    aiModel: AiModel;
    mood: string;
    metrics: EntryMetrics | null;
    fullResponseText?: string | null;
    shortResponseText?: string | null;
    tags?: string[] | null;
  }) {
    void this.aiResponseMonitoringService.captureSafely({
      mode: params.mode,
      entryText: params.content,
      responseText: params.responseText,
      aiModel: params.aiModel,
      mood: params.mood,
      metrics: params.metrics,
      fullResponseText: params.fullResponseText ?? null,
      shortResponseText: params.shortResponseText ?? null,
      tags: params.tags ?? null,
    });
  }
}
