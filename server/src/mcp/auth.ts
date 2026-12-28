import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { env } from '../config/env';

/** One API key per site. Only the hash is stored, so the file cannot be used to recover a key. */
export interface ApiKeyRecord {
  name: string;
  sha256: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
}

const KEY_PREFIX = 'mdb_';

// A plain fast hash is enough here because keys are 256 random bits, not guessable passwords.
function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function readKeys(): ApiKeyRecord[] {
  try {
    return JSON.parse(fs.readFileSync(env.mcp.keysFile, 'utf-8'));
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

function writeKeys(keys: ApiKeyRecord[]): void {
  fs.mkdirSync(path.dirname(env.mcp.keysFile), { recursive: true });
  // Write-then-rename, so the running server never reads a half-written file.
  const tmp = `${env.mcp.keysFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(keys, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, env.mcp.keysFile);
}

export function isActive(record: ApiKeyRecord, now = Date.now()): boolean {
  // An unparseable date gives NaN, which compares false: a damaged record is treated as expired.
  return !record.revokedAt && Date.parse(record.expiresAt) > now;
}

/** Creates a key and returns its plain text, which is never available again. */
export function createKey(name: string, days: number): string {
  const keys = readKeys();
  if (keys.some((k) => k.name === name && isActive(k))) {
    throw new Error(`An active key named "${name}" already exists. Revoke it first or use another name.`);
  }
  const key = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  keys.push({
    name,
    sha256: hashKey(key),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + days * 86_400_000).toISOString(),
  });
  writeKeys(keys);
  return key;
}

export function revokeKey(name: string): boolean {
  const keys = readKeys();
  const active = keys.filter((k) => k.name === name && isActive(k));
  for (const k of active) k.revokedAt = new Date().toISOString();
  if (active.length > 0) writeKeys(keys);
  return active.length > 0;
}

/**
 * Resolves an `Authorization: Bearer` header to an active key, or null. The file is read on every call so a
 * revocation takes effect immediately, without a restart.
 */
export function authenticate(header: string | undefined): ApiKeyRecord | null {
  const match = /^Bearer (\S{1,200})$/i.exec(header ?? '');
  if (!match) return null;
  const presented = Buffer.from(hashKey(match[1]), 'hex');
  for (const record of readKeys()) {
    const stored = Buffer.from(record.sha256, 'hex');
    if (stored.length === presented.length && crypto.timingSafeEqual(stored, presented)) {
      return isActive(record) ? record : null;
    }
  }
  return null;
}
