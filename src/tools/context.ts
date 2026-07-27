import type { Principal } from "../auth/apikey.js";
import type { Registry } from "../registry/registry.js";
import type { ConnectorRegistry } from "../connectors/registry.js";
import type { AuditLogger } from "../audit/audit.js";

/** Everything a tool handler needs, assembled once per server. */
export interface ToolDeps {
  registry: Registry;
  connectors: ConnectorRegistry;
  audit: AuditLogger;
}

/** Per-request context bound from the authenticated MCP session. */
export interface CallContext {
  principal: Principal;
  sourceIp?: string;
  sessionId?: string;
}
