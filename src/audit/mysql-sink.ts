import type { Pool } from "mysql2/promise";
import type { AuditRecord, AuditSink } from "./audit.js";

/** Writes audit records to QueryMesh's own MySQL audit_log table (SPEC §8, O4). */
export class MysqlAuditSink implements AuditSink {
  constructor(private readonly pool: Pool) {}

  async write(r: AuditRecord): Promise<void> {
    await this.pool.execute(
      `INSERT INTO audit_log
        (ts, key_id, label, project, service, db_name, tool, query_text, filter_params,
         row_count, execution_time_ms, status, denial_reason, source_ip, session_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        new Date(r.timestamp),
        r.keyId,
        r.label,
        r.project ?? null,
        r.service ?? null,
        r.db ?? null,
        r.tool,
        r.queryText ?? null,
        r.filterParams != null ? JSON.stringify(r.filterParams) : null,
        r.rowCount ?? null,
        r.executionTimeMs ?? null,
        r.status,
        r.denialReason ?? null,
        r.sourceIp ?? null,
        r.sessionId ?? null,
      ],
    );
  }

  async flush(): Promise<void> {
    // Rows are inserted eagerly; nothing buffered at the sink level.
  }

  /** Retention: delete rows older than the window (default 180 days, SPEC O4). */
  async purgeOlderThan(days: number): Promise<number> {
    const [res] = await this.pool.execute(
      "DELETE FROM audit_log WHERE ts < (NOW() - INTERVAL ? DAY)",
      [days],
    );
    return (res as { affectedRows?: number }).affectedRows ?? 0;
  }
}
