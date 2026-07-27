import { MongoClient, type Db } from "mongodb";
import type { DatabaseNode } from "../config/schema.js";
import type { SecretResolver } from "../config/secrets.js";
import { pathToString, type RegistryPath } from "../registry/registry.js";
import { guardMongo } from "./guards/mongo-guard.js";
import type { Connector, EffectiveLimits, Operation, QueryResult } from "./connector.js";

/** Read-only MongoDB connector. One client per registry path, created lazily. */
export class MongoConnector implements Connector {
  readonly engine = "mongo" as const;
  private readonly clients = new Map<string, MongoClient>();

  constructor(private readonly secrets: SecretResolver) {}

  async execute(
    path: RegistryPath,
    node: DatabaseNode,
    operation: Operation,
    limits: EffectiveLimits,
  ): Promise<QueryResult> {
    const g = guardMongo(operation, limits.maxRows, node.tenancy);
    const client = await this.client(path, node);

    // Tenant → concrete db. See SPEC O5 for the resolution mechanism.
    const dbName = g.resolvedTenant ?? undefined;
    const db: Db = client.db(dbName);
    const coll = db.collection(g.collection);

    const start = performance.now();
    let rows: unknown[];
    if (g.kind === "find") {
      rows = await coll
        .find(g.filter, { projection: g.projection, maxTimeMS: limits.timeoutMs })
        .limit(g.limit)
        .toArray();
    } else {
      const pipeline = [...g.pipeline, { $limit: g.limit }];
      rows = await coll.aggregate(pipeline, { maxTimeMS: limits.timeoutMs }).toArray();
    }
    const executionTimeMs = Math.round(performance.now() - start);

    const truncated = rows.length >= g.limit;
    return { rows, rowCount: rows.length, truncated, executionTimeMs };
  }

  private async client(path: RegistryPath, node: DatabaseNode): Promise<MongoClient> {
    const key = pathToString(path);
    let client = this.clients.get(key);
    if (!client) {
      const s = await this.secrets.resolve(node.secretRef);
      const uri = `mongodb://${encodeURIComponent(s.user)}:${encodeURIComponent(s.password)}@${s.host}:${s.port}`;
      client = new MongoClient(uri, { readPreference: "secondaryPreferred", maxPoolSize: 5 });
      await client.connect();
      this.clients.set(key, client);
    }
    return client;
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
    this.clients.clear();
  }
}
