import { describe, expect, it } from '@jest/globals';
import { parseFeedDisplay } from './feed-display';

describe('feed display settings', () => {
  it('accepts custom and fixed check-in buttons but rejects duplicates and scheduled slots', () => {
    const parse = (checkinMenuOrder: string[]) =>
      parseFeedDisplay({
        section: 'navigationTabs',
        changes: { checkinMenuOrder },
      });
    const ids = ['custom:12345678-1234-4123-8123-123456789abc', 'daily'];
    expect(parse(ids).changes).toEqual({ checkinMenuOrder: ids });
    expect(() => parse(['daily', 'daily'])).toThrow();
    expect(() => parse(['morning'])).toThrow();
  });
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
  it('accepts a tab permutation and prevents hiding settings or storing a broken order', () => {
    const order = [
      'settings',
      'entries',
      'calendar',
      'goals',
      'progress',
      'conversations',
      'community',
      'images',
      'today',
    ];
    const parse = (changes: unknown) =>
      parseFeedDisplay({ section: 'navigationTabs', changes });
    expect(parse({ order, images: false }).changes).toEqual({
      order,
      images: false,
    });
    for (const changes of [
      { settings: false },
      { order: order.slice(1) },
      { order: order.map(() => 'today') },
      { unknown: true },
    ]) {
      expect(() => parse(changes)).toThrow();
    }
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
