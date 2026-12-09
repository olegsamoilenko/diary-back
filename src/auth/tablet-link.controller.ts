import { pairedMobileProfile } from './paired-mobile-profile';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  GoneException,
  Headers,
  HttpCode,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { createHash, randomUUID } from 'node:crypto';
import { UsersService } from '../users/users.service';
import { Role } from '../users/types/role';
import { deviceLabel, proofHash } from './journal-device-access';
import { SessionsService } from './sessions.service';
import {
  assertCurrentUserAccess,
  userAccessClaims,
  UserAccessClaims,
} from './user-access-claims';

type Approval = {
  subject: UserAccessClaims;
  approvedBy: string;
  approverHash: string;
  approverLabel: string;
  recipient: string;
  expires: number;
  deviceId: string;
  result?: ReturnType<TabletLinkController['issue']>;
};
const lifetime = 10 * 60_000;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;

@Controller('auth/tablet-link')
export class TabletLinkController {
  private readonly approvals = new Map<string, Approval>();
  constructor(
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    private readonly jwt: JwtService,
  ) {}

  private clean() {
    for (const [id, request] of this.approvals) {
      if (request.expires <= Date.now()) this.approvals.delete(id);
    }
  }

  @Post('approve')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(200)
  async approve(
    @Headers('authorization') bearer: string,
    @Body()
    body: {
      id?: string;
      recipient?: string;
      expires?: number;
      owner?: number;
      proof?: string;
      label?: string;
    },
  ) {
    this.clean();
    const { id, recipient, expires } = body ?? {};
    if (
      typeof id !== 'string' ||
      !/^(?:r[1-9]\d{0,14}-)?[a-f0-9]{64}$/.test(id) ||
      typeof recipient !== 'string' ||
      !keyPattern.test(recipient) ||
      typeof expires !== 'number' ||
      !Number.isSafeInteger(expires)
    )
      throw new BadRequestException();
    if (expires <= Date.now() || expires > Date.now() + lifetime + 30_000)
      throw new GoneException();
    const claims = this.jwt.decode<UserAccessClaims>(
      bearer.replace(/^Bearer\s+/i, ''),
    );
    const user = await this.users.findById(claims.id);
    assertCurrentUserAccess(claims, user, process.env.JWT_SECRET ?? '');
    if (body.owner !== user.id) throw new ForbiddenException();
    if (id.startsWith('r') && !id.startsWith(`r${user.id}-`))
      throw new ForbiddenException('PAIRING_ACCOUNT_MISMATCH');
    if (user.role === Role.ADMIN) throw new ForbiddenException();
    const approverHash = proofHash(body.proof);
    const approvedBy = await this.sessions.journalSession(
      user.id,
      claims.deviceId,
      body.proof,
      true,
    );
    const previous = this.approvals.get(id);
    if (
      previous &&
      (previous.subject.id !== user.id ||
        previous.recipient !== recipient ||
        previous.expires !== expires)
    )
      throw new ConflictException();
    if (!previous) {
      if (this.approvals.size >= 4096) throw new ServiceUnavailableException();
      this.approvals.set(id, {
        approvedBy,
        approverHash,
        approverLabel: deviceLabel(body.label),
        subject: userAccessClaims(user, process.env.JWT_SECRET ?? ''),
        recipient,
        expires,
        deviceId: randomUUID(),
      });
    }
    return { approved: true };
  }

  // The QR contains a commitment. Only the device that generated it holds the preimage.
  @Post('claim')
  @Throttle({ default: { limit: 90, ttl: 60_000 } })
  @HttpCode(200)
  async claim(
    @Body()
    body: {
      secret?: string;
      account?: number;
      recipient?: string;
      signingKey?: string;
      deviceProof?: string;
      label?: string;
      expires?: number;
    },
  ) {
    this.clean();
    const { secret, recipient, signingKey, expires } = body ?? {};
    if (
      typeof secret !== 'string' ||
      !keyPattern.test(secret) ||
      typeof recipient !== 'string' ||
      !keyPattern.test(recipient) ||
      typeof signingKey !== 'string' ||
      !/^[A-Za-z0-9+/]{43}=$/.test(signingKey) ||
      !Number.isSafeInteger(expires)
    )
      throw new BadRequestException();
    if (Number(expires) <= Date.now()) throw new GoneException();
    const account = body.account;
    if (
      account !== undefined &&
      (!Number.isSafeInteger(account) || account < 1)
    )
      throw new BadRequestException();
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'nemory-native-v1',
          secret,
          recipient,
          signingKey,
          expires,
          ...(account === undefined ? [] : [account]),
        ]),
      )
      .digest('hex');
    const id = account === undefined ? digest : `r${account}-${digest}`;
    const approval = this.approvals.get(id);
    if (!approval) return { status: 'waiting' };
    if (approval.recipient !== recipient || approval.expires !== expires)
      throw new NotFoundException();
    // A response lost in transit must not rotate away the token already received by the tablet.
    const memberHash = proofHash(body.deviceProof);
    approval.result ??= this.issue(
      approval,
      signingKey,
      memberHash,
      deviceLabel(body.label),
    ).catch((error: unknown) => {
      delete approval.result;
      throw error;
    });
    return approval.result;
  }

  async issue(
    approval: Approval,
    signingKey: string,
    memberHash: string,
    label: string,
  ) {
    const user = await this.users.findById(approval.subject.id);
    assertCurrentUserAccess(
      approval.subject,
      user,
      process.env.JWT_SECRET ?? '',
    );
    if (user.role === Role.ADMIN) throw new ForbiddenException();
    const settings = await this.users.getUserSettings(user.id);
    const tokens = await this.sessions.issueTokens(
      user,
      approval.deviceId,
      signingKey,
      'Nemory mobile',
      undefined,
      undefined,
      {
        kind: 'android',
        approvedBy: approval.approvedBy,
        approverHash: approval.approverHash,
        memberHash,
        label,
        approverLabel: approval.approverLabel,
      },
    );
    return {
      status: 'connected',
      ...tokens,
      settings,
      user: pairedMobileProfile(user),
    };
  }
}
