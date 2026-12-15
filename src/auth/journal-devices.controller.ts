import { pairedMobileProfile } from './paired-mobile-profile';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import type { Response } from 'express';
import { User } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { Role } from '../users/types/role';
import { SessionsService } from './sessions.service';
import { UserSession } from './entities/user-session.entity';
import { control, deviceLabel, proofHash } from './journal-device-access';

type Actor = { user: { id: number; deviceId: string } };
type Action = {
  proof: string;
  owner?: number;
  target?: number;
  action?: string;
  verifier?: string;
  box?: string;
  resumeInstallation?: boolean;
  salt?: string;
};
type Member = {
  id: number;
  deviceId: string;
  pairingKind: 'android' | 'web';
  label: string;
  journalProofHash: string | null;
  connectedAt: Date;
};

@Controller('auth/journal-devices')
@UseGuards(AuthGuard('jwt'))
export class JournalDevicesController {
  constructor(
    private readonly db: DataSource,
    private readonly sessions: SessionsService,
    private readonly users: UsersService,
  ) {}

  private async members(m: EntityManager, owner: number) {
    return m.query<Member[]>(
      `SELECT id,"deviceId","pairingKind","journalProofHash","createdAt" AS "connectedAt",
      CASE WHEN "pairingKind"='web' THEN 'Nemory Web' ELSE COALESCE(NULLIF("journalLabel",''),'Android') END AS label
      FROM user_sessions WHERE "userId"=$1 AND "pairingKind" IS NOT NULL
      AND ("pairingKind"<>'web' OR "createdAt">now()-interval '30 days') ORDER BY id`,
      [owner],
    );
  }

  @Post('status')
  @HttpCode(200)
  async status(@Req() req: Actor, @Body() body: Action) {
    const { id, deviceId } = req.user;
    await this.sessions.requireMobileSession(id, deviceId);
    const state = await control(this.db.manager, id);
    if (!state) return { role: 'unpaired' };
    const hash = proofHash(body.proof);
    let primary =
      state.primary_device === deviceId && state.primary_proof === hash;
    if (
      !primary &&
      typeof body.resumeInstallation === 'boolean' &&
      state.primary_proof === hash
    ) {
      primary = await this.resumePrimary(id, deviceId, hash);
    }
    const needsRecoveryOptions = !primary || body.resumeInstallation === false;
    let verified = false;
    const phraseEnabled = state.phrase !== undefined;
    let registered = false;
    if (needsRecoveryOptions || phraseEnabled || state.phrase) {
      const account = await this.db.getRepository(User).findOne({
        where: { id },
        select: {
          isRegistered: true,
          emailVerified: true,
          email: true,
          role: true,
        },
      });
      registered = !!account?.isRegistered && account.role !== Role.ADMIN;
      verified = Boolean(
        account?.isRegistered &&
          account.role !== Role.ADMIN &&
          account.emailVerified &&
          account.email,
      );
    }
    const backup = state.phrase;
    const phrase =
      registered && backup && (!backup.usedBy || backup.usedBy === hash)
        ? {
            version: backup.version,
            salt: backup.salt,
            box: backup.box,
            owner: id,
          }
        : undefined;
    if (!primary) {
      const member = await this.db.getRepository(UserSession).exist({
        where: {
          userId: id,
          deviceId,
          journalProofHash: hash,
          pairingKind: 'android',
        },
      });
      if (!member)
        return {
          role: 'unlinked',
          ...(phrase && { phrase }),
          recoveryReady: !!state.recovery_hash && !state.recovery_used_by,
          canStartNew:
            verified &&
            state.generation !== undefined &&
            (await this.hasGenerationStorage(this.db.manager)),
        };
      return { role: 'member', canRecoverPrimary: verified };
    }
    const peers = (await this.members(this.db.manager, id)).filter(
      (d) => d.deviceId !== deviceId,
    );
    return {
      role: 'primary',
      ...(registered && phraseEnabled && { canSavePhrase: true }),
      ...(phrase &&
        (!backup?.usedBy || body.resumeInstallation === false) && { phrase }),
      ...(body.resumeInstallation === false
        ? {
            missingLocalKey: true,
            canStartNew:
              verified &&
              state.generation !== undefined &&
              (await this.hasGenerationStorage(this.db.manager)),
          }
        : {}),
      recoveryReady: !!state.recovery_hash && !state.recovery_used_by,
      devices: peers.map((d) => ({
        id: d.id,
        kind: d.pairingKind,
        label: d.label,
        connectedAt: d.connectedAt,
      })),
    };
  }

