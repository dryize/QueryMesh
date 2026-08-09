import { randomBytes } from "node:crypto";
import type { Response } from "express";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { ConfigStore } from "../../store/config-store.js";
import type { Principal } from "../apikey.js";
import { logger } from "../../util/logger.js";
import { renderLoginPage } from "./login.js";

const CODE_TTL_MS = 5 * 60 * 1000;
const rand = (prefix: string, bytes = 32) => `${prefix}_${randomBytes(bytes).toString("base64url")}`;

/**
 * Coerce a scopes_json column into a string[] regardless of whether the driver
 * returns it parsed (array), as a JSON string, or as a space-delimited string.
 * Guards against silent scope mismatches from JSON-column handling differences.
 */
function toScopes(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((s): s is string => typeof s === "string");
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === "string");
    } catch {
      /* not JSON — fall through to space-split */
    }
    return v.split(/\s+/).filter(Boolean);
  }
  return [];
}

/**
 * QueryMesh as its own OAuth 2.1 Authorization + Resource Server.
 *
 * The `/authorize` step renders a page where the user pastes a QueryMesh API
 * key; on submit (see login.ts) we mint a one-time code bound to that key's
 * principal. The SDK's token handler validates PKCE and calls back here to
 * exchange the code for an access token, which is stored mapped to the key.
 *
 * `verifyAccessToken` accepts BOTH our opaque OAuth tokens and a raw QueryMesh
 * API key, so CLI/curl (raw key) and the UI (OAuth) share one auth path.
 */
