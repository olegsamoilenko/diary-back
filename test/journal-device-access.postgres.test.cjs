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
      password: '',
      entities: [userSchema, sessionSchema],
      extra: { max: 1 },
    });
    await db.initialize();
    try {
      // All names resolve exclusively to connection-local temporary tables.
      await db.query('DISCARD TEMP');
      await db.query(
        'CREATE TEMP TABLE users(id serial PRIMARY KEY, uuid text, password text,role text,"isRegistered" boolean)',
      );
      await db.query('SET search_path TO pg_temp');
      await db.query(`CREATE TEMP TABLE user_sessions(id serial PRIMARY KEY,"userId" int REFERENCES users(id),"deviceId" text,
      "refreshTokenHash" text,"refreshTokenHistory" jsonb,"devicePubKey" text,"userAgent" text,ip text,"createdAt" timestamp default now(),
      UNIQUE("userId","deviceId"))`);
      await new RecordDevicePairings1796587200000().up(db);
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
      const api = new JournalDevicesController(db, sessions, {
        getUserSettings: async () => ({}),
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
      await new RecordDevicePairings1796587200000().down(db);
    } finally {
      await db.destroy();
    }
  },
);
