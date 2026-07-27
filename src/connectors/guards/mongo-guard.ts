import { z } from "zod";
import { GuardError } from "../connector.js";
import type { Tenancy } from "../../config/schema.js";

export const MongoOperationSchema = z.object({
  collection: z.string().min(1),
  kind: z.enum(["find", "aggregate"]),
  filter: z.record(z.string(), z.unknown()).optional(),
  projection: z.record(z.string(), z.unknown()).optional(),
  pipeline: z.array(z.record(z.string(), z.unknown())).optional(),
  limit: z.number().int().positive().optional(),
  institute_id: z.string().optional(),
});
export type MongoOperation = z.infer<typeof MongoOperationSchema>;

/** Stages that write, or execute arbitrary JS — never allowed. */
const FORBIDDEN_STAGES = new Set(["$out", "$merge", "$function", "$where", "$accumulator"]);
/** Stages that nest sub-pipelines we must recurse into. */
const NESTED_STAGE_KEYS = ["$lookup", "$facet", "$unionWith"];

function assertPipelineReadOnly(pipeline: Record<string, unknown>[]): void {
  for (const stage of pipeline) {
    for (const key of Object.keys(stage)) {
      if (FORBIDDEN_STAGES.has(key)) {
        throw new GuardError(`Stage ${key} is forbidden`, "write_stage");
      }
    }
    // Recurse into known sub-pipeline carriers ($lookup.pipeline, $facet.<name>, $unionWith.pipeline).
    for (const nk of NESTED_STAGE_KEYS) {
      const inner = (stage as Record<string, unknown>)[nk];
      collectNested(inner).forEach(assertPipelineReadOnly);
    }
  }
}

function collectNested(inner: unknown): Record<string, unknown>[][] {
  if (!inner || typeof inner !== "object") return [];
  const out: Record<string, unknown>[][] = [];
  const obj = inner as Record<string, unknown>;
  if (Array.isArray(obj["pipeline"])) out.push(obj["pipeline"] as Record<string, unknown>[]);
  for (const v of Object.values(obj)) {
    if (Array.isArray(v) && v.every((x) => x && typeof x === "object")) {
      out.push(v as Record<string, unknown>[]);
    }
  }
  return out;
}

export interface GuardedMongo {
  collection: string;
  kind: "find" | "aggregate";
  filter: Record<string, unknown>;
  projection?: Record<string, unknown>;
  pipeline: Record<string, unknown>[];
  limit: number;
  /** Concrete schema/db resolved from institute_id, when the node is tenant-scoped. */
  resolvedTenant?: string;
}

export function guardMongo(op: unknown, maxRows: number, tenancy?: Tenancy): GuardedMongo {
  const parsed = MongoOperationSchema.safeParse(op);
  if (!parsed.success) throw new GuardError("Malformed Mongo operation", "bad_operation");
  const o = parsed.data;

  if (o.kind === "aggregate") {
    assertPipelineReadOnly(o.pipeline ?? []);
  }

  let resolvedTenant: string | undefined;
  if (tenancy) {
    const val = o.institute_id;
    if (!val) throw new GuardError(`Missing ${tenancy.paramName}`, "missing_tenant");
    if (!tenancy.allowlist.includes(val)) {
      throw new GuardError(`${tenancy.paramName} not permitted`, "tenant_denied");
    }
    resolvedTenant = val; // maps to concrete schema/db in the connector (see SPEC O5)
  }

  return {
    collection: o.collection,
    kind: o.kind,
    filter: o.filter ?? {},
    ...(o.projection ? { projection: o.projection } : {}),
    pipeline: o.pipeline ?? [],
    limit: Math.min(o.limit ?? maxRows, maxRows),
    ...(resolvedTenant ? { resolvedTenant } : {}),
  };
}
