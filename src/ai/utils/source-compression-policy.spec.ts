import { describe, it, expect } from '@jest/globals';
import {
  selectSourceCompression,
  sourceCompressionInstruction,
} from './source-compression-policy';

describe('source compression policy', () => {
  const count = (s: string) => s.length; // deterministic tokenizer boundary, no provider call
  it.each<[number, string, string]>([
    [200, 'shorten only if', 'short_original'],
    [201, 'Aim for 50–65%', 'empty_candidate'],
    [347, 'Aim for 50–65%', 'empty_candidate'],
  ])(
    'applies the shared policy at %i tokens',
    (tokens, instruction, reason) => {
      for (const field of [
        'userDigest',
        'assistantMemory',
        'user.text',
        'assistant.text',
      ] as const) {
        expect(sourceCompressionInstruction(tokens, field)).toContain(
          `For ${field}: `,
        );
        expect(sourceCompressionInstruction(tokens, field)).toContain(
          instruction,
        );
      }
      expect(
        selectSourceCompression('x'.repeat(tokens), '', count).reason,
      ).toBe(reason);
    },
  );
  it('keeps short originals without asking the model to reproduce them', () => {
    const original = 'Mixed feelings; promised a call, not yet made.';
    expect(selectSourceCompression(original, '', count)).toMatchObject({
      text: original,
      representation: 'verbatim',
    });
  });
  it.each(['123', '1234'])(
    'preserves a concise original when the candidate %s saves no tokens',
    (candidate) => {
      expect(selectSourceCompression('abc', candidate, count)).toMatchObject({
        text: 'abc',
        representation: 'verbatim',
        reason: 'no_token_saving',
      });
    },
  );
  it('retains existing selection for long sources regardless of size saving', () => {
    const original = 'x'.repeat(1000);
    for (const candidate of [
      'y'.repeat(801),
      'y'.repeat(1000),
      'y'.repeat(1200),
    ])
      expect(selectSourceCompression(original, candidate, count)).toMatchObject(
        {
          text: candidate,
          representation: 'digest',
          reason: 'compressed',
          originalTokens: 1000,
          candidateTokens: candidate.length,
        },
      );
  });
  it('also preserves a generated capsule for a short source', () => {
    expect(
      selectSourceCompression('Short source', ' Capsule ', count),
    ).toMatchObject({
      text: 'Capsule',
      representation: 'digest',
    });
  });
  it('falls back to the original only when the candidate is empty', () => {
    const original = 'x'.repeat(1000);
    for (const candidate of ['', ' \n '])
      expect(selectSourceCompression(original, candidate, count)).toMatchObject(
        {
          text: original,
          representation: 'verbatim',
          reason: 'empty_candidate',
        },
      );
  });
  it('accepts meaningful token savings and never truncates the selected text', () => {
    const candidate = 'a'.repeat(798) + '!?';
    expect(
      selectSourceCompression('x'.repeat(1000), candidate, count),
    ).toMatchObject({ text: candidate, representation: 'digest' });
  });
});
