import type { ApiKeysConfig } from "../config/schema.js";
import { hashKey } from "./hash.js";

/** The authenticated caller, bound to an MCP session at handshake. */
export interface Principal {
  keyId: string;
  label: string;
  scopes: string[];
}

/**
 * Resolves a raw bearer key to a Principal. Compares HMAC hashes only —
 * the raw key never leaves this boundary and is never logged. Built from
 * the api_keys table by the ConfigStore.
 */
export class ApiKeyRegistry {
  private readonly byHash = new Map<string, Principal>();
  private readonly byId = new Map<string, Principal>();

  constructor(cfg: ApiKeysConfig) {
    for (const [keyId, entry] of Object.entries(cfg.api_keys)) {
      const principal: Principal = { keyId, label: entry.label, scopes: entry.scopes };
      this.byHash.set(entry.hash, principal);
      this.byId.set(keyId, principal);
    }
  }

  resolve(rawKey: string): Principal | undefined {
    const found = this.byHash.get(hashKey(rawKey));
    return found ? { ...found } : undefined;
  }

  /** Look up a principal by key id (used to rebind an OAuth token to current scopes). */
  byKeyId(keyId: string): Principal | undefined {
    const found = this.byId.get(keyId);
    return found ? { ...found } : undefined;
  }
}
