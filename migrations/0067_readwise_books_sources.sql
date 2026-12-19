-- Keep the contributing hashes even if their merge is undone later.
ALTER TABLE readwise_books_session_exports ADD COLUMN source_documents TEXT NOT NULL DEFAULT '[]';
UPDATE readwise_books_session_exports AS e SET source_documents = (
  SELECT json_group_array(DISTINCT p.document) FROM reader_history_pages p
  JOIN document_aliases a ON a.user_id=p.user_id AND a.alias=p.document
  WHERE p.user_id=e.user_id AND a.document=e.document AND a.merge_stats=1
    AND p.start_time>=e.started_at AND p.start_time<e.ended_at AND p.duration>0
);

-- Also applies if a server predating Books replaces the Reader token.
CREATE TRIGGER readwise_books_credential_changed AFTER UPDATE OF cred_enc ON connector_accounts
WHEN NEW.connector_id='readwise-reader' AND NEW.cred_enc IS NOT OLD.cred_enc
BEGIN
  UPDATE connector_accounts SET options=json_set(CASE WHEN json_valid(options) THEN options ELSE '{}' END,
    '$.books_sessions_enabled',json('false')) WHERE user_id=NEW.user_id AND connector_id=NEW.connector_id;
END;
