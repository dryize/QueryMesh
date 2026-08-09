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
-- Source credentials, resolved by secret_ref. Holds the real connection creds
-- for each data source IN THE DATABASE (no env vars). A node's secret_ref may
-- be shared by several nodes. Resolved by DbSecretResolver at pool creation.
-- NOTE: creds are stored as-is; protect this table with DB-level access control
-- (least-privilege grant) — the querymesh app user is the only reader.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS node_secrets (
  secret_ref  VARCHAR(255) NOT NULL,
  secret_json JSON         NOT NULL,   -- { host, port, user, password, database? }
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (secret_ref)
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
  user_id     BIGINT UNSIGNED NULL,            -- owning admin_users.id (NULL = service key)
  disabled    TINYINT(1)   NOT NULL DEFAULT 0,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (key_id),
  UNIQUE KEY uq_key_hash (key_hash),
  KEY idx_ak_user (user_id)
) ENGINE=InnoDB;

-- Idempotent add of api_keys.user_id for databases created before it existed
-- (CREATE TABLE IF NOT EXISTS won't alter an existing table).
SET @has_user_id := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'api_keys' AND COLUMN_NAME = 'user_id'
);
SET @ddl := IF(@has_user_id = 0,
  'ALTER TABLE api_keys ADD COLUMN user_id BIGINT UNSIGNED NULL, ADD KEY idx_ak_user (user_id)',
  'DO 0');
PREPARE alter_ak FROM @ddl; EXECUTE alter_ak; DEALLOCATE PREPARE alter_ak;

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

-- ---------------------------------------------------------------------------
-- Admin portal: human users (superadmin manages users + connections + scopes;
-- users view their own query history and change their own password). Distinct
-- from api_keys (machine principals) — a user OWNS an api key (api_keys.user_id)
-- which carries their scopes and ties them to their audit history.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_users (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  username             VARCHAR(64)  NOT NULL,
  password_hash        VARCHAR(255) NOT NULL,          -- scrypt$salt$derived (hex)
  role                 ENUM('superadmin','user') NOT NULL DEFAULT 'user',
  disabled             TINYINT(1)   NOT NULL DEFAULT 0,
  must_change_password TINYINT(1)   NOT NULL DEFAULT 1, -- initial password set by superadmin
  created_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_username (username)
) ENGINE=InnoDB;

-- Server-side login sessions (cookie holds only the opaque session id).
CREATE TABLE IF NOT EXISTS admin_sessions (
  session_id VARCHAR(96) NOT NULL,
  user_id    BIGINT UNSIGNED NOT NULL,
  expires_at DATETIME    NOT NULL,
  created_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (session_id),
  KEY idx_sess_user (user_id),
  KEY idx_sess_expiry (expires_at)
) ENGINE=InnoDB;
