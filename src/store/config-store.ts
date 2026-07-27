import type { Pool, RowDataPacket } from "mysql2/promise";
import { ApiKeysSchema, RegistrySchema, type ApiKeysConfig, type RegistryConfig } from "../config/schema.js";
import { Registry } from "../registry/registry.js";
import { ApiKeyRegistry } from "../auth/apikey.js";

/**
 * The config service: loads the registry + api keys from QueryMesh's own MySQL
 * database and keeps them refreshed. Downstream code sees the same Registry /
 * ApiKeyRegistry shapes it always did — only the source changed (files -> DB).
 */
export class ConfigStore {
  private registry!: Registry;
  private keys!: ApiKeyRegistry;
  private timer?: NodeJS.Timeout;

  constructor(private readonly pool: Pool) {}

  async load(): Promise<void> {
    this.registry = await loadRegistry(this.pool);
    this.keys = new ApiKeyRegistry(await loadApiKeys(this.pool));
  }

  getRegistry(): Registry {
    return this.registry;
  }

  resolveKey(rawKey: string) {
    return this.keys.resolve(rawKey);
  }

  principalById(keyId: string) {
    return this.keys.byKeyId(keyId);
  }

  /** Periodically re-read config so registry/key edits take effect without a restart. */
  startAutoRefresh(intervalMs: number): void {
    this.timer = setInterval(() => {
      void this.load().catch((err) =>
        process.stderr.write(`[config-refresh] ${String(err)}\n`),
      );
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

interface RegistryRow extends RowDataPacket {
  project: string;
  service: string;
  db_name: string;
  engine: "mysql" | "mongo";
  secret_ref: string;
  description: string | null;
  pii: number;
  limits_json: unknown;
  tenancy_json: unknown;
}

async function loadRegistry(pool: Pool): Promise<Registry> {
  const [rows] = await pool.query<RegistryRow[]>(
    "SELECT project, service, db_name, engine, secret_ref, description, pii, limits_json, tenancy_json FROM registry_nodes",
  );
  const cfg: RegistryConfig = { projects: {} };
  for (const r of rows) {
    const project = (cfg.projects[r.project] ??= { services: {} });
    const service = (project.services[r.service] ??= { databases: {} });
    service.databases[r.db_name] = {
      engine: r.engine,
      secretRef: r.secret_ref,
      description: r.description ?? "",
      pii: Boolean(r.pii),
      ...(r.limits_json ? { limits: r.limits_json as Record<string, number> } : {}),
      ...(r.tenancy_json ? { tenancy: r.tenancy_json as never } : {}),
    };
  }
  // Re-validate DB-sourced config through the same Zod schema (fatal on bad data).
  return new Registry(RegistrySchema.parse(cfg));
}

interface ApiKeyRow extends RowDataPacket {
  key_id: string;
  label: string;
  key_hash: string;
  scopes_json: unknown;
}

async function loadApiKeys(pool: Pool): Promise<ApiKeysConfig> {
  const [rows] = await pool.query<ApiKeyRow[]>(
    "SELECT key_id, label, key_hash, scopes_json FROM api_keys WHERE disabled = 0",
  );
  const api_keys: ApiKeysConfig["api_keys"] = {};
  for (const r of rows) {
    api_keys[r.key_id] = {
      label: r.label,
      hash: r.key_hash,
      scopes: r.scopes_json as string[],
    };
  }
  return ApiKeysSchema.parse({ api_keys });
}
