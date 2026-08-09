import "./env.js";
import { createSecretResolver } from "./config/secrets.js";
import { createServicePool, migrate } from "./store/db.js";
import { ConfigStore } from "./store/config-store.js";
import { ConnectorRegistry } from "./connectors/registry.js";
import { AuditLogger } from "./audit/audit.js";
import { MysqlAuditSink } from "./audit/mysql-sink.js";
import { QueryMeshOAuthProvider } from "./auth/oauth/provider.js";
import { buildEdge } from "./http/edge.js";

const DAY_MS = 24 * 60 * 60 * 1000;

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8080);
  const secretBackend = process.env.SECRET_BACKEND ?? "db";
  const retentionDays = Number(process.env.AUDIT_RETENTION_DAYS ?? 180);
  const configRefreshMs = Number(process.env.CONFIG_REFRESH_MS ?? 30000);
  // Public origin QueryMesh is reached at (OAuth issuer). Behind a tunnel/LB in
  // prod (https); defaults to the local origin for dev.
  const publicUrl = process.env.QM_PUBLIC_URL ?? `http://localhost:${port}`;
  const tokenTtlMs = Number(process.env.QM_OAUTH_TOKEN_TTL ?? 3600) * 1000;
  const refreshTtlMs = Number(process.env.QM_OAUTH_REFRESH_TTL ?? 2592000) * 1000;

  // QueryMesh's own service DB: config service + audit store.
  const servicePool = createServicePool();
  await migrate(servicePool);

  const config = new ConfigStore(servicePool);
  await config.load(); // fatal if the registry/keys in the DB are invalid
  config.startAutoRefresh(configRefreshMs);

  const secrets = createSecretResolver(secretBackend, servicePool);
  const connectors = new ConnectorRegistry(secrets);

  const auditSink = new MysqlAuditSink(servicePool);
  const audit = new AuditLogger(auditSink);

  const oauth = new QueryMeshOAuthProvider(servicePool, config, tokenTtlMs, refreshTtlMs);

  // Daily housekeeping: audit retention (SPEC O4: 180 days) + expired OAuth tokens.
  const purgeTimer = setInterval(() => {
    void auditSink
      .purgeOlderThan(retentionDays)
      .catch((err) => process.stderr.write(`[audit-purge] ${String(err)}\n`));
    void oauth.purgeExpired().catch((err) => process.stderr.write(`[oauth-purge] ${String(err)}\n`));
  }, DAY_MS);
  purgeTimer.unref();

  const app = buildEdge(config, connectors, audit, oauth, servicePool, publicUrl);
  const httpServer = app.listen(port, () => {
    process.stdout.write(`QueryMesh listening on :${port}\n`);
  });

  const shutdown = async () => {
    clearInterval(purgeTimer);
    httpServer.close();
    config.stop();
    await audit.close();
    await connectors.shutdown();
    await servicePool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${String(err)}\n`);
  process.exit(1);
});
