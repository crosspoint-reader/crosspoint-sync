-- Bearer tokens for the MCP endpoint (/mcp). Only the SHA-256 of a token is stored; the token
-- itself is shown once when it is made. `kind` is 'personal' for tokens made in Settings.
CREATE TABLE mcp_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  kind         TEXT NOT NULL DEFAULT 'personal',
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL,                     -- space-separated, e.g. 'mcp:books:read mcp:stats:read'
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX mcp_tokens_user ON mcp_tokens (user_id);
