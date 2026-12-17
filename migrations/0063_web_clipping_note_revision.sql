ALTER TABLE clippings ADD COLUMN web_note_revision INTEGER NOT NULL DEFAULT 0;
UPDATE clippings SET web_note_revision = revision WHERE web_note_override = 1;