export class QueryMeshOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(
    private readonly pool: Pool,
    private readonly config: ConfigStore,
    private readonly tokenTtlMs: number,
    private readonly refreshTtlMs: number,
  ) {
    this.clientsStore = new DbClientsStore(pool);
  }

  /** Render the login page; the form POSTs to /oauth/login which issues the code. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(
      renderLoginPage({
        clientId: client.client_id,
        clientName: client.client_name ?? client.client_id,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        state: params.state ?? "",
        scopes: params.scopes ?? [],
        resource: params.resource?.href ?? "",
      }),
    );
  }

  /** Called by /oauth/login after the API key is validated: persist a one-time code. */
  async createAuthorizationCode(input: {
    clientId: string;
    keyId: string;
    codeChallenge: string;
    redirectUri: string;
    scopes: string[];
    resource: string;
  }): Promise<string> {
    const code = rand("qmc");
    await this.pool.execute(
      `INSERT INTO oauth_codes (code, client_id, key_id, code_challenge, redirect_uri, scopes_json, resource, expires_at)
       VALUES (?,?,?,?,?,?,?, (NOW() + INTERVAL ? SECOND))`,
      [
        code,
        input.clientId,
        input.keyId,
        input.codeChallenge,
        input.redirectUri,
        JSON.stringify(input.scopes),
        input.resource || null,
        Math.floor(CODE_TTL_MS / 1000),
      ],
    );
    return code;
  }

  /** SDK uses this to validate PKCE (compares against the verifier itself). */
  async challengeForAuthorizationCode(_client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const row = await this.loadCode(authorizationCode);
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<OAuthTokens> {
    const row = await this.loadCode(authorizationCode);
    if (row.client_id !== client.client_id) throw new InvalidGrantError("Code was issued to another client");

    // One-time use: consume the code now.
    await this.pool.execute("DELETE FROM oauth_codes WHERE code = ?", [authorizationCode]);

    // Bind the token to the authorizing key's *current* principal (label + scopes).
    const principal = this.config.principalById(row.key_id);
    if (!principal) throw new InvalidGrantError("Authorizing key no longer exists");

    return this.issueTokens(client.client_id, principal, row.resource, principal.scopes);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const [rows] = await this.pool.query<RefreshRow[]>(
      "SELECT client_id, key_id, resource, expires_at FROM oauth_refresh_tokens WHERE token = ?",
      [refreshToken],
    );
    const row = rows[0];
    if (!row) throw new InvalidGrantError("Invalid refresh token");
    if (row.client_id !== client.client_id) throw new InvalidGrantError("Refresh token issued to another client");

    // Rotate: consume the presented refresh token regardless of outcome below.
    await this.pool.execute("DELETE FROM oauth_refresh_tokens WHERE token = ?", [refreshToken]);
    if (new Date(row.expires_at).getTime() <= Date.now()) throw new InvalidGrantError("Refresh token expired");

    const principal = this.config.principalById(row.key_id);
    if (!principal) throw new InvalidGrantError("Key no longer exists");

    // A refresh may narrow scopes but never widen beyond the key's authority.
    const granted =
      scopes && scopes.length ? principal.scopes.filter((s) => scopes.includes(s)) : principal.scopes;
    return this.issueTokens(client.client_id, principal, resource?.href ?? row.resource, granted);
  }

  /** Revokes an access or refresh token (either table). */
  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.pool.execute("DELETE FROM oauth_tokens WHERE token = ?", [request.token]);
    await this.pool.execute("DELETE FROM oauth_refresh_tokens WHERE token = ?", [request.token]);
  }

  /** Housekeeping: drop expired codes/access/refresh tokens. Run periodically. */
  async purgeExpired(): Promise<void> {
    await this.pool.execute("DELETE FROM oauth_codes WHERE expires_at <= NOW()");
    await this.pool.execute("DELETE FROM oauth_tokens WHERE expires_at <= NOW()");
    await this.pool.execute("DELETE FROM oauth_refresh_tokens WHERE expires_at <= NOW()");
  }

  /** Issues a fresh access+refresh pair bound to the principal's current scopes. */
  private async issueTokens(
    clientId: string,
    principal: Principal,
    resource: string | null,
    scopes: string[],
  ): Promise<OAuthTokens> {
    const accessToken = rand("qmt");
    const refreshToken = rand("qmr");
    const accessTtl = Math.floor(this.tokenTtlMs / 1000);
    const refreshTtl = Math.floor(this.refreshTtlMs / 1000);
    const scopesJson = JSON.stringify(scopes);

    await this.pool.execute(
      `INSERT INTO oauth_tokens (token, client_id, key_id, label, scopes_json, resource, expires_at)
       VALUES (?,?,?,?,?,?, (NOW() + INTERVAL ? SECOND))`,
      [accessToken, clientId, principal.keyId, principal.label, scopesJson, resource, accessTtl],
    );
    await this.pool.execute(
      `INSERT INTO oauth_refresh_tokens (token, client_id, key_id, scopes_json, resource, expires_at)
       VALUES (?,?,?,?,?, (NOW() + INTERVAL ? SECOND))`,
      [refreshToken, clientId, principal.keyId, scopesJson, resource, refreshTtl],
    );

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  /** Accepts an opaque OAuth token OR a raw QueryMesh API key. */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const [rows] = await this.pool.query<OAuthTokenRow[]>(
      "SELECT client_id, key_id, label, scopes_json, resource, expires_at FROM oauth_tokens WHERE token = ?",
      [token],
    );
    const row = rows[0];
    if (row) {
      if (new Date(row.expires_at).getTime() <= Date.now()) throw new InvalidTokenError("Token expired");
      // Resolve the key's CURRENT principal (scopes + label) rather than the
      // snapshot baked into the token at issue time. This means scope grants (and
      // key disable/removal) take effect within one config-refresh interval —
      // no re-authorization needed. If the key is gone/disabled, the token dies.
      const principal = this.config.principalById(row.key_id);
      if (!principal) throw new InvalidTokenError("Authorizing key disabled or removed");
      logger.info(
        {
          event: "verify_token",
          kind: "oauth",
          keyId: row.key_id,
          scopes: principal.scopes,
          tokenScopes: toScopes(row.scopes_json),
          tokenPrefix: token.slice(0, 8),
        },
        "oauth access token verified",
      );
      return {
        token,
        clientId: row.client_id,
        scopes: principal.scopes,
        expiresAt: Math.floor(new Date(row.expires_at).getTime() / 1000),
        extra: { keyId: principal.keyId, label: principal.label },
      };
    }

    // Fall back to a raw API key (CLI/curl path).
    const principal = this.config.resolveKey(token);
    if (principal) {
      logger.info(
        { event: "verify_token", kind: "raw_key", keyId: principal.keyId, scopes: principal.scopes },
        "raw api key verified",
      );
      return {
        token,
        clientId: "raw-api-key",
        scopes: principal.scopes,
        extra: { keyId: principal.keyId, label: principal.label },
      };
    }
    logger.warn({ event: "verify_token_failed", tokenPrefix: token.slice(0, 8) }, "unknown or invalid token");
    throw new InvalidTokenError("Unknown or invalid token");
  }

  private async loadCode(code: string): Promise<OAuthCodeRow> {
    const [rows] = await this.pool.query<OAuthCodeRow[]>(
      "SELECT client_id, key_id, code_challenge, redirect_uri, scopes_json, resource, expires_at FROM oauth_codes WHERE code = ?",
      [code],
    );
    const row = rows[0];
    if (!row) throw new InvalidGrantError("Invalid or expired authorization code");
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await this.pool.execute("DELETE FROM oauth_codes WHERE code = ?", [code]);
      throw new InvalidGrantError("Authorization code expired");
    }
    return row;
  }
}

/** Dynamic Client Registration store backed by oauth_clients. */
class DbClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly pool: Pool) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const [rows] = await this.pool.query<ClientRow[]>(
      "SELECT client_json FROM oauth_clients WHERE client_id = ?",
      [clientId],
    );
    return rows[0] ? (rows[0].client_json as OAuthClientInformationFull) : undefined;
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): Promise<OAuthClientInformationFull> {
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: rand("qmcli", 16),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    await this.pool.execute("INSERT INTO oauth_clients (client_id, client_json) VALUES (?,?)", [
      full.client_id,
      JSON.stringify(full),
    ]);
    return full;
  }
}

interface OAuthCodeRow extends RowDataPacket {
  client_id: string;
  key_id: string;
  code_challenge: string;
  redirect_uri: string;
  scopes_json: unknown;
  resource: string | null;
  expires_at: string;
}
interface OAuthTokenRow extends RowDataPacket {
  client_id: string;
  key_id: string;
  label: string;
  scopes_json: unknown;
  resource: string | null;
  expires_at: string;
}
interface RefreshRow extends RowDataPacket {
  client_id: string;
  key_id: string;
  resource: string | null;
  expires_at: string;
}
interface ClientRow extends RowDataPacket {
  client_json: unknown;
}
