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
  it('validates planner values per section and permits independent edits', () => {
    for (const [section, changes] of [
      ['plannerVisibility', { note: false }],
      ['plannerArchive', { months: 0 }],
      [
        'plannerAppearance',
        { 'color.note': 'theme', 'background.task': 'rose', mode: 'custom' },
      ],
    ])
      expect(parseFeedDisplay({ section, changes }).changes).toEqual(changes);
    for (const [section, changes] of [
      ['plannerVisibility', { unknown: false }],
      ['plannerArchive', { months: -1 }],
      ['plannerAppearance', { 'color.task': 'red' }],
    ])
      expect(() => parseFeedDisplay({ section, changes })).toThrow();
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
