import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

/** Connection to QueryMesh's OWN service database (config + audit). */
export function createServicePool(): mysql.Pool {
  return mysql.createPool({
    host: process.env.QM_DB_HOST ?? "127.0.0.1",
    port: Number(process.env.QM_DB_PORT ?? 3306),
    user: process.env.QM_DB_USER ?? "querymesh",
    password: process.env.QM_DB_PASSWORD ?? "",
    database: process.env.QM_DB_NAME ?? "querymesh",
    connectionLimit: 5,
    multipleStatements: true, // needed only to run schema.sql; app queries never use it
  });
}

/** Applies src/store/schema.sql (idempotent — all CREATE TABLE IF NOT EXISTS). */
export async function migrate(pool: mysql.Pool): Promise<void> {
  const schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url));
  const sql = await readFile(schemaPath, "utf8");
  await pool.query(sql);
}
