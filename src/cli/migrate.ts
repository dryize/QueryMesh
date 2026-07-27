import "../env.js";
import { createServicePool, migrate } from "../store/db.js";

/** Applies the QueryMesh service schema. Idempotent. */
async function main(): Promise<void> {
  const pool = createServicePool();
  try {
    await migrate(pool);
    process.stdout.write("QueryMesh schema applied.\n");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  process.stderr.write(`Migration failed: ${String(err)}\n`);
  process.exit(1);
});
