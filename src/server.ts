import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Principal } from "./auth/apikey.js";
import type { ToolDeps, CallContext } from "./tools/context.js";
import { QueryInputShape, runQuery } from "./tools/query.js";

/**
 * Builds an MCP server for ONE authenticated principal.
 *  - the scoped registry is exposed as a resource AND a `list_sources` tool, and
 *    the valid paths are embedded in the `query` tool description (many clients
 *    do not auto-load resources, so the model must be able to see paths directly),
 *  - the query tool re-validates scope on every call regardless of what was shown.
 */
export function buildMcpServer(
  deps: ToolDeps,
  principal: Principal,
  session: { sourceIp?: string; sessionId?: string },
): McpServer {
  const server = new McpServer({ name: "querymesh", version: "0.1.0" });

  const ctx: CallContext = {
    principal,
    ...(session.sourceIp ? { sourceIp: session.sourceIp } : {}),
    ...(session.sessionId ? { sessionId: session.sessionId } : {}),
  };

  // The pre-filtered registry for this principal — computed once per connection.
  const sources = deps.registry.toInjectedView(principal.scopes);

  // Expose it as a resource too (for clients that do load resources).
  server.registerResource(
    "registry",
    "querymesh://registry",
    { title: "Accessible data sources", mimeType: "application/json" },
    async () => ({
      contents: [{ uri: "querymesh://registry", text: JSON.stringify(sources, null, 2) }],
    }),
  );

  // Discovery tool — always visible to the model, unlike a resource.
  server.registerTool(
    "list_sources",
    {
      title: "List queryable data sources",
      description:
        "List the data sources you can query. Returns the exact project, service, and db values " +
        "to pass to `query`, plus each source's engine and description. Call this first if you are " +
        "unsure of the correct project/service/db.",
      inputSchema: {},
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(sources, null, 2) }] }),
  );

  server.registerTool(
    "query",
    {
      title: "Run a read-only query",
      description:
        "Execute a validated, read-only query against one project/service/db you are scoped for. " +
        "The `project`, `service`, and `db` must EXACTLY match one of the sources below " +
        "(case-sensitive) — do not invent values or use a table/db name as the project. " +
        "For MySQL, `operation` is `{ sql }` (a single SELECT; SHOW/DESCRIBE are rejected — " +
        "use information_schema). For Mongo, `{ collection, kind, filter|pipeline, limit, institute_id? }`.\n\n" +
        "Available sources:\n" +
        (sources.length
          ? sources
              .map(
                (s) =>
                  `- project=${s.project} service=${s.service} db=${s.db} (${s.engine})` +
                  (s.description ? ` — ${s.description}` : ""),
              )
              .join("\n")
          : "(none in your scope)"),
      inputSchema: QueryInputShape,
    },
    async (args) => {
      const result = await runQuery(deps, ctx, args);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  return server;
}
