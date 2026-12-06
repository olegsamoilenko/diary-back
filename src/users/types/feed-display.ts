import { BadRequestException } from '@nestjs/common';

const shared = [
  'conversations',
  'tasks',
  'events',
  'reminders',
  'goals',
  'habits',
];
const fields = {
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

function flags(value: unknown, allowed: string[]): Record<string, boolean> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.entries(value).some(
      ([key, flag]) => !allowed.includes(key) || typeof flag !== 'boolean',
    )
  ) {
    throw new BadRequestException('Invalid feed display flags');
  }
  return value as Record<string, boolean>;
}

export function parseFeedDisplay(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('section' in value) ||
    (value.section !== 'todayCards' &&
      value.section !== 'calendarCards' &&
      value.section !== 'entriesCards') ||
    !('changes' in value)
  ) {
    throw new BadRequestException('Invalid feed display update');
  }
  const section = value.section;
  const changes = flags(value.changes, fields[section]);
  const initial =
    'initial' in value ? flags(value.initial, fields[section]) : {};
  if (!Object.keys(changes).length && !Object.keys(initial).length)
    throw new BadRequestException('Missing feed display changes');
  return { section, changes, initial };
}
