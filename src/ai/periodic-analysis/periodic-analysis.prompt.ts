import {
  responseLengthInstruction,
  responseVisibleTokens,
} from '../utils/response-length';
import type { AnalysisKind } from './periodic-analysis.dto';

// Main response contains text only; every period capsule is prepared by Luna.
export const PERIODIC_ANALYSIS_PERIODS = {
  day: {
    capsuleLimit: 900,
    task: `Your analysis and today's sources inform the capsule used in later analyses. Lead with the most useful insight the person might have missed. Ground it in specific moments: what triggered a reaction, what the response achieved in the moment and what followed. Explain the plausible psychological mechanism in everyday language.
Where history is relevant, compare a concrete earlier episode with today's: what repeated, changed or broke the pattern, and what does that suggest? Develop other significant themes when supported. Consider exceptions and contrary evidence. A single episode can suggest a hypothesis; establish recurrence from distinct episodes.
Translate the strongest insight into one or two feasible steps for the next similar situation: when to act, what to try and what observable change would help test the explanation. Give rich days room for depth; keep sparse days proportionate.`,
  },
  week: {
    capsuleLimit: 1200,
    task: 'Synthesize the week: repetitions, changes in state, actions, habits and goals. Compare supplied history; suggest next-week adjustments without retelling each day.',
  },
  month: {
    capsuleLimit: 1500,
    task: 'Analyze monthly trends, recurring difficulties, progress and changing priorities. Compare history; distinguish fluctuations from lasting changes and suggest actions without retelling each week.',
  },
  year: {
    capsuleLimit: 1800,
    task: 'Analyze annual changes, relationships, wellbeing and goals through the supplied asOf. If the year is still open, state this cutoff; never infer later outcomes. Compare supplied periods and suggest realistic priorities without retelling each month.',
  },
} as const satisfies Record<
  AnalysisKind,
  { capsuleLimit: number; task: string }
>;

export function buildPeriodicAnalysisTask(
  kind: AnalysisKind,
  visibleTokens = responseVisibleTokens(null, kind),
): {
  instructions: string;
  output: string;
} {
  const period = PERIODIC_ANALYSIS_PERIODS[kind];
  return {
    instructions: [
      `TASK — ${kind.toUpperCase()} ANALYSIS\n${period.task}`,
      'Ground safety advice in user evidence, not prior AI speculation. Unspecified fear alone does not warrant crisis/self-harm boilerplate; respond to concrete danger signals.',

      kind === 'week'
        ? 'Review every supplied dated dailyCapsule. missingDays are unknown; previousAnalyses are earlier WEEK capsules, not current-week events.'
        : '',
      kind === 'year'
        ? 'Review every supplied dated monthlyCapsule. missingMonths are unknown; previousAnalyses are earlier YEAR capsules. State coverage gaps; do not infer continuity or annual totals from missing or overlapping evidence.'
        : '',
      `PERIOD AND LENGTH\nUse start/end, timezone and asOf; analyze only the lived period. Future tasks are not overdue. ${responseLengthInstruction(visibleTokens)}`,
    ]
      .filter(Boolean)
      .join('\n\n'),
    output:
      'Return JSON {"text":"analysis"}. Do not generate a capsule; Luna creates it separately. No text outside JSON or code fences. In follow-up dialog answer in plain text.',
  };
}

export function buildPeriodicAnalysisDialogTask(
  kind: AnalysisKind,
  visibleTokens = responseVisibleTokens(null, 'dialog'),
): string {
  return `TASK — DIALOG ABOUT THE ${kind.toUpperCase()} ANALYSIS
Answer the latest follow-up using the saved analysis, its source context and this dialog. Develop the user's question, correction or new information; do not regenerate the period summary. The original context remains historical, not new measurements. Return plain text with useful Markdown, without JSON or a capsule.
For this follow-up, the following guide supersedes the original analysis length instructions.
${responseLengthInstruction(visibleTokens)}`;
}
