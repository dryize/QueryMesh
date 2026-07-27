import mysql from "mysql2/promise";
import type { DatabaseNode } from "../config/schema.js";
import type { SecretResolver } from "../config/secrets.js";
import { pathToString, type RegistryPath } from "../registry/registry.js";
import { guardMysql } from "./guards/mysql-guard.js";
import type { Connector, EffectiveLimits, Operation, QueryResult } from "./connector.js";

/** Read-only MySQL connector. One pool per registry path, created lazily. */
export class MysqlConnector implements Connector {
  readonly engine = "mysql" as const;
  private readonly pools = new Map<string, mysql.Pool>();

  constructor(private readonly secrets: SecretResolver) {}

  async execute(
    path: RegistryPath,
    node: DatabaseNode,
    operation: Operation,
    limits: EffectiveLimits,
  ): Promise<QueryResult> {
    const { sql, params } = guardMysql(operation, limits.maxRows);
    const pool = await this.pool(path, node);

    const start = performance.now();
    // MAX_EXECUTION_TIME hint bounds runtime at the server; pool has multipleStatements:false.
    const hinted = sql.replace(/^\s*SELECT/i, `SELECT /*+ MAX_EXECUTION_TIME(${limits.timeoutMs}) */`);
    const [rows] = await pool.query({ sql: hinted, values: params, timeout: limits.timeoutMs });
    const executionTimeMs = Math.round(performance.now() - start);

    const arr = Array.isArray(rows) ? (rows as unknown[]) : [];
    const truncated = arr.length >= limits.maxRows;
    return { rows: arr, rowCount: arr.length, truncated, executionTimeMs };
  }

  private async pool(path: RegistryPath, node: DatabaseNode): Promise<mysql.Pool> {
    const key = pathToString(path);
    let pool = this.pools.get(key);
    if (!pool) {
      const s = await this.secrets.resolve(node.secretRef);
      pool = mysql.createPool({
        host: s.host,
        port: s.port,
        user: s.user,
        password: s.password,
        database: s.database,
        connectionLimit: 5,
        multipleStatements: false, // hard stop on stacked statements
        namedPlaceholders: false,
      });
      this.pools.set(key, pool);
    }
    return pool;
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.pools.values()].map((p) => p.end()));
    this.pools.clear();
  }
}
