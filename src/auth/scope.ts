import type { RegistryPath } from "../registry/registry.js";

/**
 * Scopes are dot-delimited registry-path prefixes:
 *   "edumix"                 -> whole project
 *   "edumix.api"             -> whole service
 *   "edumix.eduvid.videocdn" -> single db
 *
 * Matching is BOUNDARY-aware, not raw string prefix: "edumix.api" must not
 * match a project literally named "edumix.apikeys".
 */
export function isInScope(path: RegistryPath, scopes: string[]): boolean {
  const segments = [path.project, path.service, path.db];
  return scopes.some((scope) => {
    const scopeSegs = scope.split(".");
    if (scopeSegs.length > segments.length) return false;
    return scopeSegs.every((seg, i) => seg === segments[i]);
  });
}
