import { z } from "zod";
import { isInScope } from "../auth/scope.js";
import { effectiveLimits, GuardError } from "../connectors/connector.js";
import { logger } from "../util/logger.js";
import type { AuditRecord } from "../audit/audit.js";
import type { CallContext, ToolDeps } from "./context.js";

export const QueryInputShape = {
  project: z.string(),
  service: z.string(),
  db: z.string(),
  operation: z.record(z.string(), z.unknown()),
};
const QueryInput = z.object(QueryInputShape);

export interface ToolEnvelope {
  status: "success" | "denied" | "error" | "timeout";
  rows?: unknown[];
  rowCount?: number;
  truncated?: boolean;
  executionTimeMs?: number;
  message?: string;
}

/** The `query` tool: scope check -> guard -> execute -> audit -> envelope. */
export async function runQuery(
  deps: ToolDeps,
  ctx: CallContext,
  input: unknown,
): Promise<ToolEnvelope> {
  const args = QueryInput.parse(input);
  const path = { project: args.project, service: args.service, db: args.db };

  const base: AuditRecord = {
    timestamp: new Date().toISOString(),
    keyId: ctx.principal.keyId,
    label: ctx.principal.label,
    ...path,
    tool: "query",
    status: "denied",
    ...(ctx.sourceIp ? { sourceIp: ctx.sourceIp } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
  };

  // Resolve the principal's CURRENT scopes from the live config, keyed by the
  // session's keyId — not the scopes captured when the session was opened. New
  // grants (or a key disable) thus take effect within one config-refresh cycle,
  // without the client re-authorizing or reconnecting.
  const live = deps.config.principalById(ctx.principal.keyId);
  if (!live) {
    logger.warn(
      { event: "key_revoked", keyId: ctx.principal.keyId, label: ctx.principal.label },
      "query denied: key disabled or removed",
    );
    deps.audit.record({ ...base, status: "denied", denialReason: "key_revoked" });
    return { status: "denied", message: "Your key is no longer active." };
  }
  const scopes = live.scopes;

  // 1. App-layer scope enforcement (DB creds are the second line).
  if (!isInScope(path, scopes)) {
    logger.warn(
      {
        event: "scope_denied",
        keyId: ctx.principal.keyId,
        label: live.label,
        requestedPath: path,
        principalScopes: scopes,
      },
      "query denied: requested path not in principal scope",
    );
    deps.audit.record({ ...base, status: "denied", denialReason: "out_of_scope" });
    return { status: "denied", message: "Requested path is not in your scope." };
  }

  // 2. Resolve node.
  const resolved = deps.config.getRegistry().resolve(args.project, args.service, args.db);
  if (!resolved) {
    deps.audit.record({ ...base, status: "denied", denialReason: "unknown_node" });
    return { status: "denied", message: "Unknown project/service/db." };
  }

  const limits = effectiveLimits(resolved.node);
  const connector = deps.connectors.for(resolved.node.engine);
  const queryText = redact(resolved.node.pii, args.operation);

  try {
    const result = await connector.execute(path, resolved.node, args.operation, limits);
    deps.audit.record({
      ...base,
      status: "success",
      queryText,
      rowCount: result.rowCount,
      executionTimeMs: result.executionTimeMs,
    });
    return { status: "success", ...result };
  } catch (err) {
    if (err instanceof GuardError) {
      deps.audit.record({ ...base, status: "denied", denialReason: err.reason, queryText });
      return { status: "denied", message: err.message };
    }
    const timeout = isTimeout(err);
    deps.audit.record({
      ...base,
      status: timeout ? "timeout" : "error",
      queryText,
      denialReason: timeout ? "timeout" : "execution_error",
    });
    return { status: timeout ? "timeout" : "error", message: "Query failed." };
  }
}

function redact(pii: boolean, operation: unknown): string {
  const text = JSON.stringify(operation);
  if (!pii) return text;
  // PII node: store truncated + a stable marker instead of full text (SPEC §8.2).
  return `[pii:${text.length}b] ${text.slice(0, 64)}…`;
}

function isTimeout(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err).toLowerCase();
  return msg.includes("timeout") || msg.includes("maxtimems") || msg.includes("max_execution");
}
