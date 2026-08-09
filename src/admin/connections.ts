import type { Pool, RowDataPacket } from "mysql2/promise";

export interface ConnectionRow {
  id: number;
  project: string;
  service: string;
  db_name: string;
  engine: "mysql" | "mongo";
  secret_ref: string;
  description: string;
  pii: boolean;
  limits: { maxRows?: number; timeoutMs?: number } | null;
  tenancy: { mode: string; paramName: string; allowlist: string[] } | null;
  hasSecret: boolean;
}

interface NodeRow extends RowDataPacket {
  id: number;
  project: string;
  service: string;
  db_name: string;
  engine: "mysql" | "mongo";
  secret_ref: string;
  description: string | null;
  pii: number;
  limits_json: unknown;
  tenancy_json: unknown;
  has_secret: number;
}

function toConn(r: NodeRow): ConnectionRow {
  return {
    id: r.id,
    project: r.project,
    service: r.service,
    db_name: r.db_name,
    engine: r.engine,
    secret_ref: r.secret_ref,
    description: r.description ?? "",
    pii: Boolean(r.pii),
    limits: (r.limits_json as ConnectionRow["limits"]) ?? null,
    tenancy: (r.tenancy_json as ConnectionRow["tenancy"]) ?? null,
    hasSecret: Boolean(r.has_secret),
  };
}

const SELECT =
  `SELECT n.id, n.project, n.service, n.db_name, n.engine, n.secret_ref, n.description, n.pii,
          n.limits_json, n.tenancy_json,
          EXISTS(SELECT 1 FROM node_secrets s WHERE s.secret_ref = n.secret_ref) AS has_secret
     FROM registry_nodes n`;

// Scope tree derived from the registry — the grantable scopes at each level.
export interface ScopeDb {
  db: string;
  scope: string;
}
export interface ScopeService {
  service: string;
  scope: string;
  dbs: ScopeDb[];
}
export interface ScopeProject {
  project: string;
  scope: string;
  services: ScopeService[];
}

/** Distinct project/service/db from the registry, as a nested scope tree. */
export async function scopeTree(pool: Pool): Promise<ScopeProject[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT DISTINCT project, service, db_name FROM registry_nodes ORDER BY project, service, db_name",
  );
  const projects = new Map<string, ScopeProject>();
  for (const r of rows) {
    const project = String(r.project);
    const service = String(r.service);
    const db = String(r.db_name);
    let p = projects.get(project);
    if (!p) {
      p = { project, scope: project, services: [] };
      projects.set(project, p);
    }
    let s = p.services.find((x) => x.service === service);
    if (!s) {
      s = { service, scope: `${project}.${service}`, dbs: [] };
      p.services.push(s);
    }
    s.dbs.push({ db, scope: `${project}.${service}.${db}` });
  }
  return [...projects.values()];
}

export async function listConnections(pool: Pool): Promise<ConnectionRow[]> {
  const [rows] = await pool.query<NodeRow[]>(`${SELECT} ORDER BY n.project, n.service, n.db_name`);
  return rows.map(toConn);
}

export async function getConnection(pool: Pool, id: number): Promise<ConnectionRow | undefined> {
  const [rows] = await pool.query<NodeRow[]>(`${SELECT} WHERE n.id = ?`, [id]);
  return rows[0] ? toConn(rows[0]) : undefined;
}

export interface ConnectionInput {
  project: string;
  service: string;
  db_name: string;
  engine: "mysql" | "mongo";
  secret_ref: string;
  description: string;
  pii: boolean;
  limits: { maxRows: number; timeoutMs: number } | null;
  tenancy: { mode: "institute"; paramName: string; allowlist: string[] } | null;
}

/** Insert or update a node by its logical path (project/service/db). */
export async function upsertConnection(pool: Pool, input: ConnectionInput): Promise<void> {
  await pool.execute(
    `INSERT INTO registry_nodes
       (project, service, db_name, engine, secret_ref, description, pii, limits_json, tenancy_json)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       engine=VALUES(engine), secret_ref=VALUES(secret_ref), description=VALUES(description),
       pii=VALUES(pii), limits_json=VALUES(limits_json), tenancy_json=VALUES(tenancy_json)`,
    [
      input.project,
      input.service,
      input.db_name,
      input.engine,
      input.secret_ref,
      input.description,
      input.pii ? 1 : 0,
      input.limits ? JSON.stringify(input.limits) : null,
      input.tenancy ? JSON.stringify(input.tenancy) : null,
    ],
  );
}

export interface SecretInput {
  host: string;
  port: number;
  user: string;
  password: string;
  database?: string;
}

/** Store/replace the connection credentials for a secret_ref (node_secrets). */
export async function upsertSecret(pool: Pool, secretRef: string, secret: SecretInput): Promise<void> {
  await pool.execute(
    `INSERT INTO node_secrets (secret_ref, secret_json) VALUES (?,?)
     ON DUPLICATE KEY UPDATE secret_json=VALUES(secret_json)`,
    [secretRef, JSON.stringify(secret)],
  );
}

/** Delete a node. Its secret_ref row is left intact only if shared by another node. */
export async function deleteConnection(pool: Pool, id: number): Promise<void> {
  const [rows] = await pool.query<NodeRow[]>("SELECT secret_ref FROM registry_nodes WHERE id = ?", [id]);
  const secretRef = rows[0]?.secret_ref;
  await pool.execute("DELETE FROM registry_nodes WHERE id = ?", [id]);
  if (secretRef) {
    const [others] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM registry_nodes WHERE secret_ref = ?",
      [secretRef],
    );
    if (Number(others[0]?.n ?? 0) === 0) {
      await pool.execute("DELETE FROM node_secrets WHERE secret_ref = ?", [secretRef]);
    }
  }
}
