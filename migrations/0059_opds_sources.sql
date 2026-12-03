-- CrossPoint OPDS, off until the user turns it on: their OPDS catalogs are then kept on the
-- account, so the app has the same list on every device, and GET /opds lists them as one
-- catalog and fetches each through this server, so a reader needs only its sync login.
ALTER TABLE users ADD COLUMN opds_enabled INTEGER NOT NULL DEFAULT 0;

CREATE TABLE opds_sources (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,  -- never reused: a reader's saved link can't land on another catalog
  user_id    INTEGER NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL,
  url        TEXT NOT NULL,
  cred_enc   TEXT,                               -- AES-256-GCM {"kind":"basic","username","password"} or {"kind":"bearer","token"}; NULL = no login
  position   INTEGER NOT NULL DEFAULT 0,         -- the order the user put them in
  created_at INTEGER NOT NULL
);
CREATE INDEX opds_sources_user ON opds_sources (user_id);
