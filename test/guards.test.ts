import { describe, it, expect } from "vitest";
import { guardMysql } from "../src/connectors/guards/mysql-guard.js";
import { guardMongo } from "../src/connectors/guards/mongo-guard.js";
import { GuardError } from "../src/connectors/connector.js";

describe("guardMysql", () => {
  it("passes a single SELECT and appends a LIMIT", () => {
    const { sql } = guardMysql({ sql: "SELECT id FROM users" }, 100);
    expect(sql).toMatch(/LIMIT 100$/);
  });

  it("keeps an existing LIMIT", () => {
    const { sql } = guardMysql({ sql: "SELECT id FROM users LIMIT 5" }, 100);
    expect(sql).toMatch(/LIMIT 5$/);
  });

  it.each(["DELETE FROM users", "UPDATE users SET x=1", "DROP TABLE users", "INSERT INTO t VALUES(1)"])(
    "rejects write/DDL: %s",
    (sql) => {
      expect(() => guardMysql({ sql }, 100)).toThrow(GuardError);
    },
  );

  it("rejects stacked statements", () => {
    expect(() => guardMysql({ sql: "SELECT 1; DROP TABLE users" }, 100)).toThrow(GuardError);
  });
});

describe("guardMongo", () => {
  it("allows a find and clamps the limit", () => {
    const g = guardMongo({ collection: "c", kind: "find", limit: 9999 }, 100);
    expect(g.limit).toBe(100);
  });

  it("blocks $out in a pipeline", () => {
    expect(() =>
      guardMongo({ collection: "c", kind: "aggregate", pipeline: [{ $out: "evil" }] }, 100),
    ).toThrow(GuardError);
  });

  it("blocks $merge nested in a $facet sub-pipeline", () => {
    expect(() =>
      guardMongo(
        { collection: "c", kind: "aggregate", pipeline: [{ $facet: { a: [{ $merge: "x" }] } }] },
        100,
      ),
    ).toThrow(GuardError);
  });

  it("enforces institute_id allowlist when node is tenant-scoped", () => {
    const tenancy = { mode: "institute" as const, paramName: "institute_id", allowlist: ["inst_101"] };
    expect(() =>
      guardMongo({ collection: "c", kind: "find", institute_id: "inst_999" }, 100, tenancy),
    ).toThrow(GuardError);
    const ok = guardMongo({ collection: "c", kind: "find", institute_id: "inst_101" }, 100, tenancy);
    expect(ok.resolvedTenant).toBe("inst_101");
  });
});
