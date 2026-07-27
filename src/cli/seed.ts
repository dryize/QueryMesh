import "../env.js";
import { createServicePool } from "../store/db.js";

/**
 * Seeds a couple of example registry nodes for local dev. Idempotent (upsert).
 * Real registry entries are managed directly in the config service (registry_nodes).
 */
async function main(): Promise<void> {
  const pool = createServicePool();
  const rows: Array<[string, string, string, "mysql" | "mongo", string, string, number, string | null, string | null]> = [
    ["edumix", "api", "api_cluster1", "mysql", "edumix/api/api_cluster1", "Primary API cluster 1 (users, enrollments)", 0, JSON.stringify({ maxRows: 5000, timeoutMs: 10000 }), null],
    ["edumix", "api", "api_cluster2", "mysql", "edumix/api/api_cluster2", "Primary API cluster 2 (billing, payments)", 1, null, null],
    ["edumix", "eduvid", "videocdn", "mongo", "edumix/eduvid/videocdn", "Video CDN delivery data, dedicated schema per institute", 0, null, JSON.stringify({ mode: "institute", paramName: "institute_id", allowlist: ["inst_101", "inst_102", "inst_103"] })],
  ];
  try {
    for (const r of rows) {
      await pool.execute(
        `INSERT INTO registry_nodes
           (project, service, db_name, engine, secret_ref, description, pii, limits_json, tenancy_json)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON DUPLICATE KEY UPDATE
           engine=VALUES(engine), secret_ref=VALUES(secret_ref), description=VALUES(description),
           pii=VALUES(pii), limits_json=VALUES(limits_json), tenancy_json=VALUES(tenancy_json)`,
        r,
      );
    }
    process.stdout.write(`Seeded ${rows.length} registry nodes.\n`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  process.stderr.write(`Seed failed: ${String(err)}\n`);
  process.exit(1);
});
