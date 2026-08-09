import express, { type Request, type Response, type NextFunction, type RequestHandler } from "express";
import type { Pool } from "mysql2/promise";
import { z } from "zod";
import { DatabaseNodeSchema } from "../config/schema.js";
import { AdminStore, csrfToken, csrfOk, type AdminUser } from "./store.js";
import { verifyPassword, passwordProblem } from "./password.js";
import { assignScopes, rotateUserKey, getUserKey, userHistory } from "./keys.js";
import {
  listConnections,
  getConnection,
  upsertConnection,
  upsertSecret,
  deleteConnection,
  scopeTree,
  type ConnectionInput,
  type SecretInput,
} from "./connections.js";
import * as V from "./views.js";
import { logger } from "../util/logger.js";

const COOKIE = "qm_admin";

/** Locals attached per-request once authenticated. */
interface Locals {
  user?: AdminUser;
  sid?: string;
  csrf?: string;
}
const loc = (res: Response): Locals => res.locals as Locals;

/**
 * The admin portal router (mounted at /admin). Cookie-session auth, CSRF on all
 * mutations, role-gated superadmin actions. Server-rendered — no client build.
 */
export function buildAdminRouter(pool: Pool, secureCookies: boolean): express.Router {
  const store = new AdminStore(pool);
  const router = express.Router();
  router.use(express.urlencoded({ extended: false }));

  // Housekeeping: drop expired sessions occasionally.
  const purge = setInterval(() => void store.purgeExpiredSessions().catch(() => {}), 60 * 60 * 1000);
  purge.unref();

  const setCookie = (res: Response, sid: string) =>
    res.cookie(COOKIE, sid, {
      httpOnly: true,
      sameSite: "lax",
      secure: secureCookies,
      path: "/admin",
      maxAge: 8 * 60 * 60 * 1000,
    });

  // Attach the current user (if any) from the session cookie.
  router.use(async (req: Request, res: Response, next: NextFunction) => {
    const sid = parseCookies(req.headers.cookie)[COOKIE];
    if (sid) {
      const user = await store.userForSession(sid);
      if (user) {
        loc(res).user = user;
        loc(res).sid = sid;
        loc(res).csrf = csrfToken(sid);
      }
    }
    next();
  });

  // CSRF gate for every state-changing request. `/login` is exempt: it runs
  // before any session exists, so there's no session-bound token to present
  // (it's guarded by credentials, and the SameSite=Lax cookie limits CSRF).
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST" || req.path === "/login") return next();
    const sid = loc(res).sid;
    if (!sid || !csrfOk(sid, (req.body as Record<string, unknown>)?._csrf)) {
      res.status(403).send("Invalid or missing CSRF token. Reload and try again.");
      return;
    }
    next();
  });

  const requireUser: RequestHandler = (_req, res, next) => {
    if (!loc(res).user) return res.redirect("/admin/login");
    next();
  };
  const requireSuper: RequestHandler = (_req, res, next) => {
    if (loc(res).user?.role !== "superadmin") return res.status(403).send("Forbidden — superadmin only.");
    next();
  };
  // Force a password change before anything else once flagged.
  const requirePwChanged: RequestHandler = (req, res, next) => {
    const user = loc(res).user!;
    const allowed = req.path === "/account/password" || req.path === "/logout";
    if (user.mustChangePassword && !allowed) return res.redirect("/admin/account/password");
    next();
  };

  // --- auth --------------------------------------------------------------

  router.get("/login", (_req, res) => {
    if (loc(res).user) return res.redirect("/admin");
    res.type("html").send(V.loginPage());
  });

  router.post("/login", async (req, res) => {
    const { username, password } = req.body as { username?: string; password?: string };
    const row = username ? await store.getByUsernameWithHash(username) : undefined;
    const ok = row && !row.disabled && (await verifyPassword(String(password ?? ""), row.password_hash));
    if (!ok || !row) {
      logger.warn({ event: "admin_login_failed", username }, "admin login failed");
      return res.status(401).type("html").send(V.loginPage("Invalid username or password."));
    }
    const sid = await store.createSession(row.id);
    setCookie(res, sid);
    logger.info({ event: "admin_login", userId: row.id, username: row.username }, "admin login");
    res.redirect(row.must_change_password ? "/admin/account/password" : "/admin");
  });

  router.post("/logout", async (_req, res) => {
    const sid = loc(res).sid;
    if (sid) await store.deleteSession(sid);
    res.clearCookie(COOKIE, { path: "/admin" });
    res.redirect("/admin/login");
  });

  // Everything below requires a session.
  router.use(requireUser);

  // --- self-service (any user) ------------------------------------------

  router.get("/account/password", (req, res) => {
    const user = loc(res).user!;
    render(req, res, V.changePasswordPage(user, loc(res).csrf!, user.mustChangePassword));
  });

  router.post("/account/password", async (req, res) => {
    const user = loc(res).user!;
    const body = req.body as { current?: string; password?: string; confirm?: string };
    const problem = passwordProblem(String(body.password ?? ""));
    if (problem) return fail(res, V.changePasswordPage(user, loc(res).csrf!, user.mustChangePassword, problem));
    if (body.password !== body.confirm) {
      return fail(res, V.changePasswordPage(user, loc(res).csrf!, user.mustChangePassword, "Passwords do not match."));
    }
    if (!user.mustChangePassword) {
      const hash = await store.getPasswordHash(user.id);
      if (!hash || !(await verifyPassword(String(body.current ?? ""), hash))) {
        return fail(res, V.changePasswordPage(user, loc(res).csrf!, false, "Current password is incorrect."));
      }
    }
    await store.setPassword(user.id, String(body.password), false);
    res.redirect("/admin/account?ok=" + enc("Password updated."));
  });

  // Guard the rest behind the password-change gate.
  router.use(requirePwChanged);

  router.get("/", (_req, res) => {
    res.redirect(loc(res).user!.role === "superadmin" ? "/admin/users" : "/admin/history");
  });

  router.get("/account", async (req, res) => {
    const user = loc(res).user!;
    const key = await getUserKey(pool, user.id);
    render(req, res, V.accountPage(user, loc(res).csrf!, key));
  });

  router.get("/history", async (req, res) => {
    const user = loc(res).user!;
    const q = req.query as { user?: string; offset?: string };
    // A superadmin may view another user's history via ?user=<id>.
    let subject = user;
    let subjectLabel: string | undefined;
    let subjectUserId: number | undefined;
    if (q.user && user.role === "superadmin") {
      const target = await store.getById(Number(q.user));
      if (!target) return res.status(404).send("User not found.");
      subject = target;
      subjectLabel = target.username;
      subjectUserId = target.id;
    }
    const limit = 50;
    const offset = Math.max(0, Number(q.offset ?? 0) || 0);
    const { rows, total } = await userHistory(pool, subject.id, limit, offset);
    render(req, res, V.historyPage(user, loc(res).csrf!, { rows, total, limit, offset, subjectLabel, subjectUserId }));
  });

  // --- superadmin: users -------------------------------------------------

  router.get("/users", requireSuper, async (req, res) => {
    render(req, res, V.usersListPage(loc(res).user!, loc(res).csrf!, await store.listUsers()));
  });

  router.get("/users/new", requireSuper, async (req, res) => {
    render(req, res, V.newUserPage(loc(res).user!, loc(res).csrf!, await scopeTree(pool)));
  });

  router.post("/users", requireSuper, async (req, res) => {
    const admin = loc(res).user!;
    const body = req.body as { username?: string; password?: string; role?: string; scopes?: unknown };
    const username = String(body.username ?? "").trim();
    const role = body.role === "superadmin" ? "superadmin" : "user";
    const tree = await scopeTree(pool);
    if (!username) return fail(res, V.newUserPage(admin, loc(res).csrf!, tree, "Username is required."));
    const problem = passwordProblem(String(body.password ?? ""));
    if (problem) return fail(res, V.newUserPage(admin, loc(res).csrf!, tree, problem));
    if (await store.getByUsernameWithHash(username)) {
      return fail(res, V.newUserPage(admin, loc(res).csrf!, tree, "That username already exists."));
    }
    const id = await store.createUser(username, String(body.password), role);
    const scopes = parseScopes(body.scopes);
    logger.info({ event: "admin_user_created", by: admin.id, userId: id, username, role }, "admin user created");
    if (scopes.length) {
      const { rawKey } = await assignScopes(pool, id, username, scopes);
      if (rawKey) return res.type("html").send(V.rawKeyPage(admin, loc(res).csrf!, username, rawKey));
    }
    res.redirect("/admin/users?ok=" + enc(`User ${username} created.`));
  });

  router.get("/users/:id", requireSuper, async (req, res) => {
    const target = await store.getById(Number(req.params.id));
    if (!target) return res.status(404).send("User not found.");
    const key = await getUserKey(pool, target.id);
    render(req, res, V.userDetailPage(loc(res).user!, loc(res).csrf!, target, key, await scopeTree(pool)));
  });

  router.post("/users/:id/scopes", requireSuper, async (req, res) => {
    const target = await store.getById(Number(req.params.id));
    if (!target) return res.status(404).send("User not found.");
    const scopes = parseScopes((req.body as { scopes?: unknown }).scopes);
    const { rawKey } = await assignScopes(pool, target.id, target.username, scopes);
    if (rawKey) return res.type("html").send(V.rawKeyPage(loc(res).user!, loc(res).csrf!, target.username, rawKey));
    res.redirect(`/admin/users/${target.id}?ok=` + enc("Scopes saved."));
  });

  router.post("/users/:id/rotate-key", requireSuper, async (req, res) => {
    const target = await store.getById(Number(req.params.id));
    if (!target) return res.status(404).send("User not found.");
    if (!(await getUserKey(pool, target.id))) {
      return res.redirect(`/admin/users/${target.id}?err=` + enc("No key to rotate — assign scopes first."));
    }
    const rawKey = await rotateUserKey(pool, target.id, target.username);
    res.type("html").send(V.rawKeyPage(loc(res).user!, loc(res).csrf!, target.username, rawKey));
  });

  router.post("/users/:id/reset-password", requireSuper, async (req, res) => {
    const target = await store.getById(Number(req.params.id));
    if (!target) return res.status(404).send("User not found.");
    const password = String((req.body as { password?: string }).password ?? "");
    const problem = passwordProblem(password);
    if (problem) return res.redirect(`/admin/users/${target.id}?err=` + enc(problem));
    await store.setPassword(target.id, password, true);
    await store.deleteSessionsForUser(target.id); // force re-login with the new password
    res.redirect(`/admin/users/${target.id}?ok=` + enc("Password reset. User must change it on next sign-in."));
  });

  router.post("/users/:id/disabled", requireSuper, async (req, res) => {
    const admin = loc(res).user!;
    const target = await store.getById(Number(req.params.id));
    if (!target) return res.status(404).send("User not found.");
    if (target.id === admin.id) return res.redirect(`/admin/users/${target.id}?err=` + enc("You can't disable yourself."));
    const disabled = (req.body as { disabled?: string }).disabled === "1";
    await store.setDisabled(target.id, disabled);
    res.redirect(`/admin/users/${target.id}?ok=` + enc(disabled ? "User disabled." : "User re-enabled."));
  });

  // --- superadmin: connections ------------------------------------------

  router.get("/connections", requireSuper, async (req, res) => {
    render(req, res, V.connectionsListPage(loc(res).user!, loc(res).csrf!, await listConnections(pool)));
  });

  router.get("/connections/new", requireSuper, (req, res) => {
    render(req, res, V.connectionFormPage(loc(res).user!, loc(res).csrf!, undefined));
  });

  router.post("/connections", requireSuper, async (req, res) => {
    const admin = loc(res).user!;
    let parsed: { conn: ConnectionInput; secret: SecretInput | null };
    try {
      parsed = parseConnectionForm(req.body as Record<string, unknown>, false);
    } catch (err) {
      return fail(res, V.connectionFormPage(admin, loc(res).csrf!, undefined, msg(err)));
    }
    await upsertConnection(pool, parsed.conn);
    if (parsed.secret) await upsertSecret(pool, parsed.conn.secret_ref, parsed.secret);
    logger.info({ event: "admin_conn_upsert", by: admin.id, path: pathOf(parsed.conn) }, "connection upserted");
    res.redirect("/admin/connections?ok=" + enc(`Saved ${pathOf(parsed.conn)}.`));
  });

  router.get("/connections/:id", requireSuper, async (req, res) => {
    const conn = await getConnection(pool, Number(req.params.id));
    if (!conn) return res.status(404).send("Connection not found.");
    render(req, res, V.connectionFormPage(loc(res).user!, loc(res).csrf!, conn));
  });

  router.post("/connections/:id", requireSuper, async (req, res) => {
    const admin = loc(res).user!;
    const existing = await getConnection(pool, Number(req.params.id));
    if (!existing) return res.status(404).send("Connection not found.");
    let parsed: { conn: ConnectionInput; secret: SecretInput | null };
    try {
      // Path is immutable on edit — take it from the stored row.
      parsed = parseConnectionForm(
        { ...(req.body as Record<string, unknown>), project: existing.project, service: existing.service, db_name: existing.db_name },
        true,
      );
    } catch (err) {
      return fail(res, V.connectionFormPage(admin, loc(res).csrf!, existing, msg(err)));
    }
    await upsertConnection(pool, parsed.conn);
    if (parsed.secret) await upsertSecret(pool, parsed.conn.secret_ref, parsed.secret);
    res.redirect("/admin/connections?ok=" + enc(`Saved ${pathOf(parsed.conn)}.`));
  });

  router.post("/connections/:id/delete", requireSuper, async (req, res) => {
    const conn = await getConnection(pool, Number(req.params.id));
    if (!conn) return res.status(404).send("Connection not found.");
    await deleteConnection(pool, conn.id);
    logger.info({ event: "admin_conn_delete", by: loc(res).user!.id, path: pathOf(conn) }, "connection deleted");
    res.redirect("/admin/connections?ok=" + enc(`Deleted ${pathOf(conn)}.`));
  });

  return router;
}

