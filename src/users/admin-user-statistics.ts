import { BadRequestException } from '@nestjs/common';
import { SelectQueryBuilder } from 'typeorm';
import { User } from './entities/user.entity';
import { logUserMatch } from '../logs/log-user-match';
import {
  tourCardFieldsSql,
  type TourCardFields,
} from '../logs/tour-card-fields';

export type JourneyLog = { name: string } & TourCardFields;
export type JourneyProgress = { onboarding?: JourneyLog; tour?: JourneyLog };

// Registration selects the cohort. A later visit can advance either journey.
export const lastJourneyEventsSql = `
  SELECT DISTINCT ON (u.id, flow) u.id, l.name,
    CASE WHEN starts_with(l.name, 'app_tour_') THEN 'tour' ELSE 'onboarding' END AS flow,
    ${tourCardFieldsSql}
  FROM users u JOIN logs l ON ${logUserMatch}
  WHERE u.id = ANY($1::int[]) AND l.source = 'frontend' AND l.ts <= CURRENT_TIMESTAMP
    AND (l.name ~ '^onboarding_story_[1-4]_(viewed|continued|back|skipped|completed)$'
      OR l.name ~ '^app_tour_([a-z0-9_]+_viewed|started|ended|skipped|completed)$')
  ORDER BY u.id, flow, l.ts DESC, l.id DESC`;

export const ADMIN_TIMEZONE = 'Europe/Kyiv';
export type RegistrationRange = { from: string; to: string };

export function registrationRange(from: string, to: string): RegistrationRange {
  for (const value of [from, to]) {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value
    ) {
      throw new BadRequestException('Вкажіть коректні дати від і до.');
    }
  }
  if (from > to)
    throw new BadRequestException('Дата від має бути не пізніше дати до.');
  return { from, to };
}

export function positiveInteger(value: unknown, fallback: number): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new BadRequestException(
      'Сторінка та кількість мають бути додатними цілими числами.',
    );
  }
  return number;
}

// users.createdAt is a PostgreSQL timestamp without time zone, stored in UTC.
// Keep the indexed column bare in predicates and convert inclusive Kyiv dates.
export function filterRegistrations(
  qb: SelectQueryBuilder<User>,
  range: RegistrationRange,
) {
  return qb.andWhere(
    `u.createdAt >= (CAST(:from AS date)::timestamp AT TIME ZONE :zone) AT TIME ZONE 'UTC'
     AND u.createdAt < ((CAST(:to AS date) + 1)::timestamp AT TIME ZONE :zone) AT TIME ZONE 'UTC'`,
    { ...range, zone: ADMIN_TIMEZONE },
  );
}

export const adminPrivateFields = new Set([
  'hash',
  'password',
  'passwordResetCode',
  'passwordChangeToken',
  'emailVerificationCode',
  'phoneVerificationCode',
  'deleteAccountVerificationCode',
  'resetPinVerificationCode',
  'newEmailVerificationCode',
  'dekEncrypted',
  'purchaseToken',
  'linkedPurchaseToken',
  'receipt',
  'receiptData',
]);

export function publicAdminData<T>(value: T): T {
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(publicAdminData) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !adminPrivateFields.has(key))
        .map(([key, item]) => [key, publicAdminData(item)]),
    ) as T;
  }
  return value;
}
