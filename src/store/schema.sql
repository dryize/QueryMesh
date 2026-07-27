-- QueryMesh service database (its OWN MySQL DB — separate from any audited source).
-- Holds the config service (registry + api keys) and the audit store.
-- Apply with: npm run migrate

-- ---------------------------------------------------------------------------
-- Config service: the Project -> Service -> Database registry (flat rows).
-- Adding a data source is an INSERT here, not a code change.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS registry_nodes (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  project      VARCHAR(64)  NOT NULL,
  service      VARCHAR(64)  NOT NULL,
  db_name      VARCHAR(64)  NOT NULL,
  engine       ENUM('mysql','mongo') NOT NULL,
  secret_ref   VARCHAR(255) NOT NULL,          -- resolved to real creds by SecretResolver (env)
  description  TEXT         NOT NULL,
  pii          TINYINT(1)   NOT NULL DEFAULT 0,
  limits_json  JSON         NULL,              -- { maxRows, timeoutMs } — optional override
  tenancy_json JSON         NULL,              -- { mode, paramName, allowlist } — optional
  updated_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_path (project, service, db_name)  -- the logical identity; keeps ON DUPLICATE KEY upserts working
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- Config service: API keys. Only the HMAC hash is stored, never the raw key.
-- Issued via `npm run issue-key`. No automatic rotation.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS api_keys (
  key_id      VARCHAR(64)  NOT NULL,
  label       VARCHAR(128) NOT NULL,
  key_hash    CHAR(64)     NOT NULL,           -- HMAC-SHA256(pepper, rawKey), hex
  scopes_json JSON         NOT NULL,           -- ["edumix.api", "edumix.eduvid.videocdn"]
  disabled    TINYINT(1)   NOT NULL DEFAULT 0,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (key_id),
  UNIQUE KEY uq_key_hash (key_hash)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- Audit store: every tool call (success AND denied). 180-day retention.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ts                DATETIME(3)  NOT NULL,
  key_id            VARCHAR(64)  NOT NULL,
  label             VARCHAR(128) NOT NULL,
  project           VARCHAR(64)  NULL,
  service           VARCHAR(64)  NULL,
  db_name           VARCHAR(64)  NULL,
  tool              VARCHAR(32)  NOT NULL,
  query_text        TEXT         NULL,          -- hashed/truncated for pii nodes
  filter_params     JSON         NULL,
  row_count         INT          NULL,
  execution_time_ms INT          NULL,
  status            ENUM('success','denied','error','timeout') NOT NULL,
  denial_reason     VARCHAR(64)  NULL,
  source_ip         VARCHAR(64)  NULL,
  session_id        VARCHAR(64)  NULL,
  PRIMARY KEY (id),
  KEY idx_ts (ts),
  KEY idx_key (key_id),
  KEY idx_status (status)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------------
-- OAuth 2.1: lets the Claude UI (and other MCP clients) connect via the
-- connector flow. QueryMesh is its own Authorization + Resource Server; the
-- human authorizes by proving they hold a QueryMesh API key, and the issued
-- access token is bound to that key's principal.
-- ---------------------------------------------------------------------------

-- Dynamically-registered OAuth clients (RFC 7591). Full client info as JSON.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id   VARCHAR(64) NOT NULL,
  client_json JSON        NOT NULL,   -- OAuthClientInformationFull
  created_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (client_id)
) ENGINE=InnoDB;

-- One-time authorization codes, bound to the key that authorized them + PKCE.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code           VARCHAR(96) NOT NULL,
  client_id      VARCHAR(64) NOT NULL,
  key_id         VARCHAR(64) NOT NULL,   -- the QueryMesh principal that authorized
  code_challenge VARCHAR(256) NOT NULL,  -- PKCE (S256); the SDK validates the verifier
  redirect_uri   VARCHAR(512) NOT NULL,
  scopes_json    JSON        NOT NULL,
  resource       VARCHAR(512) NULL,
  expires_at     DATETIME    NOT NULL,
  PRIMARY KEY (code)
) ENGINE=InnoDB;

-- Issued access tokens → principal. Opaque tokens, verified on every request.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token       VARCHAR(96) NOT NULL,
  client_id   VARCHAR(64) NOT NULL,
  key_id      VARCHAR(64) NOT NULL,
  label       VARCHAR(128) NOT NULL,
  scopes_json JSON        NOT NULL,
  resource    VARCHAR(512) NULL,
  expires_at  DATETIME    NOT NULL,
  PRIMARY KEY (token),
  KEY idx_tok_expiry (expires_at)
) ENGINE=InnoDB;

-- Refresh tokens (longer-lived). Rotated on every use: exchanging one deletes
-- it and issues a fresh pair, so a leaked refresh token has a short window.
CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token       VARCHAR(96) NOT NULL,
  client_id   VARCHAR(64) NOT NULL,
  key_id      VARCHAR(64) NOT NULL,
  scopes_json JSON        NOT NULL,
  resource    VARCHAR(512) NULL,
  expires_at  DATETIME    NOT NULL,
  PRIMARY KEY (token),
  KEY idx_rt_expiry (expires_at)
) ENGINE=InnoDB;