  // A login can rotate the session ID even though the Android installation
  // still has its original secret and journal key. Recheck under the same
  // lock used by transfers, disconnects and recovery before rebinding it.
  private async resumePrimary(id: number, deviceId: string, hash: string) {
    const previous = await this.db.transaction(async (m) => {
      await m.getRepository(User).findOneOrFail({
        where: { id },
        select: { id: true },
        lock: { mode: 'pessimistic_write' },
      });
      const state = await control(m, id);
      if (!state || state.primary_proof !== hash) return false;
      const sessions = m.getRepository(UserSession);
      const current = await sessions.findOneBy({ userId: id, deviceId });
      if (
        !current ||
        current.pairingKind === 'web' ||
        deviceId.startsWith('web-')
      )
        throw new UnauthorizedException();
      if (state.primary_device === deviceId) return true;
      const old = await sessions.findOneBy({
        userId: id,
        deviceId: state.primary_device,
      });
      if (old?.devicePubKey && old.devicePubKey !== current.devicePubKey)
        throw new ForbiddenException();
      // A status request sent by the pre-recovery login can arrive after
      // recovery commits. Only a newer session may take over this installation.
      if (old && current.id < old.id) return false;
      if (old) await sessions.delete({ userId: id, id: old.id });
      await sessions.update(
        { userId: id, id: current.id },
        {
          pairingKind: 'android',
          journalProofHash: hash,
          journalLabel: old?.journalLabel ?? 'Android',
        },
      );
      await m.query(
        'UPDATE journal_device_control SET primary_device=$2 WHERE user_id=$1',
        [id, deviceId],
      );
      return state.primary_device;
    });
    if (typeof previous === 'string') {
      this.sessions.deviceDisconnected.next({ userId: id, deviceId: previous });
      this.sessions.journalDevicesChanged.next(id);
    }
    return previous !== false;
  }

  private async hasGenerationStorage(m: EntityManager) {
    const [schema] = await m.query<{ ready: boolean }[]>(
      "SELECT EXISTS (SELECT 1 FROM pg_constraint k JOIN pg_class t ON t.oid=k.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='nemory_sync' AND t.relname='journals' AND k.conname='journal_account_fk') AS ready",
    );
    return schema?.ready === true;
  }

