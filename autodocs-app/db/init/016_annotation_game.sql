-- The annotation game: which question about an annotation was answered, by whom, and for how many points. Idempotent.
-- annotation_id has no foreign key: points stay when an annotation is joined with another or deleted.
CREATE TABLE IF NOT EXISTS annotation_game_answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  terminal_session_id UUID REFERENCES terminal_sessions(id) ON DELETE SET NULL,
  annotation_id UUID NOT NULL,
  question TEXT NOT NULL CHECK (question IN ('event', 'text', 'mark', 'program')),
  answer TEXT NOT NULL CHECK (answer IN ('yes', 'change', 'split', 'join', 'create')),
  points INTEGER NOT NULL CHECK (points >= 0),
  -- False when the annotation changed so much that the question is asked again. The points stay.
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Each question about an annotation gives points once.
  UNIQUE (annotation_id, question)
);
CREATE INDEX IF NOT EXISTS annotation_game_answers_user_idx ON annotation_game_answers(user_id);
CREATE INDEX IF NOT EXISTS annotation_game_answers_session_idx ON annotation_game_answers(terminal_session_id);

-- Migrations can run as another database user than the app.
DO $$
DECLARE app_user NAME;
BEGIN
  SELECT tableowner INTO app_user FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'annotations';
  EXECUTE format('ALTER TABLE annotation_game_answers OWNER TO %I', app_user);
END $$;
