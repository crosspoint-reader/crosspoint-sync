ALTER TABLE clippings ADD COLUMN reader_note TEXT;
ALTER TABLE clippings ADD COLUMN reader_note_known INTEGER NOT NULL DEFAULT 0;
UPDATE clippings SET reader_note = note, reader_note_known = 1;
