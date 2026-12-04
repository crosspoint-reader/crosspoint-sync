-- Temporary text snapshots of CrossPaper EPUBs actually delivered to readers.
CREATE TABLE crosspaper_deliveries (
  id                INTEGER PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  binary_document   TEXT NOT NULL,
  epub_sha256       TEXT NOT NULL,
  source_sha256     TEXT NOT NULL,
  filename_document TEXT NOT NULL,
  issue             TEXT NOT NULL,
  filename          TEXT NOT NULL,
  filesize          INTEGER NOT NULL,
  articles          BLOB NOT NULL,
  delivered_at      INTEGER NOT NULL,
  UNIQUE (user_id, epub_sha256, source_sha256)
);
CREATE INDEX idx_crosspaper_deliveries_binary ON crosspaper_deliveries(user_id, binary_document, delivered_at);
CREATE INDEX idx_crosspaper_deliveries_filename ON crosspaper_deliveries(user_id, filename_document, delivered_at);
CREATE INDEX idx_crosspaper_deliveries_age ON crosspaper_deliveries(delivered_at);

ALTER TABLE clippings ADD COLUMN source_document TEXT;
ALTER TABLE clippings ADD COLUMN source_json TEXT;
