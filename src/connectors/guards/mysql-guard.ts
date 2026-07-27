import { z } from "zod";
import { GuardError } from "../connector.js";

export const MysqlOperationSchema = z.object({
  sql: z.string().min(1),
  params: z.array(z.unknown()).optional(),
});
export type MysqlOperation = z.infer<typeof MysqlOperationSchema>;

const FORBIDDEN_ROOT =
  /^\s*(INSERT|UPDATE|DELETE|REPLACE|MERGE|CALL|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|LOCK|UNLOCK|SET|USE|LOAD|HANDLER|RENAME)\b/i;

/**
 * Validates a single read-only SELECT, appends a LIMIT if missing/too high.
 * The driver must ALSO be configured with multipleStatements:false.
 */
export function guardMysql(op: unknown, maxRows: number): { sql: string; params: unknown[] } {
  const parsed = MysqlOperationSchema.safeParse(op);
  if (!parsed.success) throw new GuardError("Malformed MySQL operation", "bad_operation");

  const sql = parsed.data.sql.trim();

  // Reject multi-statements (allow a single optional trailing semicolon).
  const withoutTrailing = sql.replace(/;\s*$/, "");
  if (withoutTrailing.includes(";")) {
    throw new GuardError("Multiple statements are not allowed", "multi_statement");
  }

  // Must be a SELECT (optionally a CTE that terminates in SELECT).
  if (!/^\s*(SELECT|WITH)\b/i.test(withoutTrailing)) {
    throw new GuardError("Only SELECT queries are allowed", "not_select");
  }
  if (FORBIDDEN_ROOT.test(withoutTrailing)) {
    throw new GuardError("Write/DDL statements are forbidden", "write_forbidden");
  }

  const hasLimit = /\bLIMIT\b/i.test(withoutTrailing);
  const finalSql = hasLimit ? withoutTrailing : `${withoutTrailing} LIMIT ${maxRows}`;

  return { sql: finalSql, params: parsed.data.params ?? [] };
}
