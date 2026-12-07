import {
  ArrayMaxSize,
  IsBoolean,
  IsArray,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  ActiveMemoryCommitmentV2Dto,
  ActiveScheduledReminderV2Dto,
} from './extract-assistant-memory-capsule-v2.dto';

import { WithExtractionAudioContextDto } from './extraction-audio-context.dto';

export class ExtractDialogMemoryCapsuleV2Dto extends WithExtractionAudioContextDto {
  /** Presence opts into durable facts. Legacy callers omit this field. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(24)
  @IsString({ each: true })
  @MaxLength(800, { each: true })
  knownDurableFacts?: string[];

  @IsOptional() @IsString() @MaxLength(60000) plannerContext?: string;
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ActiveScheduledReminderV2Dto)
  previousActiveReminders?: ActiveScheduledReminderV2Dto[];
  @IsOptional()
  @IsBoolean()
  plannerCreationSupported?: boolean;
  @IsOptional() @IsIn([2]) plannerCreationVersion?: number;
  @IsOptional() @IsBoolean() eventWeeklyIntervalSupported?: boolean;
  @IsOptional() @IsBoolean() plannerChangesSupported?: boolean;
  @IsOptional() @IsBoolean() plannerChatActions?: boolean;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  allowedPlannerAudioIds?: string[];
  @IsOptional() @IsBoolean() reminderRecurrenceSupported?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(15000)
  previousAssistantText?: string;

  @IsString()
  @IsIn(['dialog'])
  @IsOptional()
  sourceType?: 'dialog';

  @IsString()
  @IsIn(['dialog', 'checkin_dialog'])
  @IsOptional()
  reviewSourceType?: 'dialog' | 'checkin_dialog';

  @IsString()
  userText!: string;

  @IsString()
  assistantText!: string;

  @IsObject()
  @IsOptional()
  personalTagCatalog?: Record<string, unknown>;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ActiveMemoryCommitmentV2Dto)
  @IsOptional()
  activeCommitments?: ActiveMemoryCommitmentV2Dto[];

  @IsNumber()
  @IsOptional()
  maxTextChars?: number;

  @IsString()
  @MaxLength(128)
  @IsOptional()
  timingTraceId?: string;

  @IsString()
  @MaxLength(10)
  @IsOptional()
  currentLocalDate?: string;

  @IsString()
  @MaxLength(5)
  @IsOptional()
  currentLocalTime?: string;

  @IsString()
  @MaxLength(64)
  @IsOptional()
  timezone?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ActiveScheduledReminderV2Dto)
  @IsOptional()
  activeScheduledReminders?: ActiveScheduledReminderV2Dto[];

  @IsOptional()
  @IsBoolean()
  plannerLookupSupported?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(12000)
  plannerLookupFacts?: string;
}
