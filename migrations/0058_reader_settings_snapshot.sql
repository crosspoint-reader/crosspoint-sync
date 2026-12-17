CREATE TABLE reader_settings_snapshot (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL,
  source_device TEXT NOT NULL,
  firmware_family TEXT NOT NULL,
  firmware_version TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
