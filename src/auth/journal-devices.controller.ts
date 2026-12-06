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
    const primary =
      state.primary_device === deviceId && state.primary_proof === hash;
    if (!primary) {
      const member = await this.db.getRepository(UserSession).exist({
        where: {
          userId: id,
          deviceId,
          journalProofHash: hash,
          pairingKind: 'android',
        },
      });
      return { role: member ? 'member' : 'unlinked' };
    }
    const peers = (await this.members(this.db.manager, id)).filter(
      (d) => d.deviceId !== deviceId,
    );
    return {
      role: 'primary',
      recoveryReady: !!state.recovery_hash && !state.recovery_used_by,
      devices: peers.map((d) => ({
        id: d.id,
        kind: d.pairingKind,
        label: d.label,
        connectedAt: d.connectedAt,
      })),
    };
  }

  @Post('change')
  @HttpCode(200)
  async change(@Req() req: Actor, @Body() body: Action) {
    const { id, deviceId } = req.user;
    const result = await this.db.transaction(async (m) => {
      let disconnected: string | undefined;
      await m.getRepository(User).findOneOrFail({
        where: { id },
        lock: { mode: 'pessimistic_write' },
        select: { id: true },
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
      if (body.action === 'backup') {
        if (body.owner !== id) throw new ForbiddenException();
        // 24-byte nonce and a secretbox-encrypted 32-byte journal key.
        if (
          typeof body.box !== 'string' ||
          !/^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{64}$/.test(body.box)
        )
          throw new BadRequestException();
        await m.query(
          'UPDATE journal_device_control SET recovery_hash=$2,recovery_box=$3,recovery_used_by=NULL WHERE user_id=$1',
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
            'UPDATE journal_device_control SET primary_device=$2,primary_proof=$3,recovery_hash=NULL,recovery_box=NULL,recovery_used_by=NULL WHERE user_id=$1',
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
    const rows: { user_id: number }[] = await this.db.query(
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
      if (
        !user ||
        user.role === Role.ADMIN ||
        !state ||
        state.recovery_hash !== verifier ||
        !state.recovery_box ||
        (state.recovery_used_by && state.recovery_used_by !== proof)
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
      if (
        state.recovery_used_by &&
        (!previous || previous.devicePubKey !== body.signingKey)
      )
        throw new UnauthorizedException();
      const current = await registry.findOneBy({
        userId: owner,
        pairingKind: 'android',
        journalProofHash: proof,
      });
      if (current && current.devicePubKey !== body.signingKey)
        throw new UnauthorizedException();
      const deviceId = state.recovery_used_by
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
        'UPDATE journal_device_control SET primary_device=$2,primary_proof=$3,recovery_used_by=$3 WHERE user_id=$1',
        [owner, deviceId, proof],
      );
      return {
        disconnected:
          previous && previous.deviceId !== deviceId ? previous.deviceId : null,
        ...tokens,
        box: state.recovery_box,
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
