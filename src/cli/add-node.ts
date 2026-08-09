import "../env.js";
import { createInterface, type Interface } from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { createServicePool } from "../store/db.js";
import { DatabaseNodeSchema } from "../config/schema.js";

/**
 * A line reader that works for BOTH an interactive TTY and piped/redirected
 * input. (readline/promises' question() hangs on the 2nd call with non-TTY
 * pipes, so we pull lines from the interface's async iterator instead.)
 */
class Prompter {
  private readonly it: AsyncIterator<string>;
  constructor(private readonly rl: Interface) {
    this.it = rl[Symbol.asyncIterator]();
  }
  private async nextLine(): Promise<string> {
    const r = await this.it.next();
    return r.done ? "" : r.value;
  }
  async ask(label: string, def = ""): Promise<string> {
    output.write(`${label}${def ? ` [${def}]` : ""}: `);
    const answer = (await this.nextLine()).trim();
    return answer || def;
  }
  async required(label: string): Promise<string> {
    for (;;) {
      const answer = await this.ask(label);
      if (answer) return answer;
      output.write("  (required)\n");
    }
  }
  async choice<T extends string>(label: string, options: readonly T[]): Promise<T> {
    for (;;) {
      output.write(`${label} (${options.join("/")}): `);
      const answer = (await this.nextLine()).trim();
      if ((options as readonly string[]).includes(answer)) return answer as T;
      output.write(`  (must be one of: ${options.join(", ")})\n`);
    }
  }
  async yesNo(label: string, def: boolean): Promise<boolean> {
    output.write(`${label} [${def ? "Y/n" : "y/N"}]: `);
    const answer = (await this.nextLine()).trim().toLowerCase();
    if (!answer) return def;
    return answer === "y" || answer === "yes";
  }
  async integer(label: string, def: number): Promise<number> {
    for (;;) {
      const raw = await this.ask(label, String(def));
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0) return n;
      output.write("  (positive integer)\n");
    }
  }
  close(): void {
    this.rl.close();
  }
}

/**
 * Interactive CLI to add (or upsert) a registry node.
 *
 *   npm run add-node
 *
 * Prompts for each field, validates the assembled node through the same Zod
 * schema the config service uses, previews it, and upserts into registry_nodes
 * (keyed by the project/service/db unique path). Then collects the source
 * connection credentials and upserts them into node_secrets (keyed by
 * secret_ref) — creds live in the DB, nothing from env.
 */
async function main(): Promise<void> {
  const p = new Prompter(createInterface({ input }));
  try {
    const project = await p.required("Project");
    const service = await p.required("Service");
    const db = await p.required("Database name");
    const engine = await p.choice("Engine", ["mysql", "mongo"]);
    const secretRef = await p.ask("Secret ref", `${project}/${service}/${db}`);
    const description = await p.ask("Description", "");
    const pii = await p.yesNo("Contains PII?", false);

    let limits: { maxRows: number; timeoutMs: number } | undefined;
    if (await p.yesNo("Override default limits (5000 rows / 10000 ms)?", false)) {
      limits = {
        maxRows: await p.integer("  Max rows", 5000),
        timeoutMs: await p.integer("  Timeout (ms)", 10000),
      };
    }

    let tenancy: { mode: "institute"; paramName: string; allowlist: string[] } | undefined;
    if (await p.yesNo("Per-tenant schema (agent supplies the schema name)?", false)) {
      const paramName = await p.ask("  Param name", "institute_id");
      const allowlist = splitList(await p.required("  Allowlist (comma-separated)"));
      tenancy = { mode: "institute", paramName, allowlist };
    }

    // Validate the assembled node exactly as the config service will on load.
    const node = DatabaseNodeSchema.parse({
      engine,
      secretRef,
      description,
      pii,
      ...(limits ? { limits } : {}),
      ...(tenancy ? { tenancy } : {}),
    });

    output.write(
      `\nAbout to upsert registry node:\n${JSON.stringify(
        { project, service, db, ...node },
        null,
        2,
      )}\n\n`,
    );
    if (!(await p.yesNo("Write this to registry_nodes?", true))) {
      output.write("Aborted. Nothing written.\n");
      return;
    }

    // Source connection credentials — stored in node_secrets (keyed by secret_ref).
    // Offer to (re)write them; skip only if you're reusing a secret_ref already set.
    let secret:
      | { host: string; port: number; user: string; password: string; database?: string }
      | undefined;
    if (await p.yesNo(`Set source credentials for secret_ref "${secretRef}"?`, true)) {
      const host = await p.required("  Host");
      const port = await p.integer("  Port", node.engine === "mongo" ? 27017 : 3306);
      const user = await p.required("  User (read-only)");
      const password = await p.required("  Password");
      const database = await p.ask("  Default database/schema", db);
      secret = { host, port, user, password, ...(database ? { database } : {}) };
    }

    const pool = createServicePool();
    try {
      await pool.execute(
        `INSERT INTO registry_nodes
           (project, service, db_name, engine, secret_ref, description, pii, limits_json, tenancy_json)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON DUPLICATE KEY UPDATE
           engine=VALUES(engine), secret_ref=VALUES(secret_ref), description=VALUES(description),
           pii=VALUES(pii), limits_json=VALUES(limits_json), tenancy_json=VALUES(tenancy_json)`,
        [
          project,
          service,
          db,
          node.engine,
          node.secretRef,
          node.description,
          node.pii ? 1 : 0,
          node.limits ? JSON.stringify(node.limits) : null,
          node.tenancy ? JSON.stringify(node.tenancy) : null,
        ],
      );
      if (secret) {
        await pool.execute(
          `INSERT INTO node_secrets (secret_ref, secret_json) VALUES (?,?)
           ON DUPLICATE KEY UPDATE secret_json=VALUES(secret_json)`,
          [secretRef, JSON.stringify(secret)],
        );
      }
    } finally {
      await pool.end();
    }

    output.write(
      `\nSaved ${project}/${service}/${db}.\n` +
        (secret
          ? `Credentials stored in node_secrets for secret_ref "${secretRef}".\n`
          : `No credentials written — ensure node_secrets already has secret_ref "${secretRef}".\n`) +
        `\nThe running server picks up the new node/creds within CONFIG_REFRESH_MS.\n`,
    );
  } finally {
    p.close();
  }
}

function splitList(raw: string): string[] {
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

main().catch((err) => {
  process.stderr.write(`Failed to add node: ${String(err)}\n`);
  process.exit(1);
});
