export type AuditStatus = "success" | "denied" | "error" | "timeout";

export interface AuditRecord {
  timestamp: string; // ISO-8601 UTC
  keyId: string;
  label: string;
  project?: string;
  service?: string;
  db?: string;
  tool: "query" | "daily_summary";
  queryText?: string; // hashed/truncated for pii nodes — see SPEC §8.2
  filterParams?: unknown;
  rowCount?: number;
  executionTimeMs?: number;
  status: AuditStatus;
  denialReason?: string;
  sourceIp?: string;
  sessionId?: string;
}

/** Sink to a store SEPARATE from any audited production DB (SPEC §8). */
export interface AuditSink {
  write(record: AuditRecord): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Buffered audit logger. Records EVERY tool call (success + denied).
 * A sink failure must not silently drop — falls back to stderr + a metric.
 */
export class AuditLogger {
  private buffer: AuditRecord[] = [];
  private timer: NodeJS.Timeout;

  constructor(
    private readonly sink: AuditSink,
    private readonly flushMs = 2000,
  ) {
    this.timer = setInterval(() => void this.flush(), this.flushMs);
    this.timer.unref();
  }

  record(r: AuditRecord): void {
    this.buffer.push(r);
  }

  async flush(): Promise<void> {
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    try {
      for (const r of batch) await this.sink.write(r);
      await this.sink.flush();
    } catch (err) {
      // TODO: increment querymesh_audit_write_failures_total
      process.stderr.write(`[audit-fallback] ${JSON.stringify({ err: String(err), batch })}\n`);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}

/** Dev sink: newline-delimited JSON to stdout. Replace with a DB sink (SPEC O4). */
export class StdoutAuditSink implements AuditSink {
  async write(record: AuditRecord): Promise<void> {
    process.stdout.write(JSON.stringify(record) + "\n");
  }
  async flush(): Promise<void> {}
}
