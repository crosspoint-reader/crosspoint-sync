ALTER TABLE reading_sessions ADD COLUMN daily_progress TEXT
  CHECK (daily_progress IS NULL OR (json_valid(daily_progress) AND json_type(daily_progress) = 'array'));
