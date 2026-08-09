import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { ConfigStore } from "../store/config-store.js";
import type { ConnectorRegistry } from "../connectors/registry.js";
import type { AuditLogger } from "../audit/audit.js";
import type { Principal } from "../auth/apikey.js";
import type { ToolDeps } from "../tools/context.js";
import type { QueryMeshOAuthProvider } from "../auth/oauth/provider.js";
import { buildLoginHandler } from "../auth/oauth/login.js";
import { buildAdminRouter } from "../admin/router.js";
import { buildMcpServer } from "../server.js";
import { logger } from "../util/logger.js";

/**
 * Express edge for the MCP Streamable HTTP transport + OAuth 2.1.
 *
 * Auth: `requireBearerAuth` validates the token via the OAuth provider, which
 * accepts BOTH an issued OAuth access token (Claude UI connector flow) and a
 * raw QueryMesh API key (CLI/curl). A missing/invalid token yields a 401 with
 * a WWW-Authenticate header pointing at the protected-resource metadata, which
 * is what triggers a client's OAuth discovery + connect.
 *
 * Session lifecycle: POST `initialize` (no session) opens a per-principal MCP
 * server + transport, stored by the generated session id; subsequent POST/GET/
 * DELETE carry `Mcp-Session-Id`. A session is pinned to the key that opened it.
 */
export function buildEdge(
  config: ConfigStore,
  connectors: ConnectorRegistry,
  audit: AuditLogger,
  oauth: QueryMeshOAuthProvider,
  pool: Pool,
  publicUrl: string,
) {
  const app = express();
  const issuerUrl = new URL(publicUrl);

  // Behind a reverse proxy (TLS terminator / LB) the client IP arrives in
  // X-Forwarded-For. Tell Express how many proxy hops to trust so req.ip is the
  // real client — required for the OAuth rate limiter (express-rate-limit) and
  // for accurate audit source_ip. Default: 1 hop; override with TRUST_PROXY
  // ("true", "false", a hop count, or a subnet list) for other topologies.
  app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/readyz", (_req, res) => res.json({ ok: true })); // TODO: reflect pool health

  // Admin portal (server-rendered, cookie-session). Secure cookies when the
  // public origin is https. Mounted before the OAuth/MCP routes; paths are disjoint.
  app.use("/admin", buildAdminRouter(pool, issuerUrl.protocol === "https:"));

  // OAuth endpoints: /.well-known/*, /authorize, /token, /register, /revoke.
  app.use(
    mcpAuthRouter({
      provider: oauth,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl: new URL("/mcp", issuerUrl),
      resourceName: "QueryMesh",
    }),
  );

  // The interactive login form target (the /authorize page POSTs here).
  app.post("/oauth/login", express.urlencoded({ extended: false }), buildLoginHandler(oauth, config));

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL("/mcp", issuerUrl));
  const bearer = requireBearerAuth({ verifier: oauth, resourceMetadataUrl });

  const transports = new Map<string, StreamableHTTPServerTransport>();
  const sessionKey = new Map<string, string>(); // sessionId → owning keyId

  app.post("/mcp", express.json({ limit: "256kb" }), bearer, async (req: Request, res: Response) => {
    const principal = principalFromAuth(req.auth!);
    logger.info(
      {
        event: "authenticated",
        keyId: principal.keyId,
        label: principal.label,
        scopes: principal.scopes,
        clientId: req.auth!.clientId,
        tokenPrefix: (req.auth!.token ?? "").slice(0, 8),
        method: (req.body as { method?: unknown })?.method,
      },
      "mcp request authenticated",
    );
    const sid = req.header("mcp-session-id");
    let transport = sid ? transports.get(sid) : undefined;

    if (transport) {
      if (sessionKey.get(sid!) !== principal.keyId) {
        res.status(403).json({ error: "session_owner_mismatch" });
        return;
      }
    } else {
      if (sid || !isInitializeRequest(req.body)) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "No valid session; send an initialize request first." },
          id: null,
        });
        return;
      }
      const sessionId = randomUUID();
      const deps: ToolDeps = { config, connectors, audit };
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        onsessioninitialized: (id) => {
          transports.set(id, transport!);
          sessionKey.set(id, principal.keyId);
        },
      });
      transport.onclose = () => {
        transports.delete(sessionId);
        sessionKey.delete(sessionId);
      };
      const server = buildMcpServer(deps, principal, {
        sessionId,
        ...(clientIp(req) ? { sourceIp: clientIp(req) } : {}),
      });
      await server.connect(transport);
    }

    await transport.handleRequest(req, res, req.body);
  });

  // GET = server→client SSE stream; DELETE = explicit session teardown.
  const routeToSession = async (req: Request, res: Response) => {
    const principal = principalFromAuth(req.auth!);
    const sid = req.header("mcp-session-id");
    const transport = sid ? transports.get(sid) : undefined;
    if (!transport || sessionKey.get(sid!) !== principal.keyId) {
      res.status(400).json({ error: "unknown_session" });
      return;
    }
    await transport.handleRequest(req, res);
  };
  app.get("/mcp", bearer, routeToSession);
  app.delete("/mcp", bearer, routeToSession);

  return app;
}

function principalFromAuth(auth: AuthInfo): Principal {
  const extra = (auth.extra ?? {}) as { keyId?: unknown; label?: unknown };
  return { keyId: String(extra.keyId ?? ""), label: String(extra.label ?? ""), scopes: auth.scopes };
}

function clientIp(req: Request): string | undefined {
  // With `trust proxy` set, Express resolves the real client into req.ip.
  return req.ip ?? req.socket.remoteAddress ?? undefined;
}

/** Parse TRUST_PROXY into an Express `trust proxy` value. Defaults to 1 hop. */
function parseTrustProxy(v: string | undefined): boolean | number | string {
  if (v === undefined || v === "") return 1;
  if (v === "true") return true;
  if (v === "false") return false;
  const n = Number(v);
  return Number.isInteger(n) ? n : v; // else a subnet/IP list, e.g. "loopback, 10.0.0.0/8"
}
