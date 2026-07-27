import { z } from "zod";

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

// TODO(O7): AwsSmSecretResolver / VaultSecretResolver implementing the same interface.

export function createSecretResolver(backend: string): SecretResolver {
  switch (backend) {
    case "env":
      return new EnvSecretResolver();
    // case "aws-sm": return new AwsSmSecretResolver();
    // case "vault":  return new VaultSecretResolver();
    default:
      throw new Error(`Unknown SECRET_BACKEND '${backend}'`);
  }
}
