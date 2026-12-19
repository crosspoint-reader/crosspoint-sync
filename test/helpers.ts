import crypto from 'node:crypto';
import type { Hono } from 'hono';
import { createApp, type AppOptions } from '../src/app.js';
import type { Config } from '../src/config.js';
import { migrate, openDatabase, type DB } from '../src/db/db.js';
import type { AppEnv } from '../src/auth/middleware.js';
import { crc32 } from 'node:zlib';

export function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

export interface TestServer {
  app: Hono<AppEnv>;
  db: DB;
}

export function makeTestApp(
  configOverrides: Partial<Config> = {},
  opts: AppOptions = {}
): TestServer {
  const db = openDatabase(':memory:');
  migrate(db);
  const config: Config = {
    basePath: '',
    registrationDisabled: false,
    authRateLimitPerMinute: 0, // disabled in tests (limiter state is per-app anyway)
    trustProxy: false,
    corsOrigins: '*',
    kindleServerRegistration: false,
    ...configOverrides,
  };
  return { app: createApp(db, config, opts), db };
}

let userCounter = 0;

/** Registers a fresh user and returns the auth headers the firmware sends. */
export async function registerUser(
  app: Hono<AppEnv>,
  password = 'correct horse battery staple'
): Promise<{ username: string; headers: Record<string, string> }> {
  const username = `user${++userCounter}-${Math.random().toString(36).slice(2, 8)}`;
  const key = md5(password);
  const res = await app.request('/users/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: key }),
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status}`);
  return {
    username,
    headers: {
      'x-auth-user': username,
      'x-auth-key': key,
      accept: 'application/vnd.koreader.v1+json',
      'content-type': 'application/json',
    },
  };
}

export const DOC = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

// Small stored ZIP fixtures keep the EPUB source visible in the tests.
export function archive(files: Record<string, string>): Buffer {
  const local: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, source] of Object.entries(files)) {
    const name = Buffer.from(path), data = Buffer.from(source);
    const header = Buffer.alloc(30), central = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    local.push(header, name, data); directory.push(central, name);
    offset += header.length + name.length + data.length;
  }
  const end = Buffer.alloc(22), entries = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries, 8); end.writeUInt16LE(entries, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}
