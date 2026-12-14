import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { UserSession } from './entities/user-session.entity';

export function proofHash(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value))
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Device proof required',
      code: 'DEVICE_PROOF_REQUIRED',
    });
  return createHash('sha256').update(value).digest('hex');
}

export type JournalPhrase = {
  version: 1;
  salt: string;
  box: string;
  hash: string;
  usedBy?: string;
};
export type Control = {
  phrase?: JournalPhrase | null;
  generation?: number;
  primary_device: string;
  primary_proof: string;
  recovery_hash: string | null;
  recovery_box: string | null;
  recovery_used_by: string | null;
};
export function journalStorageScope(
  user: number,
  state: Control | undefined,
  supportsGenerations: boolean,
) {
  if (!state?.generation) return {};
  if (!supportsGenerations)
    throw new ForbiddenException('Updated journal service required');
  return { journalScope: -(state.generation * 2147483648 + user) };
}
export async function control(
  manager: EntityManager,
  user: number,
): Promise<Control | undefined> {
  const rows: Control[] = await manager.query(
    'SELECT * FROM journal_device_control WHERE user_id=$1',
    [user],
  );
  return rows[0];
}

export async function requireJournalRole(
  manager: EntityManager,
  user: number,
  deviceId: string | undefined,
  proof: unknown,
  admin: boolean,
) {
  if (!deviceId || deviceId.startsWith('web-'))
    throw new UnauthorizedException();
  // Resolve role and storage from one database snapshot, including concurrent recovery.
  const rows = await manager.query<
    (Control & { member: string | null; kind: string | null })[]
  >(
    'SELECT c.*, s."journalProofHash" AS member, s."pairingKind" AS kind FROM user_sessions s LEFT JOIN journal_device_control c ON c.user_id=s."userId" WHERE s."userId"=$1 AND s."deviceId"=$2',
    [user, deviceId],
  );
  const state = rows[0];
  if (!state || state.kind === 'web') throw new UnauthorizedException();
  if (state.primary_device) {
    const hash = proofHash(proof);
    if (
      !(state.primary_device === deviceId && state.primary_proof === hash) &&
      !(!admin && state.kind === 'android' && state.member === hash)
    )
      throw new ForbiddenException('Journal device access denied');
  }
  return state;
}

export type PairingOrigin = {
  kind: 'android' | 'web';
  approvedBy: string;
  approverHash: string;
  memberHash?: string;
  label?: string;
  approverLabel?: string;
};
export function deviceLabel(label: unknown) {
  return typeof label === 'string'
    ? label.trim().slice(0, 80) || 'Android'
    : 'Android';
}

// The caller holds the user row lock through creation of the recipient session.
export async function recordPrimary(
  manager: EntityManager,
  user: number,
  origin: PairingOrigin,
) {
  await manager.query(
    'INSERT INTO journal_device_control(user_id,primary_device,primary_proof) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [user, origin.approvedBy, origin.approverHash],
  );
  const state = await control(manager, user);
  if (
    state?.primary_device !== origin.approvedBy ||
    state.primary_proof !== origin.approverHash
  )
    throw new ForbiddenException('Primary device required');
  await manager.getRepository(UserSession).update(
    { userId: user, deviceId: origin.approvedBy },
    {
      pairingKind: 'android',
      journalProofHash: origin.approverHash,
      journalLabel: deviceLabel(origin.approverLabel),
    },
  );
}
