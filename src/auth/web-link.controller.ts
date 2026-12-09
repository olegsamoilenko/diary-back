import {
  BadRequestException,
  Body,
  CanActivate,
  ConflictException,
  Controller,
  ExecutionContext,
  ForbiddenException,
  GoneException,
  Headers,
  HttpCode,
  Injectable,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { AuthGuard } from '@nestjs/passport';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { Repository } from 'typeorm';
import { UsersService } from '../users/users.service';
import { accountProfile } from '../users/account-profile';
import { TimeFormat } from '../users/types';
import { AiPreferencesService } from '../ai/ai-preferences.service';
import { parseToneStyle, webToneStyle } from '../ai/web-tone-style';
import type { CheckinSettings } from '../users/types/checkin-settings';
import type { MetricTracking } from '../users/types/metric-tracking';
import { validateThemeSelection } from '../users/types/theme-selection';
import { SessionsService } from './sessions.service';
import { UserSession } from './entities/user-session.entity';
import {
  control,
  deviceLabel,
  journalStorageScope,
  proofHash,
  requireJournalRole,
} from './journal-device-access';
import {
  UserAccessClaims,
  assertCurrentUserAccess,
  userAccessClaims,
} from './user-access-claims';

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const grantAudience = 'nemory-web-approval';
const sessionAudience = 'nemory-web-session';
type Approval = {
  subject: UserAccessClaims;
  requestId: string;
  approvedBy: string;
  approverHash: string;
  approverLabel: string;
};
type WebSession = {
  subject: UserAccessClaims;
  deviceId: string;
  pairedAsGuest?: boolean;
};

export async function resolveWebSession(
  token: unknown,
  jwt: JwtService,
  users: UsersService,
  devices: Repository<UserSession>,
) {
  if (typeof token !== 'string' || token.length > 4096)
    throw new UnauthorizedException();
  let session: WebSession;
  try {
    session = await jwt.verifyAsync<WebSession>(token, {
      audience: sessionAudience,
      algorithms: ['HS256'],
    });
  } catch {
    throw new UnauthorizedException();
  }
  const user = await users.findById(session.subject.id);
  if (!user) throw new UnauthorizedException();
  // Guest registration sets the first password. A later password change or
  // reset deletes this browser's session row, checked below.
  const identity =
    session.pairedAsGuest && user.email ? { ...user, password: null } : user;
  assertCurrentUserAccess(
    session.subject,
    identity,
    process.env.JWT_SECRET ?? '',
  );
  const where = { userId: user.id, deviceId: session.deviceId };
  const state = await control(devices.manager, user.id);
  if (!(await devices.exist({ where: { ...where, pairingKind: 'web' } }))) {
    // A pre-registry browser may finish its existing session until the diary gains a primary.
    if (!(await devices.exist({ where })) || state)
      throw new UnauthorizedException();
  }
  return {
    where,
    state,
    profile: { id: user.id, name: user.name },
    account: accountProfile(user),
  };
}

function serviceKey() {
  const key = process.env.WEB_LINK_SERVICE_SECRET;
  if (!key || key.length < 32) throw new ServiceUnavailableException();
  return key;
}

const trackerJwt = new JwtService();

// Core forwards every device through the same loopback address.
export function mobileSessionTracker(req: {
  headers?: Record<string, unknown>;
  ip?: string;
}) {
  const bearer = req.headers?.authorization;
  const secret = process.env.JWT_SECRET;
  if (
    secret &&
    typeof bearer === 'string' &&
    /^Bearer [\w.-]{1,4096}$/.test(bearer)
  ) {
    try {
      const claims = trackerJwt.verify<UserAccessClaims>(bearer.slice(7), {
        secret,
        algorithms: ['HS256'],
      });
      if (Number.isSafeInteger(claims.id) && claims.id > 0)
        return JSON.stringify([
          'mobile-session',
          claims.id,
          claims.deviceId ?? null,
        ]);
    } catch {
      // Invalid and expired credentials share the normal IP limit.
    }
  }
  return req.ip ?? 'unknown';
}
@Injectable()
export class WebLinkInternalGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const req = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | undefined> }>();
    const hash = (value: string) => createHash('sha256').update(value).digest();
    if (
      !timingSafeEqual(
        hash(serviceKey()),
        hash(req.headers['x-web-link-key'] ?? ''),
      )
    )
      throw new ForbiddenException();
    return true;
  }
}

