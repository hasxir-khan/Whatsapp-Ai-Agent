import fs from 'node:fs';

export function backend() {
  const name = process.env.PLATFORM_DB || 'sqlite';
  if (!['sqlite', 'postgres'].includes(name)) throw Error('invalid_platform_db');
  return name;
}
export function bounded(name, fallback, max) {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > max) throw Error('invalid_db_limit');
  return n;
}
// Do not pass a connectionString to pg: sslmode in the URI can override the
// TLS object. No arbitrary startup options, implicit PGUSER, or insecure mode.
export function endpoint(key, role) {
  try {
    const u = new URL(process.env[key]);
    const user = decodeURIComponent(u.username),
      password = decodeURIComponent(u.password);
    if (
      !['postgres:', 'postgresql:'].includes(u.protocol) ||
      !u.hostname ||
      !password ||
      !user ||
      u.hash ||
      (role && user.split('.')[0] !== role) ||
      [...u.searchParams].some(([k, v]) => !(k === 'sslmode' && v === 'verify-full'))
    )
      throw Error();
    const database = decodeURIComponent(u.pathname.slice(1));
    if (!/^[A-Za-z0-9_-]+$/.test(database) || /[\x00-\x1f]/.test(database + user + password)) throw Error();
    const ca = process.env.PLATFORM_DB_CA_FILE;
    return {
      host: u.hostname.replace(/^\[|\]$/g, ''),
      port: Number(u.port || 5432),
      database,
      user,
      password,
      ssl: {
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ...(ca ? { ca: fs.readFileSync(ca, 'utf8') } : {}),
      },
    };
  } catch {
    throw Error('invalid_or_missing_db_endpoint');
  }
}
// Never expose driver errors (detail/context may contain SQL values or a URI).
export function dbError(error) {
  if (error?.code === 'P0001' && error.message === 'immutable') return Error('immutable');
  const code = /^[0-9A-Z]{5}$/.test(error?.code) ? error.code : 'unavailable';
  return Object.assign(Error(`platform_db_${code}`), { code });
}
