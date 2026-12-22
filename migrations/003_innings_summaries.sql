-- Phase 9 bonus: AI innings summary.
-- One persisted summary per completed innings, so repeat views never
-- re-call the LLM. The primary key is the idempotency guard: two
-- concurrent generations race to INSERT, exactly one row wins, and
-- the loser reads back the winner's row (ON CONFLICT DO NOTHING).
-- source records honestly whether the highlights are validated AI
-- rewording ('ai') or the deterministic template ('template') built
-- from the same database facts. A template row is not upgraded
-- later; that keeps generation to at most one LLM attempt per
-- innings and the label truthful.
CREATE TABLE innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id),
  game_no INT NOT NULL CHECK (game_no >= 1),
  innings_no INT NOT NULL CHECK (innings_no = 1 OR innings_no = 2),
  batting_team TEXT NOT NULL,
  bowling_team TEXT NOT NULL,
  score INT NOT NULL CHECK (score >= 0),
  wickets INT NOT NULL CHECK (wickets BETWEEN 0 AND 10),
  legal_balls INT NOT NULL CHECK (legal_balls BETWEEN 0 AND 120),
  highlight_1 TEXT NOT NULL CHECK (char_length(highlight_1) BETWEEN 1 AND 300),
  highlight_2 TEXT NOT NULL CHECK (char_length(highlight_2) BETWEEN 1 AND 300),
  highlight_3 TEXT NOT NULL CHECK (char_length(highlight_3) BETWEEN 1 AND 300),
  source TEXT NOT NULL CHECK (source = 'ai' OR source = 'template'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, game_no, innings_no)
);
