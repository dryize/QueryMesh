# QueryMesh

A standalone **[MCP](https://modelcontextprotocol.io) server** that gives AI agents **read-only**, **scope-controlled**, **fully audited** access to production data across many products, services, and databases — through a single uniform `query` tool.

> **Status:** Skeleton / scaffolding. Typechecks and unit tests pass. Not yet production-hardened — see [Roadmap](#roadmap).

- **[WHY.md](WHY.md)** — the motivation: why we built this and what it's for.
- **[HOW_TO.md](HOW_TO.md)** — hands-on guide: install, issue a key, connect a client, run queries.
- **[mcp-data-service-design.md](mcp-data-service-design.md)** — full design rationale.
- **[SPEC.md](SPEC.md)** — implementation specification.

---

## Why this exists

Teams accumulate dozens of databases across products. Giving an AI agent useful access to them usually means one of two bad options: hand it broad credentials (dangerous), or build a bespoke tool per data source (slow, unmaintainable).

QueryMesh is the middle path — **one tool over many sources**, with safety built into the architecture rather than bolted on:

- **One uniform `query` tool** spans MySQL and MongoDB sources. Agents don't learn a new tool per database.
- **Scoped, pre-filtered discovery.** Each agent holds a scoped API key and only ever *sees* the sources it's allowed to reach. It can't enumerate — let alone query — anything outside its scope.
- **Read-only, enforced twice.** Every request passes a query guard (SELECT-only for MySQL; write/JS stages blocked for Mongo), *and* the underlying DB credential is itself read-only. Defense in depth.
- **Every call audited.** Success and denial alike are written to an audit store with a 180-day retention default.
- **Add a source without deploying.** The registry lives in a database — adding a data source is an `INSERT`, not a code change. The server hot-reloads.

---

## How it works

```
┌──────────────┐   Bearer key / OAuth   ┌──────────────────────────────────────┐
│  MCP client  │ ─────────────────────► │            QueryMesh edge            │
│ (Claude, CLI,│                        │  Express + Streamable HTTP + OAuth   │
│  agent, …)   │ ◄───────────────────── │                                      │
└──────────────┘   scoped registry +    └──────────────────┬───────────────────┘
                   query results                            │
                                            per-principal MCP server
                                            (scope-filtered `query` +
                                             `list_sources` tools)
                                                            │
                        ┌───────────────────────────────────┼───────────────────────────────┐
                        │                                    │                               │
                 1. scope check                       2. read-only guard             3. audit every call
                 (app layer)                          (SELECT-only / no write        (success + denied)
                        │                               stages)                             │
                        ▼                                    ▼                               ▼
              ┌───────────────────┐              ┌────────────────────────┐        ┌──────────────────┐
              │  Service database │              │  Connectors (per node) │        │   audit_log      │
              │  (its OWN MySQL): │              │  MySQL   │   MongoDB    │        │  (in service DB) │
              │  registry_nodes   │              └────┬─────┴──────┬───────┘        └──────────────────┘
              │  api_keys         │                   │            │
              │  audit_log        │             read-only creds resolved from
              │  oauth_*          │             the env secret backend (QM_SECRET_*)
              └───────────────────┘                   ▼            ▼
                                              ┌──────────────┐ ┌──────────────┐
                                              │ Product DB A │ │ Product DB B │  … the audited sources
                                              └──────────────┘ └──────────────┘
```

Every `query` call runs the same pipeline: **scope check → resolve node → read-only guard → execute → audit → envelope** (see [`src/tools/query.ts`](src/tools/query.ts)).

### The service database

QueryMesh has its **own MySQL database** — the config service *and* the audit store, kept separate from any data source it fronts. Schema in [`src/store/schema.sql`](src/store/schema.sql):

| Table | Purpose |
|---|---|
| `registry_nodes` | The `Project → Service → Database` registry. Adding a source is an `INSERT`. |
| `api_keys` | Key id → label + scopes + HMAC hash. **The raw key is never stored.** |
| `audit_log` | Every tool call, with a configurable retention (default 180 days). |
| `oauth_*` | OAuth 2.1 clients, codes, access + refresh tokens (for the Claude UI connector flow). |

Source credentials come from the env **secret backend** (`QM_SECRET_*`), never from the config service.

### Scopes

A scope is a dot-delimited registry-path prefix, matched at path boundaries (so `edumix.api` never matches a project literally named `edumix.apikeys` — see [`src/auth/scope.ts`](src/auth/scope.ts)):

| Scope | Grants access to |
|---|---|
| `edumix` | The whole `edumix` project |
| `edumix.api` | The whole `api` service under `edumix` |
| `edumix.eduvid.videocdn` | A single database |

---

## Quick start

Requires **Node 20+** and a **MySQL** instance for the service database.

```bash
npm install
cp .env.example .env        # set QM_DB_*, QM_KEY_PEPPER, QM_SECRET_*

# One-time: create the service database + service user (run as a MySQL admin,
# NOT as the querymesh user). Edit the password in the file to match .env first.
mysql -u root -p < src/store/bootstrap.sql

npm run migrate             # create the tables (assumes the DB + user exist)
npm run seed                # optional: example registry nodes for local dev
npm run issue-key -- --label "daily-summary-agent" --scopes edumix.api,edumix.eduvid.videocdn
npm run dev
```

Then point an MCP client at `POST http://localhost:8080/mcp` with `Authorization: Bearer <key>` (the raw key printed by `issue-key`).

Full walkthrough — connecting Claude, the CLI, and curl; adding sources; reading the audit log — is in **[HOW_TO.md](HOW_TO.md)**.

```bash
npm test          # guard + scope adversarial tests
npm run typecheck
```

---

## Project layout

```
src/
  index.ts              entry: migrate, load config service, start Express edge, retention purge
  http/edge.ts          Express: OAuth router + bearer auth -> per-principal MCP server (Streamable HTTP)
  server.ts             MCP server: injects scoped registry, registers the query + list_sources tools
  store/
    schema.sql          service DB schema (registry_nodes, api_keys, audit_log, oauth_*)
    bootstrap.sql       one-time DB + least-privilege user creation
    db.ts               service MySQL pool + migration runner
    config-store.ts     loads + hot-reloads registry/keys from the service DB
  config/               Zod schemas + SecretResolver (env backend)
  registry/             Project->Service->Database model, scope filtering, safe injection view
  auth/                 HMAC key hashing, key resolution, boundary-aware scope matching
    oauth/              OAuth 2.1 provider (DB-backed) + interactive login page
  connectors/           Connector interface, pool mgmt, MySQL/Mongo impls + read-only guards
    guards/             mysql-guard (single SELECT), mongo-guard (block $out/$merge/JS + allowlist)
  tools/                query tool + shared context
  audit/                buffered logger + MySQL sink (with retention purge)
  cli/                  migrate, seed, issue-key, add-node (interactive)
test/                   guard + scope adversarial tests
```

---

## Configuration

All configuration is via environment variables (loaded from `.env` in dev). See [`.env.example`](.env.example) for the annotated list. Key settings:

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default `8080`). |
| `QM_DB_*` | Connection to QueryMesh's own service database. |
| `QM_KEY_PEPPER` | Server-side pepper for API-key HMAC hashing. **Required, keep stable and secret.** |
| `QM_SECRET_*` | Per-source credentials for the `env` secret backend (JSON blob). |
| `QM_PUBLIC_URL` | Public origin / OAuth issuer. Must be the public HTTPS URL when using the Claude UI connector. |
| `CONFIG_REFRESH_MS` | How often to re-read the registry + keys from the service DB (default `30000`). |
| `AUDIT_RETENTION_DAYS` | Audit-log retention (default `180`). |
| `TRUST_PROXY` | Express `trust proxy` value for correct client IPs behind a reverse proxy. |

---

## Adding a data source

Run the interactive CLI — it prompts for each field, validates against the same Zod schema the server uses, previews the node, upserts it, and prints the `QM_SECRET_*` env var to set:

```bash
npm run add-node
```

Then add the matching `QM_SECRET_*` to the env backend and grant an API-key scope. The config service hot-reloads within `CONFIG_REFRESH_MS`. No code touched, no deploy.

---

## Roadmap

Before production (see [SPEC](SPEC.md) §11):

- [ ] Per-key rate limiting
- [ ] Audit-failure metric
- [ ] `/readyz` reflecting real pool health
- [ ] Integration suite proving writes are refused at both the guard and credential layers
- [ ] Additional secret backends (AWS Secrets Manager, Vault — interface already stubbed)

---

## Security

- Read-only is enforced at **two** layers (query guard **and** the DB credential). Never grant the source credentials anything beyond `SELECT` / read.
- API keys are stored only as HMAC hashes; the raw key is shown once at issuance and cannot be recovered.
- The service database is separate from every audited source. Source credentials live only in the secret backend, never in the config DB.
- **Do not commit real secrets.** `.env` is gitignored. If you fork this repo, scrub any example/leftover credential files (and their git history) before publishing.

Found a vulnerability? Please open a private report rather than a public issue.

---

## Contributing

Contributions welcome. Before opening a PR:

```bash
npm run typecheck
npm test
npm run lint
```

Please keep the read-only and audit guarantees intact — new connectors must ship with a read-only guard and adversarial tests, matching the existing MySQL/Mongo pattern in [`src/connectors/guards/`](src/connectors/guards/).

---

## Disclaimer

This project was developed with heavy use of AI tools. **Claude** and **ChatGPT** were both used extensively to shape and finalize the concept and to develop the implementation. All code and documentation should be reviewed accordingly before production use.

---

## License

[MIT](LICENSE) © [Prabath Perera](https://www.linkedin.com/in/prabath-perera-lk/)