// --- helpers ---------------------------------------------------------------

function pathOf(c: { project: string; service: string; db_name: string }): string {
  return `${c.project}/${c.service}/${c.db_name}`;
}

/** Parse + validate the connection form into a node + optional secret. Throws on bad input. */
function parseConnectionForm(
  body: Record<string, unknown>,
  editing: boolean,
): { conn: ConnectionInput; secret: SecretInput | null } {
  const s = (k: string) => String(body[k] ?? "").trim();
  const project = s("project");
  const service = s("service");
  const db_name = s("db_name");
  if (!project || !service || !db_name) throw new Error("Project, service, and database name are required.");

  // secret_ref is optional: default it to the node's own path. Set it explicitly
  // (to a shared value) only when several nodes should share one credential row.
  const secretRef = s("secret_ref") || `${project}/${service}/${db_name}`;

  const maxRows = s("max_rows");
  const timeoutMs = s("timeout_ms");
  let limits: { maxRows: number; timeoutMs: number } | null = null;
  if (maxRows || timeoutMs) {
    if (!(maxRows && timeoutMs)) throw new Error("Provide both max rows and timeout, or neither.");
    limits = { maxRows: Number(maxRows), timeoutMs: Number(timeoutMs) };
  }

  const tenancyParam = s("tenancy_param");
  let tenancy: ConnectionInput["tenancy"] = null;
  if (tenancyParam) {
    const allowlist = splitList(s("tenancy_allowlist"));
    if (!allowlist.length) throw new Error("Tenancy needs a non-empty allowlist.");
    tenancy = { mode: "institute", paramName: tenancyParam, allowlist };
  }

  // Validate through the same Zod schema the config service uses.
  DatabaseNodeSchema.parse({
    engine: s("engine"),
    secretRef,
    description: s("description"),
    pii: body.pii === "1",
    ...(limits ? { limits } : {}),
    ...(tenancy ? { tenancy } : {}),
  });

  const conn: ConnectionInput = {
    project,
    service,
    db_name,
    engine: s("engine") === "mongo" ? "mongo" : "mysql",
    secret_ref: secretRef,
    description: s("description"),
    pii: body.pii === "1",
    limits,
    tenancy,
  };

  // Credentials: on create, host is required; on edit, blank host = keep existing.
  const host = s("host");
  let secret: SecretInput | null = null;
  if (host || !editing) {
    if (!host) throw new Error("Host is required.");
    const port = Number(s("port")) || (conn.engine === "mongo" ? 27017 : 3306);
    const user = s("db_user");
    const password = String(body.db_password ?? "");
    if (!user || !password) throw new Error("Read-only user and password are required for credentials.");
    const database = s("db_database");
    secret = { host, port, user, password, ...(database ? { database } : {}) };
  }
  return { conn, secret };
}

function splitList(raw: string): string[] {
  return String(raw).split(",").map((x) => x.trim()).filter(Boolean);
}

/**
 * Scopes from the form. Checkboxes submit repeated `scopes` fields → an array
 * (or a single string when one is ticked). A comma-separated string is still
 * accepted for back-compat. De-duplicated, order-stable.
 */
function parseScopes(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : [];
  return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(val);
  }
  return out;
}

const enc = (s: string) => encodeURIComponent(s);

function msg(err: unknown): string {
  if (err instanceof z.ZodError) return err.issues.map((i) => i.message).join("; ");
  return err instanceof Error ? err.message : String(err);
}

/** Render a page, injecting any ?ok=/?err= flash banner just inside <main>. */
function render(req: Request, res: Response, html: string): void {
  const q = req.query as { ok?: string; err?: string };
  let flash = "";
  if (q.ok) flash = `<div class="flash ok">${V.esc(q.ok)}</div>`;
  else if (q.err) flash = `<div class="flash err">${V.esc(q.err)}</div>`;
  res.type("html").send(flash ? html.replace("<main>", `<main>${flash}`) : html);
}

/** Re-render a form with a validation error (HTTP 400). */
function fail(res: Response, html: string): void {
  res.status(400).type("html").send(html);
}
