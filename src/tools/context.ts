import type { Principal } from "../auth/apikey.js";
import type { ConfigStore } from "../store/config-store.js";
import type { ConnectorRegistry } from "../connectors/registry.js";
import type { AuditLogger } from "../audit/audit.js";

/**
 * Everything a tool handler needs. Holds the ConfigStore (not a Registry
 * snapshot) so tools read the live, hot-reloaded registry and key scopes on
 * every call — new grants apply mid-session without a reconnect.
 */
export interface ToolDeps {
  config: ConfigStore;
  connectors: ConnectorRegistry;
  audit: AuditLogger;
}

/** Per-request context bound from the authenticated MCP session. */
export interface CallContext {
  principal: Principal;
  sourceIp?: string;
  sessionId?: string;
}