  @Post('leave')
  @HttpCode(200)
  async leave(@Req() req: Actor, @Body() body: Action) {
    const { id, deviceId } = req.user;
    await this.sessions.requireMobileSession(id, deviceId);
    const proof = proofHash(body.proof);
    await this.db.transaction(async (m) => {
      await m.getRepository(User).findOneOrFail({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      const state = await control(m, id);
      if (!state || state.primary_device === deviceId)
        throw new ForbiddenException();
      // Keep the signed-in profile. Revoke only this installation's journal access.
      const result = await m.getRepository(UserSession).update(
        {
          userId: id,
          deviceId,
          pairingKind: 'android',
          journalProofHash: proof,
        },
        { pairingKind: null, journalProofHash: null, journalLabel: null },
      );
      if (result.affected !== 1) throw new ForbiddenException();
    });
    return { disconnected: true };
  }

  @Post('start-new')
  @HttpCode(200)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  async startNew(
    @Req() req: Actor,
    @Body() body: { proof: string; code?: string; label?: string },
  ) {
    const { id, deviceId } = req.user;
    const proof = proofHash(body.proof);
    await this.sessions.requireMobileSession(id, deviceId);
    const requireResetEligible = async (m: EntityManager) => {
      const session = await m
        .getRepository(UserSession)
        .findOneBy({ userId: id, deviceId });
      const state = await control(m, id);
      if (
        !session ||
        !state ||
        state.generation === undefined ||
        (state.primary_device === deviceId
          ? state.primary_proof !== proof
          : session.pairingKind || state.primary_proof === proof)
      )
        throw new ForbiddenException();
      if (!(await this.hasGenerationStorage(m)))
        throw new BadRequestException('Journal storage upgrade required');
      return state;
    };
    const challenge = (state: { primary_proof: string; generation?: number }) =>
      `${state.primary_proof}:${state.generation}:${proof}`;
    if (body.code === undefined) {
      const state = await requireResetEligible(this.db.manager);
      const user = await this.db.getRepository(User).findOneByOrFail({ id });
      await this.users.confirmJournalRecovery(
        user,
        deviceId,
        challenge(state),
        undefined,
        true,
      );
      return { sent: true };
    }
    const code = body.code;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code))
      throw new BadRequestException();
    const removed = await this.db.transaction(async (m) => {
      const user = await m
        .getRepository(User)
        .findOneOrFail({ where: { id }, lock: { mode: 'pessimistic_write' } });
      const state = await requireResetEligible(m);
      await this.users.confirmJournalRecovery(
        user,
        deviceId,
        challenge(state),
        code,
        true,
      );
      const peers = await m
        .getRepository(UserSession)
        .createQueryBuilder()
        .delete()
        .where(
          '"userId"=:id AND "deviceId"<>:deviceId AND ("pairingKind" IS NOT NULL OR "deviceId"=:previous)',
          { id, deviceId, previous: state.primary_device },
        )
        .returning('"deviceId"')
        .execute();
      await m.getRepository(UserSession).update(
        { userId: id, deviceId },
        {
          pairingKind: 'android',
          journalProofHash: proof,
          journalLabel: deviceLabel(body.label),
        },
      );
      await m.query(
        'UPDATE journal_device_control SET generation=generation+1,primary_device=$2,primary_proof=$3,phrase=NULL,recovery_hash=NULL,recovery_box=NULL,recovery_used_by=NULL WHERE user_id=$1',
        [id, deviceId, proof],
      );
      return peers.raw as { deviceId: string }[];
    });
    for (const peer of removed)
      this.sessions.deviceDisconnected.next({
        userId: id,
        deviceId: peer.deviceId,
      });
    this.sessions.journalDevicesChanged.next(id);
    return { saved: true };
  }

