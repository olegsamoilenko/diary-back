import type { OpenAiMessage } from '../types';

/** The client sets roles from stored capsule fields, never from text in a diary. */
export function journalEvidenceMessage(message: OpenAiMessage): OpenAiMessage {
  return {
    role:
      message.role === 'assistant' &&
      message.content.startsWith('[Archived Nemory reply: extracted memory]\n')
        ? 'assistant'
        : 'user',
    content: message.content,
  };
}

/** Old standalone snapshots are plain text. Only the versioned envelope has roles. */
export function readJournalHistory(snapshot?: string): OpenAiMessage[] | null {
  if (!snapshot?.startsWith('{"journalHistoryVersion":1,')) return null;
  try {
    const data = JSON.parse(snapshot) as {
      journalHistoryVersion: number;
      messages: OpenAiMessage[];
    };
    if (
      data.journalHistoryVersion !== 1 ||
      !Array.isArray(data.messages) ||
      !data.messages.length ||
      !data.messages.every(
        (m) =>
          m &&
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim(),
      )
    )
      return null;
    return data.messages.map(journalEvidenceMessage);
  } catch {
    return null;
  }
}
