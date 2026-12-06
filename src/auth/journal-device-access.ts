import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { UserSession } from './entities/user-session.entity';

export function proofHash(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value))
    throw new BadRequestException('Device proof required');
  return createHash('sha256').update(value).digest('hex');
}

export type Control = {
  primary_device: string;
  primary_proof: string;
  recovery_hash: string | null;
  recovery_box: string | null;
  recovery_used_by: string | null;
};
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
  device: string,
  proof: unknown,
  admin: boolean,
) {
  const state = await control(manager, user);
  if (!state) return;
  const hash = proofHash(proof);
  if (state.primary_device === device && state.primary_proof === hash) return;
  if (
    !admin &&
    (await manager.getRepository(UserSession).exist({
      where: {
        userId: user,
        deviceId: device,
        pairingKind: 'android',
        journalProofHash: hash,
      },
    }))
  )
    return;
  throw new ForbiddenException('Journal device access denied');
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
