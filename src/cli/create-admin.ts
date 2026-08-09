import "../env.js";
import { createInterface, type Interface } from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { createServicePool } from "../store/db.js";
import { AdminStore } from "../admin/store.js";
import { passwordProblem } from "../admin/password.js";

/**
 * Bootstrap (or add) an admin portal user from the CLI. Use this once to create
 * the first superadmin — after that, superadmins create users in the portal.
 *
 *   npm run create-admin
 *
 * The created user is NOT flagged must-change-password (you chose the password),
 * unlike users created in the portal.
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
  async ask(label: string): Promise<string> {
    output.write(`${label}: `);
    return (await this.nextLine()).trim();
  }
  async required(label: string): Promise<string> {
    for (;;) {
      const a = await this.ask(label);
      if (a) return a;
      output.write("  (required)\n");
    }
  }
  async choice<T extends string>(label: string, options: readonly T[], def: T): Promise<T> {
    output.write(`${label} (${options.join("/")}) [${def}]: `);
    const a = (await this.nextLine()).trim();
    return (options as readonly string[]).includes(a) ? (a as T) : def;
  }
  close(): void {
    this.rl.close();
  }
}

async function main(): Promise<void> {
  const p = new Prompter(createInterface({ input }));
  const pool = createServicePool();
  try {
    const store = new AdminStore(pool);
    const username = await p.required("Username");
    if (await store.getByUsernameWithHash(username)) {
      output.write(`\nUser "${username}" already exists. Aborting.\n`);
      return;
    }
    let password = "";
    for (;;) {
      password = await p.required("Password (min 10 chars)");
      const problem = passwordProblem(password);
      if (!problem) break;
      output.write(`  ${problem}\n`);
    }
    const role = await p.choice("Role", ["superadmin", "user"] as const, "superadmin");

    const id = await store.createUser(username, password, role);
    // Bootstrap accounts pick their own password — don't force a change.
    await store.setPassword(id, password, false);
    output.write(`\nCreated ${role} "${username}" (id ${id}). Sign in at /admin/login.\n`);
  } finally {
    p.close();
    await pool.end();
  }
}

main().catch((err) => {
  process.stderr.write(`Failed to create admin: ${String(err)}\n`);
  process.exit(1);
});
