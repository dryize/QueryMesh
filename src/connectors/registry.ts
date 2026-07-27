import type { DatabaseNode } from "../config/schema.js";
import type { SecretResolver } from "../config/secrets.js";
import type { Connector } from "./connector.js";
import { MysqlConnector } from "./mysql.js";
import { MongoConnector } from "./mongo.js";

/**
 * Holds one connector instance per engine (each manages its own per-path pools).
 * The single place that maps engine -> connector implementation.
 */
export class ConnectorRegistry {
  private readonly byEngine: Record<DatabaseNode["engine"], Connector>;

  constructor(secrets: SecretResolver) {
    this.byEngine = {
      mysql: new MysqlConnector(secrets),
      mongo: new MongoConnector(secrets),
    };
  }

  for(engine: DatabaseNode["engine"]): Connector {
    return this.byEngine[engine];
  }

  async shutdown(): Promise<void> {
    await Promise.all(Object.values(this.byEngine).map((c) => c.shutdown()));
  }
}
