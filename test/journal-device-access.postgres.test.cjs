// Run against a disposable loopback PostgreSQL instance with NEMORY_DEVICE_TEST_PORT set.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const { DataSource, EntitySchema } = require('typeorm');
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const { User } = require('../src/users/entities/user.entity');
const { UserSession } = require('../src/auth/entities/user-session.entity');
const { SessionsService } = require('../src/auth/sessions.service');
const {
  JournalDevicesController,
} = require('../src/auth/journal-devices.controller');
const { proofHash } = require('../src/auth/journal-device-access');
const {
  RecordDevicePairings1796587200000,
} = require('../src/migrations/1796587200000-RecordDevicePairings');

const port = Number(process.env.NEMORY_DEVICE_TEST_PORT);
const {
  JournalRecoveryGeneration1796774400000,
} = require('../src/migrations/1796774400000-JournalRecoveryGeneration');
test(
  'journal primary, Android and browser membership, transfer, revocation and recovery',
  { skip: !port },
  async () => {
    const text = { type: String, nullable: true };
    const primary = { type: Number, primary: true, generated: true };
    const userSchema = new EntitySchema({
      name: 'User',
      target: User,
      tableName: 'users',
      columns: {
        id: primary,
        uuid: text,
        password: text,
        role: text,
        isRegistered: { type: Boolean },
        email: text,
        emailVerified: { type: Boolean },
      },
    });
    const sessionSchema = new EntitySchema({
      name: 'UserSession',
      target: UserSession,
      tableName: 'user_sessions',
      columns: {
        id: primary,
        userId: { type: Number },
        deviceId: text,
        pairingKind: text,
        journalLabel: text,
        journalProofHash: { ...text, select: false },
        refreshTokenHash: text,
        refreshTokenHistory: { type: 'jsonb' },
        devicePubKey: text,
        userAgent: text,
        ip: text,
        createdAt: { type: Date, createDate: true },
      },
    });
    const db = new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port,
      username: 'postgres',
      database: 'postgres',
      password: process.env.NEMORY_DEVICE_TEST_PASSWORD || '',
      entities: [userSchema, sessionSchema],
      extra: { max: 1 },
    });
    await db.initialize();
    try {
      // All names resolve exclusively to connection-local temporary tables.
      await db.query('DISCARD TEMP');
      await db.query(
        'CREATE TEMP TABLE users(id serial PRIMARY KEY, uuid text, password text,role text,"isRegistered" boolean,email text,"emailVerified" boolean default false)',
      );
      await db.query('SET search_path TO pg_temp');
      await db.query(`CREATE TEMP TABLE user_sessions(id serial PRIMARY KEY,"userId" int REFERENCES users(id),"deviceId" text,
      "refreshTokenHash" text,"refreshTokenHistory" jsonb,"devicePubKey" text,"userAgent" text,ip text,"createdAt" timestamp default now(),
      UNIQUE("userId","deviceId"))`);
      await new RecordDevicePairings1796587200000().up(db);
      await new JournalRecoveryGeneration1796774400000().up(db);
      await new (require('../src/migrations/1797292800000-JournalPhrase').JournalPhrase1797292800000)().up(
        db,
      );
      const [user, clean] = await db.query(
        `INSERT INTO users(uuid,role,"isRegistered") VALUES ('journal','user',false),('fresh','user',false) RETURNING *`,
      );
      const jwt = new JwtService({ secret: 'local-disposable-test' });
      const sessions = new SessionsService(
        jwt,
        db.getRepository(UserSession),
        {
          get: (k) =>
            k === 'JWT_SECRET' ? 'local-disposable-test' : undefined,
        },
        {},
        {},
      );
      let challenge;
      const api = new JournalDevicesController(db, sessions, {
        getUserSettings: async () => ({}),
        confirmJournalRecovery: require('../src/users/users.service')
          .UsersService.prototype.confirmJournalRecovery,
        emailsService: {
          send: async ([to]) => assert.equal(to, 'test@example.invalid'),
        },
        codeCore: {
          send: async (purpose, subject) => {
            challenge = JSON.stringify([purpose, subject]);
            return { status: 'SENT', code: '123456' };
          },
          verify: async (purpose, subject, code) => {
            if (
              challenge !== JSON.stringify([purpose, subject]) ||
              code !== '123456'
            )
              return { status: 'INVALID_CODE' };
            challenge = undefined;
            return { status: 'OK' };
          },
        },
      });
      const random = () => randomBytes(32).toString('base64url');
      const phone = random(),
        tablet = random(),
        replacement = random(),
        signingKey = randomBytes(32).toString('base64');
      const a = { user: { id: user.id, deviceId: 'phone' } },
        b = { user: { id: user.id, deviceId: 'tablet' } },
        c = { user: { id: clean.id, deviceId: 'clean' } };
      await sessions.issueTokens(user, 'phone', signingKey);
      await sessions.issueTokens(clean, 'clean', signingKey);
      assert.equal((await api.status(a, { proof: phone })).role, 'unpaired');
      const link = (id, kind, approvedBy, adminProof, memberProof) =>
        sessions.issueTokens(
          user,
          id,
          kind === 'android' ? signingKey : null,
          'test',
          null,
          undefined,
          {
            kind,
            approvedBy,
            approverHash: proofHash(adminProof),
            memberHash: memberProof && proofHash(memberProof),
          },
        );
      await link('tablet', 'android', 'phone', phone, tablet);
      assert.equal(
        (await link('retry', 'android', 'phone', phone, tablet)).deviceId,
        'tablet',
      );
      await assert.rejects(link('self', 'android', 'phone', phone, phone));
      await link('web-test', 'web', 'phone', phone);
      const list = await api.status(a, { proof: phone });
      assert.equal(list.role, 'primary');
      assert.equal(list.devices.length, 2);
      assert.equal((await api.status(b, { proof: tablet })).role, 'member');
      const webId = list.devices.find((d) => d.kind === 'web').id;
      const tabletId = list.devices.find((d) => d.kind === 'android').id;
      await assert.rejects(
        sessions.journalSession(user.id, 'tablet', tablet, true),
      );
      await sessions.journalSession(user.id, 'tablet', tablet, false);
      await assert.rejects(
        link('extra', 'android', 'tablet', tablet, random()),
      );
      await assert.rejects(
        api.change(b, { proof: tablet, action: 'disconnect', target: webId }),
      );
      await assert.rejects(
        api.change(a, { proof: phone, action: 'transfer', target: webId }),
      );
      await assert.rejects(
        api.change(a, { proof: tablet, action: 'disconnect', target: webId }),
      );
      const box =
        randomBytes(24).toString('base64url') +
        '.' +
        randomBytes(48).toString('base64url');
      const old = random(),
        current = random();
      await api.change(a, {
        proof: phone,
        action: 'backup',
        verifier: old,
        owner: user.id,
        box,
      });
      await api.change(a, {
        proof: phone,
        action: 'transfer',
        target: tabletId,
      });
      await assert.rejects(link('late', 'android', 'phone', phone, random()));
      const recover = (verifier, proof = replacement) =>
        api.recover(c, { set() {} }, { verifier, proof, signingKey });
      await assert.rejects(recover(old));
      assert.equal((await api.status(a, { proof: phone })).role, 'member');
      assert.equal(
        (await api.status(b, { proof: tablet })).recoveryReady,
        false,
      );
      await api.change(b, {
        proof: tablet,
        action: 'disconnect',
        target: webId,
      });
      assert.equal(
        await db
          .getRepository(UserSession)
          .exist({ where: { deviceId: 'web-test' } }),
        false,
      );
      await api.change(b, {
        proof: tablet,
        action: 'backup',
        verifier: current,
        owner: user.id,
        box,
      });
      await db.query('UPDATE users SET "isRegistered"=true WHERE id=$1', [
        user.id,
      ]);
      await assert.rejects(recover(current), /Sign in/);
      await db.query('UPDATE users SET "isRegistered"=false WHERE id=$1', [
        user.id,
      ]);
      const recovered = await recover(current);
      assert.equal(recovered.user.id, user.id);
      assert.equal(recovered.box, box);
      await assert.rejects(
        sessions.journalSession(user.id, 'tablet', tablet, false),
      );
      assert.equal((await recover(current)).deviceId, recovered.deviceId);
      await assert.rejects(recover(current, random()));
      assert.equal(
        (
          await api.status(
            { user: { id: user.id, deviceId: recovered.deviceId } },
            { proof: replacement },
          )
        ).role,
        'primary',
      );
      await sessions.issueTokens(user, 'repeat-login', signingKey);
      const repeat = { user: { id: user.id, deviceId: 'repeat-login' } };
      assert.equal(
        (
          await api.status(repeat, {
            proof: random(),
            resumeInstallation: true,
          })
        ).role,
        'unlinked',
      );
      assert.equal(
        (
          await api.status(repeat, {
            proof: replacement,
            resumeInstallation: true,
          })
        ).role,
        'primary',
      );
      await assert.rejects(
        sessions.requireMobileSession(user.id, recovered.deviceId),
      );
      await db.query(
        'UPDATE users SET "isRegistered"=true, "emailVerified"=true, email=$2 WHERE id=$1',
        [user.id, 'test@example.invalid'],
      );
      await link('trusted', 'android', 'repeat-login', replacement, tablet);
      const trusted = { user: { id: user.id, deviceId: 'trusted' } };
      const input = { proof: tablet };
      await assert.rejects(api.recoverMember(trusted, { proof: random() }));
      await api.recoverMember(trusted, input);
      await assert.rejects(
        api.recoverMember(trusted, { ...input, code: '000000' }),
      );
      assert.equal((await api.status(trusted, input)).role, 'member');
      await api.recoverMember(trusted, { ...input, code: '123456' });
      assert.equal((await api.status(trusted, input)).role, 'primary');
      await assert.rejects(
        sessions.requireMobileSession(user.id, 'repeat-login'),
      );
      if (process.env.NEMORY_TEST_JOURNAL_SCHEMA === '1') {
        const fresh = { user: { id: user.id, deviceId: 'fresh-login' } };
        const newProof = random();
        await sessions.issueTokens(user, 'fresh-login', signingKey);
        await assert.rejects(
          api.startNew(fresh, { proof: newProof, code: '123456' }),
        );
        await api.startNew(fresh, { proof: newProof });
        await api.startNew(fresh, { proof: newProof, code: '123456' });
        assert.equal(
          (await api.status(fresh, { proof: newProof })).role,
          'primary',
        );
        await assert.rejects(sessions.requireMobileSession(user.id, 'trusted'));
        const {
          WebLinkAuthController,
        } = require('../src/auth/web-link.controller');
        const internal = new WebLinkAuthController(
          jwt,
          {},
          sessions,
          db.getRepository(UserSession),
          {},
        );
        await assert.rejects(
          internal.mobileSession(fresh, { proof: newProof }),
        );
        await assert.rejects(
          internal.mobileSession(trusted, { proof: tablet, generations: true }),
        );
        assert.deepEqual(
          await internal.mobileSession(fresh, {
            proof: newProof,
            generations: true,
          }),
          {
            id: user.id,
            journalScope: -(2147483648 + user.id),
          },
        );
        await assert.rejects(
          api.startNew(fresh, { proof: newProof, code: '123456' }),
        );
        assert.equal(
          (
            await db.query(
              'SELECT generation FROM journal_device_control WHERE user_id=$1',
              [user.id],
            )
          )[0].generation,
          1,
        );
      }
      // A fresh installation is signed in before the code is entered. The
      // device-change event may reach that login before the HTTP response.
      const login = { user: { id: user.id, deviceId: 'before-recovery' } };
      const newProof = random();
      const newKey = randomBytes(32).toString('base64');
      const verifier = random();
      const [primaryDevice] = await db.query(
        'SELECT primary_device FROM journal_device_control WHERE user_id=$1',
        [user.id],
      );
      await sessions.issueTokens(user, login.user.deviceId, newKey);
      await db.query(
        'UPDATE journal_device_control SET recovery_hash=$1, recovery_box=$2, recovery_used_by=NULL WHERE user_id=$3',
        [proofHash(verifier), box, user.id],
      );
      const restored = await api.recover(
        login,
        { set() {} },
        {
          verifier,
          proof: newProof,
          signingKey: newKey,
        },
      );
      for (const resumeInstallation of [false, true]) {
        const stale = await api.status(login, {
          proof: newProof,
          resumeInstallation,
        });
        assert.equal(stale.role, 'unlinked');
      }
      await sessions.requireMobileSession(user.id, restored.deviceId);
      await assert.rejects(
        sessions.requireMobileSession(user.id, primaryDevice.primary_device),
      );
      const restoredStatus = await api.status(
        { user: { id: user.id, deviceId: restored.deviceId } },
        { proof: newProof, resumeInstallation: true },
      );
      assert.equal(restoredStatus.role, 'primary');
      assert.equal(restoredStatus.recoveryReady, false);
      const newer = { user: { id: user.id, deviceId: 'after-recovery' } };
      await sessions.issueTokens(user, newer.user.deviceId, newKey);
      const resumed = await api.status(newer, {
        proof: newProof,
        resumeInstallation: true,
      });
      assert.equal(resumed.role, 'primary');
      await assert.rejects(
        sessions.requireMobileSession(user.id, restored.deviceId),
      );
      await db.query('UPDATE users SET "isRegistered"=true WHERE id=$1', [
        user.id,
      ]);
      const pass = random(),
        salt = random();
      const inputPk = {
        action: 'backup-phrase',
        owner: user.id,
        proof: newProof,
        salt,
        box,
        verifier: pass,
      };
      await assert.rejects(api.change(newer, { ...inputPk, proof: random() }));
      await api.change(newer, inputPk);
      await api.change(newer, {
        action: 'backup',
        owner: user.id,
        proof: newProof,
        box,
        verifier: random(),
      });
      const nextStatus = await api.status(newer, {
        proof: newProof,
        resumeInstallation: true,
      });
      assert.equal(nextStatus.recoveryReady, true);
      assert.deepEqual(nextStatus.phrase, {
        owner: user.id,
        version: 1,
        salt,
        box,
      });
      const otherProof = random();
      const request = {
        phrase: true,
        proof: otherProof,
        signingKey: newKey,
        verifier: pass,
      };
      await assert.rejects(
        api.recover(login, { set() {} }, { ...request, verifier: random() }),
      );
      const byKey = await api.recover(login, { set() {} }, request);
      assert.equal(byKey.box, box);
      await assert.rejects(
        api.recover(login, { set() {} }, { ...request, proof: random() }),
      );
      await assert.rejects(
        sessions.requireMobileSession(user.id, newer.user.deviceId),
      );
      await new RecordDevicePairings1796587200000().down(db);
    } finally {
      await db.destroy();
    }
  },
);
