import { it, expect, jest } from '@jest/globals';
import { inviteTerms, openInvite, WebInvitesController } from './web-invites';
import { UnauthorizedException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

const terms = {
  label: ' Test ',
  days: 30,
  credits: 30000,
  tier: 'lite-m1',
  validDays: 7,
} as Parameters<typeof inviteTerms>[0];

it('issues only the code, persists its digest and validated terms', async () => {
  const insert = jest.fn();
  const controller = new WebInvitesController({
    getRepository: () => ({ insert }),
  } as unknown as DataSource);
  const { code } = await controller.issue(terms, { user: { id: 5 } });
  expect(code).toMatch(/^([A-F0-9]{6}-){5}[A-F0-9]{6}$/);
  const row = insert.mock.calls[0][0] as { digest: string };
  expect(row).toMatchObject({
    label: 'Test',
    createdBy: 5,
    credits: 30000,
    days: 30,
  });
  expect(row.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(row)).not.toContain(code.replace(/-/g, ''));
});

it.each([
  { days: 0 },
  { days: 1.5 },
  { validDays: 366 },
  { credits: 0 },
  { credits: 1000001 },
  { tier: 'other' },
])('rejects invalid terms %j', (patch) => {
  expect(() => inviteTerms({ ...terms, ...patch } as typeof terms)).toThrow();
});

it.each([
  { userId: 1 },
  { revokedAt: new Date() },
  { activateBy: new Date(0) },
])('rejects consumed, revoked or expired codes %j', async (patch) => {
  const query = {
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    setLock: jest.fn().mockReturnThis(),
    getOne: async () => ({
      activateBy: new Date(Date.now() + 60000),
      ...patch,
    }),
  };
  const manager = {
    createQueryBuilder: () => query,
  } as unknown as EntityManager;
  await expect(
    openInvite(manager, {
      name: 'Test',
      email: 'test@example.org',
      auth: 'a'.repeat(43),
      code: 'B'.repeat(36),
      envelope: 'c'.repeat(102),
    }),
  ).rejects.toThrow(UnauthorizedException);
});
