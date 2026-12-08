import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export function hashSecret(secret, saltHex = randomBytes(16).toString('hex')) {
  const derived = scryptSync(secret, saltHex, 32).toString('hex');
  return `scrypt$${saltHex}$${derived}`;
}

export function verifySecret(secret, stored) {
  if (typeof secret !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, saltHex, hashHex] = parts;
  const actual = scryptSync(secret, saltHex, 32);
  const expected = Buffer.from(hashHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class HostStore {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS hosts (
        host_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    this._q = {
      get: this.db.prepare('SELECT host_id, label, secret_hash, disabled, created_at, last_seen_at FROM hosts WHERE host_id = ?'),
      list: this.db.prepare('SELECT host_id, label, disabled, created_at, last_seen_at FROM hosts ORDER BY created_at DESC'),
      upsert: this.db.prepare(`
        INSERT INTO hosts(host_id, label, secret_hash, disabled, created_at, last_seen_at)
        VALUES(?, ?, ?, 0, ?, 0)
        ON CONFLICT(host_id) DO UPDATE SET
          label = excluded.label,
          secret_hash = excluded.secret_hash,
          disabled = 0
      `),
      setDisabled: this.db.prepare('UPDATE hosts SET disabled = ? WHERE host_id = ?'),
      touch: this.db.prepare('UPDATE hosts SET last_seen_at = ? WHERE host_id = ?'),
    };
  }

  issue({ hostId, label = '' }) {
    const id = String(hostId ?? '').trim().toLowerCase();
    if (!HOST_ID_RE.test(id)) {
      throw new Error('hostId must match ^[a-z0-9][a-z0-9_-]{1,31}$');
    }
    const secret = randomBytes(32).toString('base64url');
    const secretHash = hashSecret(secret);
    const now = Date.now();
    this._q.upsert.run(id, String(label || id).trim().slice(0, 80), secretHash, now);
    return { hostId: id, label: String(label || id).trim().slice(0, 80), secret };
  }

  verify(hostId, secret) {
    const id = String(hostId ?? '').trim().toLowerCase();
    if (!HOST_ID_RE.test(id)) return null;
    const row = this._q.get.get(id);
    if (!row || row.disabled) return null;
    if (!verifySecret(secret, row.secret_hash)) return null;
    return { hostId: row.host_id, label: row.label };
  }

  revoke(hostId) {
    const res = this._q.setDisabled.run(1, String(hostId ?? '').trim().toLowerCase());
    return res.changes > 0;
  }

  enable(hostId) {
    const res = this._q.setDisabled.run(0, String(hostId ?? '').trim().toLowerCase());
    return res.changes > 0;
  }

  touch(hostId, ts = Date.now()) {
    this._q.touch.run(ts, hostId);
  }

  get(hostId) {
    return this._q.get.get(String(hostId ?? '').trim().toLowerCase()) ?? null;
  }

  list() {
    return this._q.list.all();
  }

  close() {
    this.db.close();
  }
}
