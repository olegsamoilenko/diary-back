import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { DataSource, EntityManager } from 'typeorm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import { isEmail } from 'class-validator';
import { WebInvite } from './web-invite.entity';
import { User } from '../users/entities/user.entity';
import { UserSettings } from '../users/entities/user-settings.entity';
import { Lang, Theme, DEFAULT_AI_MODEL } from '../users/types';
import { Platform } from '../common/types/platform';
import { CreditWallet } from '../credits/entities/credit-wallet.entity';
import { CreditLedgerEntry } from '../credits/entities/credit-ledger-entry.entity';
import { CreditLedgerEntryType } from '../credits/types';
import { UserPlanState } from '../subscriptions/entities/user-plan-state.entity';
import {
  SubscriptionAccessStatus,
  SubscriptionBasePlanId,
  SubscriptionBillingStatus,
  SubscriptionRuntime,
  SubscriptionSource,
} from '../subscriptions/types';
import { MINIMUM_AI_REQUEST_CREDITS } from '../subscriptions/effective-ai-access';
import { UserSession } from './entities/user-session.entity';

const day = 86400000;
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const tiers = [
  SubscriptionBasePlanId.LITE_M1,
  SubscriptionBasePlanId.BASE_M1,
  SubscriptionBasePlanId.PRO_M1,
];
function integer(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new BadRequestException();
  return value;
}
export function inviteTerms(body: {
  label: string;
  days: number;
  credits: number;
  tier: SubscriptionBasePlanId;
  validDays: number;
}) {
  if (
    typeof body?.label !== 'string' ||
    !body.label.trim() ||
    body.label.length > 100 ||
    !tiers.includes(body.tier)
  )
    throw new BadRequestException();
  return {
    label: body.label.trim(),
    days: integer(body.days, 1, 365),
    credits: integer(body.credits, MINIMUM_AI_REQUEST_CREDITS, 1000000),
    tier: body.tier,
    activateBy: new Date(Date.now() + integer(body.validDays, 1, 365) * day),
  };
}
async function credit(
  manager: EntityManager,
  userId: number,
  amount: number,
  reference: string,
) {
  let wallet = await manager.findOne(CreditWallet, {
    where: { userId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!wallet)
    wallet = manager.create(CreditWallet, {
      userId,
      totalPurchased: 0,
      balance: 0,
    });
  wallet.balance += amount;
  wallet.totalPurchased += amount;
  await manager.save(wallet);
  await manager.insert(CreditLedgerEntry, {
    userId,
    walletId: wallet.id,
    type: CreditLedgerEntryType.ADJUSTMENT,
    amount,
    balanceAfter: wallet.balance,
    idempotencyKey: 'invite:' + reference,
    metadata: { source: 'web-invite' },
  });
}
@Controller('users/web-invites')
@UseGuards(AuthGuard('admin-jwt'))
export class WebInvitesController {
  constructor(private readonly db: DataSource) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.db
      .createQueryBuilder(WebInvite, 'i')
      .leftJoin(CreditWallet, 'wallet', 'wallet.userId=i.userId')
      .select([
        'i.id AS id',
        'i.label AS label',
        'i.days AS days',
        'i.tier AS tier',
        'i.credits AS credits',
        'i.activateBy AS "activateBy"',
        'i.activatedAt AS "activatedAt"',
        'i.expiresAt AS "expiresAt"',
        'i.revokedAt AS "revokedAt"',
        'i.userId AS "userId"',
        'wallet.balance AS balance',
      ])
      .orderBy('i.id', 'DESC')
      .getRawMany();
  }
  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async issue(
    @Body() body: Parameters<typeof inviteTerms>[0],
    @Req() req: { user: { id: number } },
  ) {
    const code = randomBytes(18).toString('hex').toUpperCase();
    await this.db
      .getRepository(WebInvite)
      .insert({
        ...inviteTerms(body),
        createdBy: req.user.id,
        digest: digest(code),
      });
    return { code: code.match(/.{6}/g)!.join('-') };
  }
  @Post('manage')
  @HttpCode(200)
  async manage(
    @Body()
    body: {
      id: number;
      action: string;
      amount: number;
      requestId: string;
    },
  ) {
    return this.db.transaction(async (m) => {
      const i = await m.findOne(WebInvite, {
        where: { id: integer(body?.id, 1, 2147483647) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!i || i.revokedAt) throw new ConflictException();
      if (body.action === 'revoke') {
        i.revokedAt = new Date();
        if (i.userId)
          await m.delete(UserSession, { userId: i.userId, pairingKind: 'web' });
      } else if (i.userId && i.expiresAt && body.action === 'extend') {
        const days = integer(body.amount, 1, 365);
        i.expiresAt = new Date(
          Math.max(Date.now(), i.expiresAt.getTime()) + day * days,
        );
        i.days += days;
        await m.update(
          UserPlanState,
          { userId: i.userId, source: SubscriptionSource.MANUAL },
          {
            expiryTime: i.expiresAt,
            billingStatus: SubscriptionBillingStatus.ACTIVE,
            accessStatus: SubscriptionAccessStatus.ACTIVE,
          },
        );
      } else if (
        i.userId &&
        body.action === 'credit' &&
        typeof body.requestId === 'string' &&
        /^[a-f0-9-]{36}$/.test(body.requestId)
      ) {
        const amount = integer(
          body.amount,
          MINIMUM_AI_REQUEST_CREDITS,
          1000000,
        );
        await credit(m, i.userId, amount, i.id + ':' + body.requestId);
        i.credits += amount;
      } else throw new BadRequestException();
      await m.save(i);
      return { ok: true };
    });
  }
}

export type InviteLogin = {
  email: string;
  auth: string;
  code?: string;
  name?: string;
  envelope?: string;
  lang?: Lang;
  timezone?: string;
};
export async function openInvite(m: EntityManager, body: InviteLogin) {
  const email =
    typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (
    !isEmail(email) ||
    typeof body.auth !== 'string' ||
    !/^[\w-]{43}$/.test(body.auth)
  )
    throw new UnauthorizedException();
  const login = digest(email);
  const activating = body.code !== undefined;
  const code =
    typeof body.code === 'string'
      ? body.code.replace(/[- ]/g, '').toUpperCase()
      : '';
  if (activating && !/^[0-9A-F]{36}$/.test(code))
    throw new UnauthorizedException();
  const invite = await m
    .createQueryBuilder(WebInvite, 'i')
    .addSelect(['i.verifier', 'i.envelope'])
    .where(activating ? 'i.digest=:value' : 'i.login=:value', {
      value: activating ? digest(code) : login,
    })
    .setLock('pessimistic_write')
    .getOne();
  if (!invite || invite.revokedAt) throw new UnauthorizedException();
  if (activating) {
    if (
      invite.userId ||
      +invite.activateBy <= Date.now() ||
      typeof body.envelope !== 'string' ||
      !/^[\w-]{102}$/.test(body.envelope) ||
      typeof body.name !== 'string' ||
      !body.name.trim() ||
      body.name.length > 80
    )
      throw new UnauthorizedException();
    if (await m.exists(WebInvite, { where: { login } }))
      throw new ConflictException();
    const lang = Object.values(Lang).includes(body.lang!)
      ? body.lang!
      : Lang.EN;
    const timezone = body.timezone || 'UTC';
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      throw new BadRequestException();
    }
    const user = await m.save(
      m.create(User, {
        uuid: randomUUID(),
        hash: randomBytes(32).toString('hex'),
        name: body.name.trim(),
        subscriptionRuntime: SubscriptionRuntime.V2,
        acquisitionSource: 'web-invite',
      }),
    );
    await m.save(
      m.create(UserSettings, {
        user,
        lang,
        theme: Theme.LIGHT,
        platform: Platform.WEB,
        appVersion: 'web',
        appBuild: 0,
        locale: lang,
        model: 'Nemory Web',
        osVersion: 'web',
        osBuildId: 'web',
        timezone,
        aiModel: DEFAULT_AI_MODEL,
        aiAnalysisEnabledByDefault: true,
      }),
    );
    invite.activatedAt = new Date();
    invite.expiresAt = new Date(+invite.activatedAt + invite.days * day);
    invite.userId = user.id;
    invite.login = login;
    invite.verifier = await bcrypt.hash(body.auth, 12);
    invite.envelope = body.envelope;
    await m.save(invite);
    await m.insert(UserPlanState, {
      userId: user.id,
      source: SubscriptionSource.MANUAL,
      basePlanId: invite.tier,
      name: invite.tier,
      billingStatus: SubscriptionBillingStatus.ACTIVE,
      accessStatus: SubscriptionAccessStatus.ACTIVE,
      startTime: invite.activatedAt,
      expiryTime: invite.expiresAt,
      creditsLimit: 0,
      metadata: { webInvite: invite.id },
    });
    await credit(m, user.id, invite.credits, String(invite.id));
  } else if (
    !invite.verifier ||
    !(await bcrypt.compare(body.auth, invite.verifier))
  )
    throw new UnauthorizedException();
  if (!invite.userId || !invite.expiresAt) throw new ForbiddenException();
  const user = await m.findOneByOrFail(User, { id: invite.userId });
  const deviceId = 'web-' + randomUUID();
  await m.insert(UserSession, {
    userId: user.id,
    deviceId,
    pairingKind: 'web',
    deviceType: 'web',
    lastOpenedAt: new Date(),
    refreshTokenHash: randomBytes(32).toString('hex'),
    journalLabel: 'Nemory Web',
  });
  return { user, deviceId, invite };
}