@Controller()
export class WebLinkAuthController {
  constructor(
    private readonly jwt: JwtService,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    @InjectRepository(UserSession)
    private readonly devices: Repository<UserSession>,
    private readonly preferences: AiPreferencesService,
  ) {}

  private async verify<T extends object>(token: unknown, audience: string) {
    if (typeof token !== 'string' || token.length > 4096)
      throw new UnauthorizedException();
    try {
      return await this.jwt.verifyAsync<T>(token, {
        audience,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException();
    }
  }

  @Post('internal/web-link/mobile-session')
  @Throttle({ default: { getTracker: mobileSessionTracker } })
  @UseGuards(WebLinkInternalGuard, AuthGuard('jwt'))
  @HttpCode(200)
  async mobileSession(
    @Req() request: { user: { id: number; deviceId?: string } },
    @Body() body: { proof?: string; grant?: boolean; generations?: boolean },
  ) {
    const { id, deviceId } = request.user;
    const state = await requireJournalRole(
      this.devices.manager,
      id,
      deviceId,
      body?.proof,
      body?.grant === true,
    );
    return {
      id,
      ...journalStorageScope(id, state, body?.generations === true),
    };
  }

  @Post('auth/web-link/approve')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(200)
  async approve(
    @Headers('authorization') authorization: string,
    @Body() body: { id?: string; proof?: string; label?: string },
  ) {
    const id = body?.id;
    if (typeof id !== 'string' || !uuid.test(id))
      throw new BadRequestException();
    const key = serviceKey();
    // Passport verified this exact bearer. Preserve its credential generation during approval.
    const claims = this.jwt.decode<UserAccessClaims>(
      authorization.replace(/^Bearer\s+/i, ''),
    );
    const user = await this.users.findById(claims.id);
    const secret = process.env.JWT_SECRET ?? '';
    assertCurrentUserAccess(claims, user, secret);
    const approverHash = proofHash(body.proof);
    const approvedBy = await this.sessions.journalSession(
      user.id,
      claims.deviceId,
      body.proof,
      true,
    );
    const grant = await this.jwt.signAsync(
      {
        subject: userAccessClaims(user, secret),
        requestId: id,
        approvedBy,
        approverHash,
        approverLabel: deviceLabel(body.label),
      },
      { algorithm: 'HS256', audience: grantAudience, expiresIn: 120 },
    );
    let result: Response;
    try {
      result = await fetch('http://127.0.0.1:3003/internal/web-link/approve', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', 'x-web-link-key': key },
        body: JSON.stringify({ id, grant }),
      });
    } catch {
      throw new ServiceUnavailableException();
    }
    if (result.status === 410) throw new GoneException();
    if (result.status === 409) throw new ConflictException();
    if (!result.ok) throw new ServiceUnavailableException();
    return { approved: true };
  }

  @Post('internal/web-link/exchange')
  @UseGuards(WebLinkInternalGuard)
  @HttpCode(200)
  async exchange(@Body() body: { id?: string; grant?: string }) {
    const approval = await this.verify<Approval>(body?.grant, grantAudience);
    if (approval.requestId !== body.id) throw new UnauthorizedException();
    const user = await this.users.findById(approval.subject.id);
    assertCurrentUserAccess(
      approval.subject,
      user,
      process.env.JWT_SECRET ?? '',
    );
    // The mobile session stays on its device. The existing session registry owns revocation.
    const deviceId = 'web-' + randomUUID();
    await this.sessions.issueTokens(
      user,
      deviceId,
      null,
      'Nemory Web',
      undefined,
      undefined,
      {
        kind: 'web',
        approvedBy: approval.approvedBy,
        approverHash: approval.approverHash,
        approverLabel: approval.approverLabel,
      },
    );
    const token = await this.jwt.signAsync(
      {
        subject: approval.subject,
        deviceId,
        pairedAsGuest: !user.isRegistered && !user.password,
      },
      { algorithm: 'HS256', audience: sessionAudience, expiresIn: '30d' },
    );
    const state = await control(this.devices.manager, user.id);
    return {
      token,
      profile: {
        id: user.id,
        name: user.name,
        ...(state?.generation ? { journalGeneration: state.generation } : {}),
      },
    };
  }

  private async resolve(token: unknown) {
    return resolveWebSession(token, this.jwt, this.users, this.devices);
  }

  @Post('internal/web-link/settings')
  @UseGuards(WebLinkInternalGuard)
  @HttpCode(200)
  async settings(
    @Body() body: { token?: string; patch?: Record<string, unknown> },
  ) {
    const { profile, account } = await this.resolve(body?.token);
    const patch = body.patch;
    let toneStyle: ReturnType<typeof webToneStyle> | undefined;
    if (patch && Object.hasOwn(patch, 'toneAndStyle')) {
      if (Object.keys(patch).length !== 1) throw new BadRequestException();
      const change = parseToneStyle(patch.toneAndStyle);
      const saved =
        'preset' in change
          ? await this.preferences.changeByPreset(
              profile.id,
              change.preset,
              change.baseRowVersion,
            )
          : await this.preferences.patchForUser(
              profile.id,
              { style: change.style },
              change.baseRowVersion,
            );
      toneStyle = webToneStyle(saved);
    } else if (patch !== undefined) {
      if (
        !patch ||
        typeof patch !== 'object' ||
        Array.isArray(patch) ||
        !Object.keys(patch).length ||
        Object.keys(patch).some(
          (k) =>
            ![
              'themeSelection',
              'timeFormat',
              'feedDisplay',
              'metricTracking',
              'metricTrackingBase',
              'checkinSettings',
              'checkinSettingsBase',
            ].includes(k),
        )
      )
        throw new BadRequestException();
      if (
        'timeFormat' in patch &&
        !Object.values(TimeFormat).includes(patch.timeFormat as TimeFormat)
      )
        throw new BadRequestException();
      const changesMetrics =
        'metricTracking' in patch || 'metricTrackingBase' in patch;
      if (
        changesMetrics &&
        (!('metricTracking' in patch) ||
          !('metricTrackingBase' in patch) ||
          Object.keys(patch).length !== 2)
      )
        throw new BadRequestException();
      const changesCheckins =
        'checkinSettings' in patch || 'checkinSettingsBase' in patch;
      if (
        changesCheckins &&
        (!('checkinSettings' in patch) ||
          !('checkinSettingsBase' in patch) ||
          Object.keys(patch).length !== 2)
      )
        throw new BadRequestException();
      await this.users.updateUserSettings(profile.id, {
        ...(changesCheckins
          ? {
              checkinSettings: patch.checkinSettings as CheckinSettings,
              checkinSettingsBase:
                patch.checkinSettingsBase as CheckinSettings | null,
            }
          : {}),
        ...(changesMetrics
          ? {
              metricTracking: patch.metricTracking as MetricTracking,
              metricTrackingBase:
                patch.metricTrackingBase as MetricTracking | null,
            }
          : {}),
        ...('feedDisplay' in patch ? { feedDisplay: patch.feedDisplay } : {}),
        ...('timeFormat' in patch
          ? { timeFormat: patch.timeFormat as TimeFormat }
          : {}),
        ...('themeSelection' in patch
          ? { themeSelection: validateThemeSelection(patch.themeSelection) }
          : {}),
      });
    }
    const settings = await this.users.getUserSettings(profile.id);
    if (!settings) throw new GoneException();
    return {
      owner: profile.id,
      profile: account,
      themeSelection: settings.themeSelection,
      theme: settings.theme,
      timeFormat: settings.timeFormat,
      todayCards: settings.todayCards,
      calendarCards: settings.calendarCards,
      entriesCards: settings.entriesCards,
      plannerVisibility: settings.plannerVisibility,
      plannerAppearance: settings.plannerAppearance,
      plannerArchive: settings.plannerArchive,
      navigationTabs: settings.navigationTabs,
      toneAndStyle:
        toneStyle ??
        webToneStyle(await this.preferences.getForUser(profile.id)),
      metricTracking: settings.metricTracking ?? null,
      checkinSettings: settings.checkinSettings ?? null,
    };
  }

  @Post('internal/web-link/session')
  @UseGuards(WebLinkInternalGuard)
  @HttpCode(200)
  async session(
    @Body()
    body: {
      token?: string;
      generations?: boolean;
      profileOnly?: boolean;
    },
  ) {
    const { profile, state } = await this.resolve(body?.token);
    const scope = journalStorageScope(
      profile.id,
      state,
      body?.generations === true,
    );
    return body.profileOnly
      ? {
          ...profile,
          ...(state?.generation ? { journalGeneration: state.generation } : {}),
        }
      : { ...profile, ...scope };
  }

  @Post('internal/web-link/logout')
  @UseGuards(WebLinkInternalGuard)
  @HttpCode(200)
  async logout(@Body() body: { token?: string }) {
    const { where } = await this.resolve(body?.token);
    await this.devices.delete(where);
    this.sessions.journalDevicesChanged.next(where.userId);
    return { disconnected: true };
  }
}
