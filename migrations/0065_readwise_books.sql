-- Older Reader matches have only the external ID. Resolve those through Reader.
ALTER TABLE connector_matches ADD COLUMN matched_title TEXT;
ALTER TABLE connector_matches ADD COLUMN matched_author TEXT;

-- Bound to the user so unlinking Reader cannot erase delivery history.
CREATE TABLE readwise_books_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  cutover TEXT NOT NULL DEFAULT '',
  cursor TEXT NOT NULL DEFAULT '',
  last_error TEXT
);
CREATE TABLE readwise_books_matches (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document TEXT NOT NULL,
  book_id INTEGER,
  manual INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, document)
);
CREATE TABLE readwise_books_session_exports (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempted_at INTEGER NOT NULL DEFAULT 0,
  remote_id INTEGER,
  last_error TEXT,
  changed_span TEXT,
  PRIMARY KEY(user_id, document, started_at),
  UNIQUE(user_id, remote_id)
);
