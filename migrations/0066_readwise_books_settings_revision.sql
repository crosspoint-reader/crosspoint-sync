-- Even saving identical options invalidates an older opt-in still checking access.
ALTER TABLE readwise_books_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER readwise_books_options_changed AFTER UPDATE OF options ON connector_accounts
WHEN NEW.connector_id = 'readwise-reader'
BEGIN
  UPDATE readwise_books_state SET revision=revision+1 WHERE user_id=NEW.user_id;
END;
