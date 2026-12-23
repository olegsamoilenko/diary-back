import { BadRequestException } from '@nestjs/common';
import { isCheckinButtonId } from './checkin-settings';

const shared = [
  'moments',
  'conversations',
  'tasks',
  'events',
  'reminders',
  'goals',
  'habits',
];
const plannerKinds = [
  'goal',
  'event',
  'task',
  'habit',
  'reminder',
  'checklist',
  'note',
];
const tones = [
  'theme',
  'accent',
  'sand',
  'rose',
  'peach',
  'sage',
  'mint',
  'sky',
  'lavender',
  'slate',
  'cream',
  'lemon',
  'apricot',
  'clay',
  'olive',
  'aqua',
  'periwinkle',
  'mauve',
];
const tabs = [
  'today',
  'entries',
  'calendar',
  'goals',
  'progress',
  'conversations',
  'community',
  'images',
  'settings',
];
const fields = {
  plannerVisibility: plannerKinds,
  todayCards: [
    ...shared,
    'entries',
    'checkins',
    'morning',
    'beforeSleep',
    'summary',
  ],
  calendarCards: [...shared, 'collapseWeekOnScroll'],
  entriesCards: ['showCheckins', 'showMoments'],
};

type Section =
  | keyof typeof fields
  | 'plannerAppearance'
  | 'plannerArchive'
  | 'navigationTabs';
function valid(section: Section, key: string, value: unknown) {
  if (section === 'calendarCards' && key === 'dayPeriod') {
    return (
      typeof value === 'string' &&
      /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) &&
      value.slice(0, 5) !== value.slice(6)
    );
  }
  if (section === 'navigationTabs') {
    if (key === 'checkinMenuOrder')
      return (
        Array.isArray(value) &&
        value.length <= 116 &&
        new Set(value).size === value.length &&
        value.every(isCheckinButtonId)
      );
    if (key === 'order')
      return (
        Array.isArray(value) &&
        value.length === tabs.length + Number(value.includes('my-journey')) &&
        new Set(value).size === value.length &&
        value.every(
          (id) =>
            typeof id === 'string' &&
            (id === 'my-journey' || tabs.includes(id)),
        )
      );
    return (
      tabs.includes(key) && key !== 'settings' && typeof value === 'boolean'
    );
  }
  if (section === 'plannerArchive')
    return (
      key === 'months' &&
      typeof value === 'number' &&
      [0, 1, 3, 6, 12].includes(value)
    );
  if (section === 'plannerAppearance') {
    if (key === 'mode')
      return (
        typeof value === 'string' &&
        ['theme', 'accent', 'custom'].includes(value)
      );
    if (typeof value !== 'string') return false;
    return plannerKinds.some(
      (kind) =>
        (key === 'color.' + kind &&
          (value === 'theme' || /^#[0-9a-f]{6}$/i.test(value))) ||
        (key === 'background.' + kind && tones.includes(value)),
    );
  }
  return fields[section].includes(key) && typeof value === 'boolean';
}

function flags(
  value: unknown,
  section: Section,
): Record<string, boolean | string | number | string[]> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.entries(value).some(([key, flag]) => !valid(section, key, flag))
  ) {
    throw new BadRequestException('Invalid feed display flags');
  }
  return value as Record<string, boolean | string | number | string[]>;
}

export function parseFeedDisplay(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('section' in value) ||
    (value.section !== 'todayCards' &&
      value.section !== 'calendarCards' &&
      value.section !== 'entriesCards' &&
      value.section !== 'plannerVisibility' &&
      value.section !== 'plannerAppearance' &&
      value.section !== 'plannerArchive' &&
      value.section !== 'navigationTabs') ||
    !('changes' in value)
  ) {
    throw new BadRequestException('Invalid feed display update');
  }
  const section = value.section;
  const changes = flags(value.changes, section);
  const initial = 'initial' in value ? flags(value.initial, section) : {};
  if (!Object.keys(changes).length && !Object.keys(initial).length)
    throw new BadRequestException('Missing feed display changes');
  return { section, changes, initial };
}