  @Post('recover-member')
  @HttpCode(200)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  async recoverMember(
    @Req() req: Actor,
    @Body() body: { proof: string; code?: string },
  ) {
    const { id, deviceId } = req.user;
    const hash = proofHash(body.proof);
    await this.sessions.requireMobileSession(id, deviceId);
    const memberWhere = {
      userId: id,
      deviceId,
      journalProofHash: hash,
      pairingKind: 'android' as const,
    };
    const state = await control(this.db.manager, id);
    if (
      !state ||
      state.primary_device === deviceId ||
      !(await this.db.getRepository(UserSession).exist({ where: memberWhere }))
    )
      throw new ForbiddenException();
    if (body.code === undefined) {
      const user = await this.db.getRepository(User).findOneByOrFail({ id });
      await this.users.confirmJournalRecovery(
        user,
        deviceId,
        state.primary_proof,
      );
      return { sent: true };
    }
    const code = body.code;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code))
      throw new BadRequestException();
    await this.db.transaction(async (m) => {
      const user = await m
        .getRepository(User)
        .findOneOrFail({ where: { id }, lock: { mode: 'pessimistic_write' } });
      const current = await control(m, id);
      const sessions = m.getRepository(UserSession);
      if (
        !current ||
        current.primary_proof !== state.primary_proof ||
        current.primary_device !== state.primary_device ||
        !(await sessions.exist({ where: memberWhere }))
      )
        throw new ForbiddenException();
      await this.users.confirmJournalRecovery(
        user,
        deviceId,
        current.primary_proof,
        code,
      );
      await sessions.delete({ userId: id, deviceId: current.primary_device });
      await m.query(
        'UPDATE journal_device_control SET primary_device=$2,primary_proof=$3,phrase=NULL,recovery_hash=NULL,recovery_box=NULL,recovery_used_by=NULL WHERE user_id=$1',
        [id, deviceId, hash],
      );
    });
    this.sessions.deviceDisconnected.next({
      userId: id,
      deviceId: state.primary_device,
    });
    this.sessions.journalDevicesChanged.next(id);
    return { saved: true };
  }

  @Post('change')
  @HttpCode(200)
  async change(@Req() req: Actor, @Body() body: Action) {
    const { id, deviceId } = req.user;
    const result = await this.db.transaction(async (m) => {
      let disconnected: string | undefined;
      const user = await m.getRepository(User).findOneOrFail({
        where: { id },
        lock: { mode: 'pessimistic_write' },
        select: { id: true, isRegistered: true, role: true },
      });
      const state = await control(m, id);
      if (
        !state ||
        state.primary_device !== deviceId ||
        state.primary_proof !== proofHash(body.proof) ||
        !(await m
          .getRepository(UserSession)
          .exist({ where: { userId: id, deviceId } }))
      )
        throw new ForbiddenException();
      if (body.action === 'remove-phrase') {
        if (body.owner !== id) throw new ForbiddenException();
        await m.query(
          'UPDATE journal_device_control SET phrase=NULL WHERE user_id=$1',
          [id],
        );
      } else if (body.action === 'backup' || body.action === 'backup-phrase') {
        if (body.owner !== id) throw new ForbiddenException();
        // 24-byte nonce and a secretbox-encrypted 32-byte journal key.
        if (
          typeof body.box !== 'string' ||
          !/^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{64}$/.test(body.box)
        )
          throw new BadRequestException();
        if (body.action === 'backup-phrase') {
          if (
            state.phrase === undefined ||
            !user.isRegistered ||
            user.role === Role.ADMIN
          )
            throw new ForbiddenException();
          if (
            typeof body.salt !== 'string' ||
            !/^[A-Za-z0-9_-]{43}$/.test(body.salt)
          )
            throw new BadRequestException();
          await m.query(
            'UPDATE journal_device_control SET phrase=$2, recovery_hash=CASE WHEN recovery_used_by IS NULL THEN recovery_hash END, recovery_box=CASE WHEN recovery_used_by IS NULL THEN recovery_box END, recovery_used_by=NULL WHERE user_id=$1',
            [
              id,
              JSON.stringify({
                version: 1,
                salt: body.salt,
                box: body.box,
                hash: proofHash(body.verifier),
              }),
            ],
          );
        } else
          await m.query(
            "UPDATE journal_device_control SET recovery_hash=$2,recovery_box=$3,recovery_used_by=NULL,phrase=CASE WHEN phrase->>'usedBy' IS NULL THEN phrase END WHERE user_id=$1",
            [id, proofHash(body.verifier), body.box],
          );
      } else {
        const target = (await this.members(m, id)).find(
          (d) => d.id === body.target && d.deviceId !== deviceId,
        );
        if (!target) throw new BadRequestException();
        if (body.action === 'disconnect') {
          disconnected = target.deviceId;
          await m
            .getRepository(UserSession)
            .delete({ id: target.id, userId: id });
        } else if (
          body.action === 'transfer' &&
          target.pairingKind === 'android' &&
          target.journalProofHash
        ) {
          await m.query(
            'UPDATE journal_device_control SET primary_device=$2,primary_proof=$3,phrase=NULL,recovery_hash=NULL,recovery_box=NULL,recovery_used_by=NULL WHERE user_id=$1',
            [id, target.deviceId, target.journalProofHash],
          );
        } else throw new BadRequestException();
      }
      return disconnected;
    });
    if (result)
      this.sessions.deviceDisconnected.next({ userId: id, deviceId: result });
    this.sessions.journalDevicesChanged.next(id);
    return { saved: true };
  }

  @Post('recover')
  @HttpCode(200)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  async recover(
    @Req() req: Actor,
    @Res({ passthrough: true }) res: Response,
    @Body()
    body: {
      proof: string;
      verifier: string;
      signingKey: string;
      phrase?: boolean;
      label?: string;
    },
  ) {
    res.set('Cache-Control', 'no-store');
    if (
      !body ||
      typeof body.signingKey !== 'string' ||
      !/^[A-Za-z0-9+/]{43}=$/.test(body.signingKey)
    )
      throw new BadRequestException();
    const verifier = proofHash(body.verifier);
    const proof = proofHash(body.proof);
    await this.sessions.requireMobileSession(req.user.id, req.user.deviceId);
    const viaPhrase = body.phrase === true;
    const rows: { user_id: number }[] = viaPhrase
      ? [{ user_id: req.user.id }]
      : await this.db.query(
          'SELECT user_id FROM journal_device_control WHERE recovery_hash=$1',
          [verifier],
        );
    if (!rows.length) throw new ForbiddenException();
    const owner = rows[0].user_id;
    const result = await this.db.transaction(async (m) => {
      const user = await m
        .getRepository(User)
        .findOne({ where: { id: owner }, lock: { mode: 'pessimistic_write' } });
      const state = await control(m, owner);
      const backup = state?.phrase;
      const box = viaPhrase ? backup?.box : state?.recovery_box;
      const usedBy = viaPhrase ? backup?.usedBy : state?.recovery_used_by;
      if (
        !user ||
        user.role === Role.ADMIN ||
        !state ||
        !box ||
        (viaPhrase
          ? !user.isRegistered || backup?.hash !== verifier
          : state.recovery_hash !== verifier) ||
        (usedBy && usedBy !== proof)
      )
        throw new ForbiddenException();
      if (
        (user.isRegistered ||
          user.password ||
          user.oauthProvider ||
          user.oauthProviderId) &&
        req.user.id !== owner
      )
        throw new ForbiddenException('Sign in to the diary account first');
      const registry = m.getRepository(UserSession);
      const previous = await registry.findOneBy({
        userId: owner,
        deviceId: state.primary_device,
      });
      if (usedBy && (!previous || previous.devicePubKey !== body.signingKey))
        throw new UnauthorizedException();
      const current = await registry.findOneBy({
        userId: owner,
        pairingKind: 'android',
        journalProofHash: proof,
      });
      if (current && current.devicePubKey !== body.signingKey)
        throw new UnauthorizedException();
      const deviceId = usedBy
        ? state.primary_device
        : (current?.deviceId ?? randomUUID());
      const tokens = await this.sessions.issueTokens(
        user,
        deviceId,
        body.signingKey,
        'Nemory mobile',
        null,
        m,
      );
      if (previous && previous.deviceId !== deviceId)
        await registry.delete({ id: previous.id, userId: owner });
      await registry.update(
        { userId: owner, deviceId },
        {
          pairingKind: 'android',
          journalProofHash: proof,
          journalLabel: deviceLabel(body.label),
        },
      );
      await m.query(
        viaPhrase
          ? "UPDATE journal_device_control SET primary_device=$2,primary_proof=$3,phrase=jsonb_set(phrase,'{usedBy}',to_jsonb($3::char(64))),recovery_hash=NULL,recovery_box=NULL,recovery_used_by=NULL WHERE user_id=$1"
          : 'UPDATE journal_device_control SET primary_device=$2,primary_proof=$3,phrase=NULL,recovery_used_by=$3 WHERE user_id=$1',
        [owner, deviceId, proof],
      );
      return {
        disconnected:
          previous && previous.deviceId !== deviceId ? previous.deviceId : null,
        ...tokens,
        box,
        user: pairedMobileProfile(user),
      };
    });
    const { disconnected, ...session } = result;
    if (disconnected)
      this.sessions.deviceDisconnected.next({
        userId: owner,
        deviceId: disconnected,
      });
    this.sessions.journalDevicesChanged.next(owner);
    return { ...session, settings: await this.users.getUserSettings(owner) };
  }
}
