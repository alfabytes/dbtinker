import type { SslMode } from './ipc';

export interface ParsedConnectionUri {
  engine: 'postgres' | 'mysql' | 'redis';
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
    const authority = /^[a-z]+:\/\/([^/?#]*)/i.exec(value)?.[1];
    if (!authority) return null;
    const url = new URL(value);
    const engine = url.protocol === 'postgres:' || url.protocol === 'postgresql:' ? 'postgres'
      : url.protocol === 'mysql:' || url.protocol === 'mariadb:' ? 'mysql'
      : url.protocol === 'redis:' || url.protocol === 'rediss:' ? 'redis' : undefined;
    if (!engine || !url.hostname || url.hash) return null;

    const host = decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '');
    const defaultPort = engine === 'postgres' ? 5432 : engine === 'mysql' ? 3306 : 6379;
    const port = url.port ? Number(url.port) : defaultPort;
    if (!host || port < 1) return null;
    const parsed: ParsedConnectionUri = { engine, host, port };
    if (url.username) parsed.username = decodeURIComponent(url.username);
    const userInfoEnd = authority.lastIndexOf('@');
    if (userInfoEnd >= 0 && authority.slice(0, userInfoEnd).includes(':')) {
      parsed.password = decodeURIComponent(url.password);
    }
    const database = url.pathname.slice(1);
    if (database) parsed.database = decodeURIComponent(database);
    const sslMode = parseSslMode(url.searchParams.get('sslmode') ?? url.searchParams.get('ssl-mode'))
      ?? (url.protocol === 'rediss:' ? 'require' : url.protocol === 'redis:' ? 'disable' : undefined);
    if (sslMode) parsed.sslMode = sslMode;
    return parsed;
  } catch {
    return null;
  }
}
