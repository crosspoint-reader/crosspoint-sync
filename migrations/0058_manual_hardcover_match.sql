-- A Hardcover match set through PUT /api/v1/documents/:document/info (hc_id, with its hc_slug) sticks over
-- the title search, which can't find a translated edition and used to clear it.
ALTER TABLE documents ADD COLUMN hc_manual INTEGER NOT NULL DEFAULT 0;
