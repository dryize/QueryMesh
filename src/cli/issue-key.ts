import "../env.js";
import { randomBytes } from "node:crypto";
import { createServicePool } from "../store/db.js";
import { hashKey } from "../auth/hash.js";

/**
 * Issues a new API key (SPEC O6 — CLI issuance, no automatic rotation).
 *
 *   npm run issue-key -- --label "daily-summary-agent" \
 *       --scopes edumix.api,edumix.eduvid.videocdn
 *
 * Prints the raw key ONCE. Only its HMAC hash is stored; it cannot be recovered.
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const label = args.label;
  const scopes = (args.scopes ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!label || scopes.length === 0) {
    process.stderr.write(
      'Usage: issue-key --label "<label>" --scopes <a.b,c.d.e>\n',
    );
    process.exit(2);
  }

  const keyId = `key_${randomBytes(6).toString("hex")}`;
  const rawKey = `qm_${randomBytes(24).toString("base64url")}`;
  const hash = hashKey(rawKey);

  const pool = createServicePool();
  try {
    await pool.execute(
      "INSERT INTO api_keys (key_id, label, key_hash, scopes_json) VALUES (?,?,?,?)",
      [keyId, label, hash, JSON.stringify(scopes)],
    );
  } finally {
    await pool.end();
  }

  process.stdout.write(
    `\nIssued API key\n  key_id: ${keyId}\n  label:  ${label}\n  scopes: ${scopes.join(", ")}\n\n` +
      `  RAW KEY (shown once — store it now):\n  ${rawKey}\n\n`,
  );
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const val = argv[i + 1];
    if (flag?.startsWith("--") && val != null) out[flag.slice(2)] = val;
  }
  return out;
}

main().catch((err) => {
  process.stderr.write(`Failed to issue key: ${String(err)}\n`);
  process.exit(1);
});
