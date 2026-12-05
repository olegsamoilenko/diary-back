import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates, type PeerCertificate } from 'node:tls';
import { postgresSsl } from './postgres-ssl';

describe('PostgreSQL TLS', () => {
  it.each([
    { NODE_ENV: 'production', DB_HOST: 'localhost', DB_SSL: 'false' },
    { DB_HOST: 'db.example.org', DB_SSL: 'false' },
    { NODE_ENV: 'development', DB_HOST: 'db.example.org' },
    { NODE_ENV: 'development', DB_HOST: '127.0.0.1', DB_SSL: 'true' },
  ])('requires certificate verification for %o', (env) => {
    expect(postgresSsl(env)).toMatchObject({ rejectUnauthorized: true });
  });

  it.each([
    { DB_HOST: 'localhost' },
    { NODE_ENV: 'test', DB_HOST: '::1', DB_SSL: 'false' },
    { NODE_ENV: 'development', DB_HOST: 'postgres' },
  ])('supports local PostgreSQL without TLS for %o', (env) => {
    expect(postgresSsl(env)).toBe(false);
  });

  it('uses the configured CA and fails if it is unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nemory-pg-ca-'));
    const file = join(dir, 'ca.pem');
    const env = { DB_HOST: 'localhost', DB_SSL_CA_FILE: file };
    try {
      expect(() => postgresSsl(env)).toThrow(/ENOENT/);
      writeFileSync(file, rootCertificates[0]);
      expect(postgresSsl(env)).toMatchObject({
        ca: rootCertificates[0],
        rejectUnauthorized: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['db.example.org', 'DNS:db.example.org', 'DNS:other.example.org'],
    ['192.0.2.1', 'IP Address:192.0.2.1', 'DNS:localhost'],
  ])('checks the certificate identity against %s', (host, valid, wrong) => {
    const ssl = postgresSsl({ DB_HOST: host });
    const verify = ssl && ssl.checkServerIdentity;
    if (!verify) throw new Error('Expected verified TLS');
    const check = (subjectaltname: string) =>
      verify('localhost', { subjectaltname } as PeerCertificate);
    expect(check(valid)).toBeUndefined();
    expect(check(wrong)).toHaveProperty('code', 'ERR_TLS_CERT_ALTNAME_INVALID');
  });
});
