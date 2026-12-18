CREATE TABLE clipping_document_watermarks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  PRIMARY KEY (user_id, document)
);
