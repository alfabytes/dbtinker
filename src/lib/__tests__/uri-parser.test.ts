import { describe, expect, it } from 'vitest';
import { parseConnectionUri } from '../uri-parser';

describe('connection URI prefill', () => {
  it('parses a PostgreSQL URL with an explicit port and SSL mode', () => {
    expect(parseConnectionUri('postgres://user:pass@db.example.com:5433/mydb?sslmode=require')).toEqual({
      engine: 'postgres', host: 'db.example.com', port: 5433, username: 'user',
      password: 'pass', database: 'mydb', sslMode: 'require',
    });
  });

  it('uses the default MySQL port when the URI leaves it out', () => {
    expect(parseConnectionUri('mysql://root@127.0.0.1/app')).toMatchObject({
      engine: 'mysql', host: '127.0.0.1', port: 3306, username: 'root', database: 'app',
    });
  });

  it('decodes credentials and accepts equivalent engine schemes', () => {
    expect(parseConnectionUri('postgresql://a%40b:p%3A%40%2F@db.example.com/my%20db')).toMatchObject({
      engine: 'postgres', username: 'a@b', password: 'p:@/', database: 'my db',
    });
    expect(parseConnectionUri('mariadb://root@[::1]/app?ssl-mode=VERIFY_IDENTITY')).toMatchObject({
      engine: 'mysql', host: '::1', sslMode: 'verify-full',
    });
  });

  it('rejects unsupported schemes, malformed escapes and empty hosts', () => {
    expect(parseConnectionUri('sqlite:///data.db')).toBeNull();
    expect(parseConnectionUri('postgres://me:%QX@host/db')).toBeNull();
    expect(parseConnectionUri('mysql:///mydb')).toBeNull();
  });
});
