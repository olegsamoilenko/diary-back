/** Compare prose with prose, excluding dates/metrics/envelope and using one tokenizer. */
const SHORT_SOURCE_MAX_TOKENS = 200;

export function sourceCompressionInstruction(
  tokens: number,
  field:
    | 'userDigest'
    | 'assistantMemory'
    | 'user.text'
    | 'assistant.text' = 'userDigest',
): string {
  const policy =
    tokens <= SHORT_SOURCE_MAX_TOKENS
      ? 'Short source: shorten only if the same meaning can be expressed in fewer tokens, for example by removing repetition. Preserve certainty, negation and conditions. No target length.'
      : 'Aim for 50–65% of the original token count. Preserve all distinct meanings, conditions and degrees of certainty.';
  return `For ${field}: ${policy} If the original is already concise or cannot be shortened faithfully, leave ${field} empty; the application keeps the original. Extract other requested fields independently.`;
}

export function selectSourceCompression(
  original: string,
  candidate: string,
  count: (text: string) => number,
) {
  const originalTokens = count(original);
  const candidateTokens = count(candidate);
  const short = originalTokens <= SHORT_SOURCE_MAX_TOKENS;
  const hasCandidate = !!candidate.trim();
  const compressed =
    hasCandidate && (!short || candidateTokens < originalTokens);
  return {
    text: compressed ? candidate.trim() : original,
    representation: compressed ? ('digest' as const) : ('verbatim' as const),
    originalTokens,
    candidateTokens,
    reason: compressed
      ? 'compressed'
      : short && hasCandidate
        ? 'no_token_saving'
        : short
          ? 'short_original'
          : 'empty_candidate',
  };
}
