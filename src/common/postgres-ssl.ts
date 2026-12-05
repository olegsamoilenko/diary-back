import { readFileSync } from 'node:fs';
import { checkServerIdentity, type ConnectionOptions } from 'node:tls';

export function postgresSsl(
  env = process.env,
):
  | Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized' | 'checkServerIdentity'>
  | false {
  const host = env.DB_HOST || env.PGHOST || 'localhost';
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(host);
  const localCompose =
    ['development', 'test'].includes(env.NODE_ENV ?? '') &&
    ['postgres', 'nemory-postgres'].includes(host);

  if (
    env.NODE_ENV !== 'production' &&
    (loopback || localCompose) &&
    (env.DB_SSL === undefined || env.DB_SSL === 'false') &&
    !env.DB_SSL_CA_FILE
  ) {
    return false;
  }

  return {
    rejectUnauthorized: true,
    ...(env.DB_SSL_CA_FILE && { ca: readFileSync(env.DB_SSL_CA_FILE, 'utf8') }),
    // pg supplies SNI for DNS names only. Verify the configured identity for IPs too.
    checkServerIdentity: (_, certificate) =>
      checkServerIdentity(host, certificate),
  };
}
