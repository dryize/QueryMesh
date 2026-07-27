# QueryMesh MCP Data Access Service — Design Doc

## 1. Purpose

An MCP (Model Context Protocol) server that lets an AI agent:
- Compile a **daily summary** across production data sources
- Run **ad hoc read queries** against production data on demand

All access must be **read-only**, **scoped per API key**, and **fully audit-logged**.

## 2. Architecture Overview

```
AI Agent
   │  (holds an API key, receives injected registry scoped to that key)
   ▼
MCP Server
   │  - resolves API key → scope
   │  - builds filtered registry, injects into agent context
   │  - validates every tool call against scope
   │  - enforces read-only at query layer
   │  - writes detailed audit log (separate store)
   ▼
Connection Pool (per project/service/db, read-only creds, replica where available)
   ▼
Production Data Sources (MongoDB / MySQL / etc.)
```

The agent never receives raw connection strings, credentials, or DB internals — only logical `project/service/db` identifiers and the tool interface.

## 3. Registry Model

Hierarchical config: **Project → Service → Database**.

```yaml
projects:
  edumix:
    services:
      api:
        databases:
          api_cluster1:
            engine: mysql
            host: <resolved via secrets manager>
            read_role: <read-only db user>
            description: "Primary API cluster 1"
          api_cluster2:
            engine: mysql
            host: <resolved via secrets manager>
            read_role: <read-only db user>
            description: "Primary API cluster 2"
      eduvid:
        databases:
          videocdn:
            engine: mongo
            host: <resolved via secrets manager>
            read_role: <read-only db role>
            description: "Video CDN delivery data, dedicated schema per institute"
          videocdn_cx:
            engine: mongo
            host: <resolved via secrets manager>
            read_role: <read-only db role>
          edge_analytics:
            engine: mongo
            host: <resolved via secrets manager>
            read_role: <read-only db role>
```

Notes:
- Institutes on MongoDB each have a dedicated schema; the registry/connector layer must resolve an `institute_id` parameter to the correct schema — the agent never supplies a raw DB/schema name directly, only a logical institute identifier validated against an allowlist.
- Adding a new project/service/db is a **config change**, not a code change. Tool definitions stay generic and parameterized by registry path.
- `description` fields are read by the agent (via injected registry) to decide which DB is relevant to a request — treat them as documentation, keep them accurate.

## 4. Access Control (API Keys / Scopes)

Each API key is granted one or more scopes at project, service, or database granularity.

```yaml
api_keys:
  key_abc123:
    label: "daily-summary-agent"
    scopes:
      - edumix.api                    # full service access (all DBs under it)
      - edumix.eduvid.videocdn        # single-DB scoped access
  key_def456:
    label: "eduvid-analytics-bot"
    scopes:
      - edumix.eduvid                 # whole service
```

**Flow on each request:**
1. Resolve API key → scope list.
2. Build a registry subset containing only projects/services/DBs in scope.
3. Inject **only that filtered subset** into the agent's context (full registry injection, but pre-filtered — never inject nodes outside the key's scope; the agent should not be able to enumerate what it can't access).
4. On every tool call, re-validate the requested `project/service/db` path against the resolved scope before executing. Reject with a clear `denied` status if out of scope.

**Enforcement is layered (defense in depth):**
- **App layer**: scope check on every call, as above.
- **DB layer**: underlying DB credentials tied to each registry entry are read-only (and DB/schema-scoped where possible), so even a bypassed app-layer check cannot result in a write or in access outside the credential's own scope.

## 5. Read-Only Enforcement Per Engine

**MySQL**
- Dedicated DB user with `GRANT SELECT` only — no INSERT/UPDATE/DELETE/DDL.
- Reject multi-statement input (disallow `;` except trailing, or parse to confirm a single SELECT).
- Session-level `statement_timeout` / `MAX_EXECUTION_TIME`.
- Enforce a max row limit / require `LIMIT` past a threshold.

**MongoDB**
- Dedicated `read` role, scoped per institute schema/DB — this is the real enforcement boundary (app-layer checks are a second line, not the primary one).
- Only expose `find` / `aggregate`-style read operations as callable tool methods.
- Never allow raw `runCommand` or `eval`.
- Explicitly block `$out` and `$merge` stages in any allowed aggregation pipeline (these can write despite being inside an "aggregate" call).

**Both**
- Prefer read replicas over primaries where available, to isolate agent query load from production write performance.
- Row/time limits enforced at both the query layer and the DB session/role level.

## 6. Tool Surface (MCP Tools)

Kept small and generic — parameterized by registry path rather than one tool per DB:

- `query(project, service, db, query_or_filter)` — validated, read-only, logged
- `daily_summary(project)` or `daily_summary(project, service)` — runs predefined, pre-approved aggregate queries (deterministic, not agent-improvised), merges results across sources (e.g., Mongo + MySQL) into a structured summary for the agent to narrate

Registry discovery tools (`list_projects`, `list_services`, `list_databases`) are **not needed for now** since the full (scoped) registry is injected upfront — revisit if the number of projects grows enough that context size becomes a concern.

## 7. Audit Logging

Every tool call produces a structured log entry, written to a **dedicated audit store separate from the production DBs being audited** (so a compromised/misbehaving agent cannot tamper with its own trail).

| Field | Purpose |
|---|---|
| `timestamp` | when the call occurred |
| `api_key_id` / `label` | who — never log the raw key itself |
| `project` / `service` / `db` | resolved registry path |
| `tool_called` | e.g. `query`, `daily_summary` |
| `query_text` or `filter_params` | exact query/filter sent |
| `row_count_returned` | result size |
| `execution_time_ms` | perf/cost signal |
| `status` | `success` / `denied` / `error` / `timeout` |
| `denial_reason` | populated on scope denials — signal for misconfigured or probing agents |
| `source_ip` / `session_id` | request origin, if applicable |

Additional decisions to make explicit in implementation:
- Log **denials as well as successes** — a spike in scope-denied calls from one key is a strong signal of misconfiguration or misuse.
- Decide a **retention policy** up front.
- For any query touching PII-heavy collections/tables, decide whether to log full query text or a hash/truncated version.

## 8. Open Decisions / Follow-ups for Implementation

- [ ] Finalize registry storage format (YAML/JSON) and where it's loaded from (file, config service, secrets manager for credentials).
- [ ] Define the predefined query set for `daily_summary` per project/service.
- [ ] Confirm row/time limit defaults per engine, with per-DB override support in the registry.
- [ ] Confirm audit log storage target (dedicated DB/table) and retention period.
- [ ] Confirm institute_id → Mongo schema resolution/allowlist mechanism.
