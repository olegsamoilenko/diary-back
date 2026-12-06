import { describe, expect, it } from '@jest/globals';
import { parseFeedDisplay } from './feed-display';

describe('feed display settings', () => {
  it('accepts independent filters and restricts scrolling to calendar', () => {
    expect(
      parseFeedDisplay({
        section: 'entriesCards',
        changes: { showCheckins: false },
      }).changes,
    ).toEqual({ showCheckins: false });
    expect(
      parseFeedDisplay({ section: 'todayCards', changes: { tasks: false } })
        .changes,
    ).toEqual({ tasks: false });
    expect(
      parseFeedDisplay({
        section: 'calendarCards',
        changes: { collapseWeekOnScroll: false },
      }).changes,
    ).toEqual({ collapseWeekOnScroll: false });
    expect(() =>
      parseFeedDisplay({
        section: 'todayCards',
        changes: { collapseWeekOnScroll: true },
      }),
    ).toThrow();
  });
  it('rejects invalid sections, unsupported fields and non-boolean switches', () => {
    for (const value of [
      null,
      { section: 'userId', changes: { goals: false } },
      { section: 'todayCards', changes: { hidden: false } },
      { section: 'calendarCards', changes: { goals: 'false' } },
    ]) {
      expect(() => parseFeedDisplay(value)).toThrow();
    }
  });
});
