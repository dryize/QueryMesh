import type { DatabaseNode, RegistryConfig } from "../config/schema.js";
import { isInScope } from "../auth/scope.js";

export interface ResolvedNode {
  path: RegistryPath;
  node: DatabaseNode;
}

export interface RegistryPath {
  project: string;
  service: string;
  db: string;
}

export function pathToString(p: RegistryPath): string {
  return `${p.project}/${p.service}/${p.db}`;
}

/** Agent-facing view of a node — description + tenancy hint, NEVER secretRef/host. */
export interface InjectedNodeView {
  project: string;
  service: string;
  db: string;
  engine: DatabaseNode["engine"];
  description: string;
  tenancyParam?: string;
  tenancyAllowlist?: string[];
}

/** In-memory registry model with scope filtering and safe injection. */
export class Registry {
  constructor(private readonly cfg: RegistryConfig) {}

  resolve(project: string, service: string, db: string): ResolvedNode | undefined {
    const node = this.cfg.projects[project]?.services[service]?.databases[db];
    if (!node) return undefined;
    return { path: { project, service, db }, node };
  }

  /** All nodes flattened, optionally filtered to a set of scopes. */
  *nodes(scopes?: string[]): Generator<ResolvedNode> {
    for (const [project, p] of Object.entries(this.cfg.projects)) {
      for (const [service, s] of Object.entries(p.services)) {
        for (const [db, node] of Object.entries(s.databases)) {
          const path = { project, service, db };
          if (!scopes || isInScope(path, scopes)) yield { path, node };
        }
      }
    }
  }

  /** Agent-facing registry view, pre-filtered to the principal's scopes. */
  toInjectedView(scopes: string[]): InjectedNodeView[] {
    const out: InjectedNodeView[] = [];
    for (const { path, node } of this.nodes(scopes)) {
      out.push({
        ...path,
        engine: node.engine,
        description: node.description,
        ...(node.tenancy
          ? { tenancyParam: node.tenancy.paramName, tenancyAllowlist: node.tenancy.allowlist }
          : {}),
      });
    }
    return out;
  }
}
