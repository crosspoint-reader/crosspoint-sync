-- A progress request for a book this server had never seen (a client asking about
-- every book it holds) saved a connector match for it: a 'not found' row for title
-- search connectors, and a match for connectors keyed by the document hash, which
-- was then pulled on every request. Drop the automatic ones for books the user has
-- no reading data for. Matches the user picked, and sidecar matches, stay.
DELETE FROM connector_matches
  WHERE source IN ('auto', 'none')
    AND NOT EXISTS (SELECT 1 FROM progress t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM documents t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM progress_log t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM progress_samples t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM bookmarks t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM clippings t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM stats_device_book t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM stats_device_book_day t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM stats_counter_snapshots t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document)
    AND NOT EXISTS (SELECT 1 FROM stats_counter_days t WHERE t.user_id = connector_matches.user_id AND t.document = connector_matches.document);
