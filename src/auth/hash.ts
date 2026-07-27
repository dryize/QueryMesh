import { createHmac } from "node:crypto";

/**
 * Deterministic key hash used both when issuing (CLI) and verifying (auth).
 * HMAC-SHA256 with a server-side pepper allows O(1) lookup by hash while
 * keeping raw keys unrecoverable from the DB. The pepper lives only in env.
 */
export function hashKey(rawKey: string): string {
  const pepper = process.env.QM_KEY_PEPPER;
  if (!pepper) throw new Error("QM_KEY_PEPPER is not set");
  return createHmac("sha256", pepper).update(rawKey).digest("hex");
}
