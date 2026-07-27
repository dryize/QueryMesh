import type { DatabaseNode } from "../config/schema.js";
import type { RegistryPath } from "../registry/registry.js";

/** Effective per-call limits after merging node overrides with engine defaults. */
export interface EffectiveLimits {
  maxRows: number;
  timeoutMs: number;
}

/** Engine-specific operation payload, validated by the connector's guard. */
export type Operation = Record<string, unknown>;

export interface QueryResult {
  rows: unknown[];
  rowCount: number;
  truncated: boolean;
  executionTimeMs: number;
}

/**
 * A connector owns read-only execution against one engine. Implementations MUST:
 *  - run every operation through their guard before touching the pool,
 *  - enforce limits at the query layer (belt) on top of DB creds (braces).
 */
export interface Connector {
  readonly engine: DatabaseNode["engine"];
  execute(
    path: RegistryPath,
    node: DatabaseNode,
    operation: Operation,
    limits: EffectiveLimits,
  ): Promise<QueryResult>;
  /** Close any pools this connector holds. */
  shutdown(): Promise<void>;
}

export const ENGINE_DEFAULTS: Record<DatabaseNode["engine"], EffectiveLimits> = {
  mysql: { maxRows: 5000, timeoutMs: 10000 },
  mongo: { maxRows: 5000, timeoutMs: 10000 },
};

/** Stricter of node override and engine default wins. */
export function effectiveLimits(node: DatabaseNode): EffectiveLimits {
  const d = ENGINE_DEFAULTS[node.engine];
  return {
    maxRows: Math.min(node.limits?.maxRows ?? d.maxRows, d.maxRows),
    timeoutMs: Math.min(node.limits?.timeoutMs ?? d.timeoutMs, d.timeoutMs),
  };
}

/** Thrown by guards on any read-only / limit violation. Surfaces as status "denied". */
export class GuardError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = "GuardError";
  }
}
