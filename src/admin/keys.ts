import { randomBytes } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { hashKey } from "../auth/hash.js";

export interface UserKey {
  keyId: string;
  label: string;
  scopes: string[];
  disabled: boolean;
}

interface KeyRow extends RowDataPacket {
  key_id: string;
  label: string;
  scopes_json: unknown;
  disabled: number;
}

function toScopes(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((s): s is string => typeof s === "string");
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      if (Array.isArray(p)) return p.filter((s): s is string => typeof s === "string");
    } catch {
      /* ignore */
    }
  }
  return [];
}

/** The api key a portal user owns (by convention one per user), or undefined. */
export async function getUserKey(pool: Pool, userId: number): Promise<UserKey | undefined> {
  const [rows] = await pool.query<KeyRow[]>(
    "SELECT key_id, label, scopes_json, disabled FROM api_keys WHERE user_id = ? ORDER BY created_at LIMIT 1",
    [userId],
  );
  const r = rows[0];
  if (!r) return undefined;
  return { keyId: r.key_id, label: r.label, scopes: toScopes(r.scopes_json), disabled: Boolean(r.disabled) };
}

/**
 * Point a user's scopes at an api key. Empty scopes disable the key (a key with
 * zero scopes would fail config validation, so we never persist that as active).
 * When a key must be created, returns the raw key ONCE (only the hash is stored).
 */
export async function assignScopes(
  pool: Pool,
  userId: number,
  label: string,
  scopes: string[],
): Promise<{ rawKey?: string }> {
  const existing = await getUserKey(pool, userId);

  if (scopes.length === 0) {
    if (existing) await pool.execute("UPDATE api_keys SET disabled = 1 WHERE key_id = ?", [existing.keyId]);
    return {};
  }

  if (existing) {
    await pool.execute(
      "UPDATE api_keys SET scopes_json = ?, label = ?, disabled = 0 WHERE key_id = ?",
      [JSON.stringify(scopes), label, existing.keyId],
    );
    return {};
  }

  const rawKey = await issueKey(pool, userId, label, scopes);
  return { rawKey };
}

/** Regenerate the user's key (new secret), preserving scopes. Returns the raw key once. */
export async function rotateUserKey(pool: Pool, userId: number, label: string): Promise<string> {
  const existing = await getUserKey(pool, userId);
  const scopes = existing?.scopes ?? [];
  if (existing) await pool.execute("DELETE FROM api_keys WHERE key_id = ?", [existing.keyId]);
  return issueKey(pool, userId, label, scopes.length ? scopes : ["__none__"]);
}

async function issueKey(pool: Pool, userId: number, label: string, scopes: string[]): Promise<string> {
  const keyId = `key_${randomBytes(6).toString("hex")}`;
  const rawKey = `qm_${randomBytes(24).toString("base64url")}`;
  await pool.execute(
    "INSERT INTO api_keys (key_id, label, key_hash, scopes_json, user_id) VALUES (?,?,?,?,?)",
    [keyId, label, hashKey(rawKey), JSON.stringify(scopes), userId],
  );
  return rawKey;
}

export interface HistoryRow {
  ts: string;
  project: string | null;
  service: string | null;
  db_name: string | null;
  tool: string;
  status: string;
  denial_reason: string | null;
  row_count: number | null;
  execution_time_ms: number | null;
  query_text: string | null;
  source_ip: string | null;
}

/** Audit history for all api keys a user owns, newest first, paginated. */
export async function userHistory(
  pool: Pool,
  userId: number,
  limit: number,
  offset: number,
): Promise<{ rows: HistoryRow[]; total: number }> {
  const [countRows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM audit_log
      WHERE key_id IN (SELECT key_id FROM api_keys WHERE user_id = ?)`,
    [userId],
  );
  const total = Number(countRows[0]?.n ?? 0);
  const [rows] = await pool.query<(HistoryRow & RowDataPacket)[]>(
    `SELECT ts, project, service, db_name, tool, status, denial_reason,
            row_count, execution_time_ms, query_text, source_ip
       FROM audit_log
      WHERE key_id IN (SELECT key_id FROM api_keys WHERE user_id = ?)
      ORDER BY ts DESC
      LIMIT ? OFFSET ?`,
    [userId, limit, offset],
  );
  return { rows, total };
}
