import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool, RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { hashPassword } from "./password.js";

export type Role = "superadmin" | "user";

export interface AdminUser {
  id: number;
  username: string;
  role: Role;
  disabled: boolean;
  mustChangePassword: boolean;
  createdAt: string;
}

interface UserRow extends RowDataPacket {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  disabled: number;
  must_change_password: number;
  created_at: string;
}

function toUser(r: UserRow): AdminUser {
  return {
    id: r.id,
    username: r.username,
    role: r.role,
    disabled: Boolean(r.disabled),
    mustChangePassword: Boolean(r.must_change_password),
    createdAt: String(r.created_at),
  };
}

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8h

/** Data access for the admin portal: users + login sessions. */
export class AdminStore {
  constructor(private readonly pool: Pool) {}

  // --- users -------------------------------------------------------------

  async listUsers(): Promise<AdminUser[]> {
    const [rows] = await this.pool.query<UserRow[]>(
      "SELECT id, username, password_hash, role, disabled, must_change_password, created_at FROM admin_users ORDER BY username",
    );
    return rows.map(toUser);
  }

  async getById(id: number): Promise<AdminUser | undefined> {
    const [rows] = await this.pool.query<UserRow[]>(
      "SELECT id, username, password_hash, role, disabled, must_change_password, created_at FROM admin_users WHERE id = ?",
      [id],
    );
    return rows[0] ? toUser(rows[0]) : undefined;
  }

  /** Returns the row incl. password_hash for login verification. */
  async getByUsernameWithHash(username: string): Promise<UserRow | undefined> {
    const [rows] = await this.pool.query<UserRow[]>(
      "SELECT id, username, password_hash, role, disabled, must_change_password, created_at FROM admin_users WHERE username = ?",
      [username],
    );
    return rows[0];
  }

  async getPasswordHash(id: number): Promise<string | undefined> {
    const [rows] = await this.pool.query<UserRow[]>(
      "SELECT password_hash FROM admin_users WHERE id = ?",
      [id],
    );
    return rows[0]?.password_hash;
  }

  async userCount(): Promise<number> {
    const [rows] = await this.pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM admin_users");
    return Number(rows[0]?.n ?? 0);
  }

  /** Create a user with an initial (superadmin-set) password that must be changed. */
  async createUser(username: string, password: string, role: Role): Promise<number> {
    const hash = await hashPassword(password);
    const [res] = await this.pool.execute<ResultSetHeader>(
      "INSERT INTO admin_users (username, password_hash, role, must_change_password) VALUES (?,?,?,1)",
      [username, hash, role],
    );
    return res.insertId;
  }

  /** Set a new password. `mustChange` true for superadmin resets, false for self-service change. */
  async setPassword(id: number, password: string, mustChange: boolean): Promise<void> {
    const hash = await hashPassword(password);
    await this.pool.execute(
      "UPDATE admin_users SET password_hash = ?, must_change_password = ? WHERE id = ?",
      [hash, mustChange ? 1 : 0, id],
    );
  }

  async setDisabled(id: number, disabled: boolean): Promise<void> {
    await this.pool.execute("UPDATE admin_users SET disabled = ? WHERE id = ?", [disabled ? 1 : 0, id]);
    if (disabled) await this.deleteSessionsForUser(id);
  }

  // --- sessions ----------------------------------------------------------

  async createSession(userId: number): Promise<string> {
    const sessionId = `qms_${randomBytes(32).toString("base64url")}`;
    await this.pool.execute(
      "INSERT INTO admin_sessions (session_id, user_id, expires_at) VALUES (?,?, (NOW() + INTERVAL ? SECOND))",
      [sessionId, userId, Math.floor(SESSION_TTL_MS / 1000)],
    );
    return sessionId;
  }

  /** Resolve a session id to its (non-disabled) user, or undefined. */
  async userForSession(sessionId: string): Promise<AdminUser | undefined> {
    const [rows] = await this.pool.query<UserRow[]>(
      `SELECT u.id, u.username, u.password_hash, u.role, u.disabled, u.must_change_password, u.created_at
         FROM admin_sessions s JOIN admin_users u ON u.id = s.user_id
        WHERE s.session_id = ? AND s.expires_at > NOW() AND u.disabled = 0`,
      [sessionId],
    );
    return rows[0] ? toUser(rows[0]) : undefined;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.pool.execute("DELETE FROM admin_sessions WHERE session_id = ?", [sessionId]);
  }

  async deleteSessionsForUser(userId: number): Promise<void> {
    await this.pool.execute("DELETE FROM admin_sessions WHERE user_id = ?", [userId]);
  }

  async purgeExpiredSessions(): Promise<void> {
    await this.pool.execute("DELETE FROM admin_sessions WHERE expires_at <= NOW()");
  }
}

/**
 * CSRF token bound to the session id via HMAC(pepper, sessionId). Stateless —
 * no extra storage — and only valid for the holder of that session cookie.
 */
export function csrfToken(sessionId: string): string {
  const pepper = process.env.QM_KEY_PEPPER;
  if (!pepper) throw new Error("QM_KEY_PEPPER is not set");
  return createHmac("sha256", pepper).update(`csrf:${sessionId}`).digest("hex");
}

export function csrfOk(sessionId: string, presented: unknown): boolean {
  if (typeof presented !== "string" || presented.length === 0) return false;
  const expected = csrfToken(sessionId);
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}
