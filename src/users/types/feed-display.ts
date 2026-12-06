import { BadRequestException } from '@nestjs/common';

const shared = [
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
  entriesCards: ['showCheckins'],
};

type Section = keyof typeof fields | 'plannerAppearance' | 'plannerArchive';
function valid(section: Section, key: string, value: unknown) {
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
): Record<string, boolean | string | number> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.entries(value).some(([key, flag]) => !valid(section, key, flag))
  ) {
    throw new BadRequestException('Invalid feed display flags');
  }
  return value as Record<string, boolean | string | number>;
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
      value.section !== 'plannerArchive') ||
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
