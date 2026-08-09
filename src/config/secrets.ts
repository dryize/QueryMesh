import { z } from "zod";
import type { Pool, RowDataPacket } from "mysql2/promise";

/** Resolved connection secret for a single database node. */
export const ResolvedSecretSchema = z.object({
  host: z.string(),
  port: z.number().int().positive(),
  user: z.string(),
  password: z.string(),
  database: z.string().optional(), // default db/schema; tenancy may override per-call
});
export type ResolvedSecret = z.infer<typeof ResolvedSecretSchema>;

/** Pluggable secret backend. Resolves a logical secretRef to real connection creds. */
export interface SecretResolver {
  resolve(secretRef: string): Promise<ResolvedSecret>;
}

/** Dev backend: reads QM_SECRET_<UPPER_SNAKE(secretRef)> as a JSON blob. */
export class EnvSecretResolver implements SecretResolver {
  async resolve(secretRef: string): Promise<ResolvedSecret> {
    const key = "QM_SECRET_" + secretRef.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase();
    const raw = process.env[key];
    if (!raw) throw new Error(`No secret in env for '${secretRef}' (expected ${key})`);
    return ResolvedSecretSchema.parse(JSON.parse(raw));
  }
}

/**
 * Default backend: reads creds from QueryMesh's own `node_secrets` table keyed
 * by secretRef. Credentials live in the DB — nothing from env. Read fresh at
 * pool-creation time so credential edits take effect for newly-built pools.
 */
export class DbSecretResolver implements SecretResolver {
  constructor(private readonly pool: Pool) {}

  async resolve(secretRef: string): Promise<ResolvedSecret> {
    const [rows] = await this.pool.query<SecretRow[]>(
      "SELECT secret_json FROM node_secrets WHERE secret_ref = ?",
      [secretRef],
    );
    const row = rows[0];
    if (!row) throw new Error(`No secret in node_secrets for '${secretRef}'`);
    const raw = typeof row.secret_json === "string" ? JSON.parse(row.secret_json) : row.secret_json;
    return ResolvedSecretSchema.parse(raw);
  }
}

interface SecretRow extends RowDataPacket {
  secret_json: unknown;
}

// TODO(O7): AwsSmSecretResolver / VaultSecretResolver implementing the same interface.

export function createSecretResolver(backend: string, pool: Pool): SecretResolver {
  switch (backend) {
    case "db":
      return new DbSecretResolver(pool);
    case "env":
      return new EnvSecretResolver();
    // case "aws-sm": return new AwsSmSecretResolver();
    // case "vault":  return new VaultSecretResolver();
    default:
      throw new Error(`Unknown SECRET_BACKEND '${backend}'`);
  }
}
