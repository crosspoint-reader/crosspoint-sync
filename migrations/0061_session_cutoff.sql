-- Session cookies carry the generation they were signed in; raising it signs
-- out every browser (on a password change or master token rotation).
ALTER TABLE accounts ADD COLUMN session_gen INTEGER NOT NULL DEFAULT 0;
