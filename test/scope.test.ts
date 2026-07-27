import { describe, it, expect } from "vitest";
import { isInScope } from "../src/auth/scope.js";

const p = (project: string, service: string, db: string) => ({ project, service, db });

describe("isInScope", () => {
  it("matches a project-level scope against any db beneath it", () => {
    expect(isInScope(p("edumix", "api", "api_cluster1"), ["edumix"])).toBe(true);
  });

  it("matches a service-level scope", () => {
    expect(isInScope(p("edumix", "api", "api_cluster2"), ["edumix.api"])).toBe(true);
  });

  it("matches an exact db-level scope", () => {
    expect(isInScope(p("edumix", "eduvid", "videocdn"), ["edumix.eduvid.videocdn"])).toBe(true);
  });

  it("rejects an out-of-scope service", () => {
    expect(isInScope(p("edumix", "eduvid", "videocdn"), ["edumix.api"])).toBe(false);
  });

  it("is boundary-aware, not raw string prefix", () => {
    // scope "edumix.api" must NOT match a service literally named "apikeys"
    expect(isInScope(p("edumix", "apikeys", "x"), ["edumix.api"])).toBe(false);
  });
});
