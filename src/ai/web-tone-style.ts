import { BadRequestException } from '@nestjs/common';
import type { AiPrefsPayload, ResponseStyle, StylePresetId } from './types';
import { isStylePreset } from './utils/presets';

const options = {
  role: ['friend', 'coach', 'therapeutic', 'mentor', 'teacher'],
  tone: ['warm', 'neutral', 'playful', 'calm', 'energetic'],
  sensitivity: ['very_gentle', 'balanced', 'friend_like'],
  directness: ['soft', 'balanced', 'direct'],
  challenge: ['none', 'gentle', 'strong'],
  mirroring: ['low', 'normal', 'high'],
  humor: ['off', 'light', 'normal'],
  sarcasm: ['off', 'light', 'normal', 'sarcastic'],
  length: ['short', 'normal', 'detailed'],
  depth: ['light', 'balanced', 'deep'],
  delivery: ['straight', 'explanations', 'examples', 'metaphors'],
  phraseOfTheDay: ['on', 'off'],
} satisfies { [K in keyof ResponseStyle]?: ResponseStyle[K][] };

type Field = keyof typeof options;
type Change = { baseRowVersion: number } & (
  | { preset: StylePresetId | null }
  | { style: Partial<ResponseStyle> }
);

export function parseToneStyle(input: unknown): Change {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !('baseRowVersion' in input) ||
    typeof input.baseRowVersion !== 'number' ||
    !Number.isSafeInteger(input.baseRowVersion) ||
    input.baseRowVersion < 1
  )
    throw new BadRequestException();
  const baseRowVersion = input.baseRowVersion;
  if (
    Object.keys(input).length === 2 &&
    'preset' in input &&
    (input.preset === null || isStylePreset(input.preset))
  )
    return { baseRowVersion, preset: input.preset };
  if (
    Object.keys(input).length === 3 &&
    'field' in input &&
    'value' in input &&
    typeof input.field === 'string' &&
    Object.hasOwn(options, input.field) &&
    typeof input.value === 'string'
  ) {
    const choices: readonly string[] = options[input.field as Field];
    if (choices.includes(input.value))
      return { baseRowVersion, style: { [input.field]: input.value } };
  }
  throw new BadRequestException();
}

export function webToneStyle({ prefsJson, rowVersion }: AiPrefsPayload) {
  return {
    rowVersion,
    preset: prefsJson.preset ?? null,
    style: Object.fromEntries(
      (Object.keys(options) as Field[]).map((key) => [
        key,
        prefsJson.style[key],
      ]),
    ),
  };
}
