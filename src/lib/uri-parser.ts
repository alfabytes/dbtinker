import type { SslMode } from './ipc';

export interface ParsedConnectionUri {
  engine: 'postgres' | 'mysql' | 'redis' | 'mongo';
  host: string;
  port: number;
  username?: string;
  password?: string;
  database?: string;
  sslMode?: SslMode;
}

function parseSslMode(input: string | null): SslMode | undefined {
  switch (input?.toLowerCase().replaceAll('_', '-')) {
    case 'disable':
    case 'disabled': return 'disable';
    case 'prefer':
    case 'preferred': return 'prefer';
    case 'require':
    case 'required': return 'require';
    case 'verify-ca': return 'verify-ca';
    case 'verify-full':
    case 'verify-identity': return 'verify-full';
  }
}

export function parseConnectionUri(uri: string): ParsedConnectionUri | null {
  try {
    const value = uri.trim();
    const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1];
    if (!authority) return null;
    const url = new URL(value);
    const engine = url.protocol === 'postgres:' || url.protocol === 'postgresql:' ? 'postgres'
      : url.protocol === 'mysql:' || url.protocol === 'mariadb:' ? 'mysql'
      : url.protocol === 'redis:' || url.protocol === 'rediss:' ? 'redis'
      : url.protocol === 'mongodb:' || url.protocol === 'mongodb+srv:' ? 'mongo' : undefined;
    if (!engine || !url.hostname || url.hash) return null;

    const isMongoSrv = url.protocol === 'mongodb+srv:';
    const host = isMongoSrv
      ? value
      : decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '');
    const defaultPort = engine === 'postgres' ? 5432 : engine === 'mysql' ? 3306 : engine === 'mongo' ? 27017 : 6379;
    const port = url.port ? Number(url.port) : defaultPort;
    if (!host || port < 1) return null;
    const parsed: ParsedConnectionUri = { engine, host, port };
    if (!isMongoSrv && url.username) parsed.username = decodeURIComponent(url.username);
    const userInfoEnd = authority.lastIndexOf('@');
    if (!isMongoSrv && userInfoEnd >= 0 && authority.slice(0, userInfoEnd).includes(':')) {
      parsed.password = decodeURIComponent(url.password);
    }
    const database = url.pathname.slice(1);
    if (database) parsed.database = decodeURIComponent(database);
    const tlsParam = url.searchParams.get('tls') ?? url.searchParams.get('ssl');
    const sslMode = parseSslMode(url.searchParams.get('sslmode') ?? url.searchParams.get('ssl-mode'))
      ?? (url.protocol === 'rediss:' || isMongoSrv || tlsParam === 'true' ? 'require'
        : url.protocol === 'redis:' || (engine === 'mongo' && tlsParam !== 'true') ? 'disable' : undefined);
    if (sslMode) parsed.sslMode = sslMode;
    return parsed;
  } catch {
    return null;
  }
}
