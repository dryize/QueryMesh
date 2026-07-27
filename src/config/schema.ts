import { z } from "zod";

/** Per-node resource limits. Falls back to engine defaults when omitted. */
export const LimitsSchema = z.object({
  maxRows: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/** Multi-tenant resolution config (e.g. one Mongo schema per institute). */
export const TenancySchema = z.object({
  mode: z.literal("institute"),
  paramName: z.string().min(1),
  allowlist: z.array(z.string().min(1)).min(1),
});

export const DatabaseNodeSchema = z.object({
  engine: z.enum(["mysql", "mongo"]),
  /** Logical reference resolved to real host/creds by the SecretResolver. Never a raw secret. */
  secretRef: z.string().min(1),
  description: z.string().default(""),
  pii: z.boolean().default(false),
  limits: LimitsSchema.optional(),
  tenancy: TenancySchema.optional(),
});

export const ServiceSchema = z.object({
  databases: z.record(z.string(), DatabaseNodeSchema),
});

export const ProjectSchema = z.object({
  services: z.record(z.string(), ServiceSchema),
});

export const RegistrySchema = z.object({
  projects: z.record(z.string(), ProjectSchema),
});

export const ApiKeyEntrySchema = z.object({
  label: z.string().min(1),
  hash: z.string().min(1),
  /** Registry-path prefixes: "project", "project.service", or "project.service.db". */
  scopes: z.array(z.string().min(1)).min(1),
});

export const ApiKeysSchema = z.object({
  api_keys: z.record(z.string(), ApiKeyEntrySchema),
});

export type Limits = z.infer<typeof LimitsSchema>;
export type Tenancy = z.infer<typeof TenancySchema>;
export type DatabaseNode = z.infer<typeof DatabaseNodeSchema>;
export type RegistryConfig = z.infer<typeof RegistrySchema>;
export type ApiKeysConfig = z.infer<typeof ApiKeysSchema>;
export type ApiKeyEntry = z.infer<typeof ApiKeyEntrySchema>;
