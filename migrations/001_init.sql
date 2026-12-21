-- Krikbuzz Live initial schema.
-- Design rules:
--   * balls.seq is a BIGSERIAL: monotonic across games, innings and
--     server restarts. Rolled-back transactions may leave gaps in the
--     sequence; replay therefore always uses "seq > since ORDER BY seq"
--     and never assumes seq increments by exactly 1.
--   * The database enforces uniqueness (emails, predictions), not app code.
--   * Commentary lives on the ball row; commentary_jobs only holds
--     pending/failed work and rows are deleted after success.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role = 'fan' OR role = 'admin'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE matches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'T20',
  is_simulated BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE players (
  id TEXT PRIMARY KEY,
  team_code TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role = 'batter' OR role = 'bowler' OR role = 'allrounder' OR role = 'keeper'),
  batting_order INT NOT NULL CHECK (batting_order BETWEEN 1 AND 11),
  UNIQUE (team_code, batting_order)
);

CREATE TABLE match_games (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  game_no INT NOT NULL CHECK (game_no >= 1),
  status TEXT NOT NULL DEFAULT 'live' CHECK (status = 'live' OR status = 'completed'),
  winner_team TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  UNIQUE (match_id, game_no)
);

CREATE TABLE innings (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES match_games(id),
  innings_no INT NOT NULL CHECK (innings_no = 1 OR innings_no = 2),
  batting_team TEXT NOT NULL,
  bowling_team TEXT NOT NULL,
  target INT CHECK (target IS NULL OR target >= 1),
  status TEXT NOT NULL DEFAULT 'live' CHECK (status = 'live' OR status = 'completed'),
  UNIQUE (game_id, innings_no)
);

CREATE TABLE balls (
  seq BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  game_no INT NOT NULL CHECK (game_no >= 1),
  innings_no INT NOT NULL CHECK (innings_no = 1 OR innings_no = 2),
  over_no INT NOT NULL CHECK (over_no BETWEEN 1 AND 20),
  delivery_no_in_over INT NOT NULL CHECK (delivery_no_in_over >= 1),
  legal_ball_no_in_over INT CHECK (legal_ball_no_in_over BETWEEN 1 AND 6),
  batter_id TEXT NOT NULL REFERENCES players(id),
  non_striker_id TEXT NOT NULL REFERENCES players(id),
  bowler_id TEXT NOT NULL REFERENCES players(id),
  runs_bat INT NOT NULL DEFAULT 0 CHECK (runs_bat BETWEEN 0 AND 6),
  extras_type TEXT CHECK (extras_type = 'wide' OR extras_type = 'no_ball'),
  extras_runs INT NOT NULL DEFAULT 0 CHECK (extras_runs >= 0),
  total_runs INT NOT NULL CHECK (total_runs >= 0),
  is_legal BOOLEAN NOT NULL,
  is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_type TEXT,
  dismissed_player_id TEXT REFERENCES players(id),
  score_after INT NOT NULL CHECK (score_after >= 0),
  wickets_after INT NOT NULL CHECK (wickets_after BETWEEN 0 AND 10),
  legal_balls_after INT NOT NULL CHECK (legal_balls_after BETWEEN 0 AND 120),
  commentary_text TEXT,
  commentary_source TEXT NOT NULL DEFAULT 'pending'
    CHECK (commentary_source = 'ai' OR commentary_source = 'template' OR commentary_source = 'pending'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_balls_match_seq ON balls (match_id, seq);
CREATE INDEX idx_balls_game_innings_over ON balls (match_id, game_no, innings_no, over_no);

-- One row per match. The simulator locks this row inside its transaction;
-- prediction submission locks the same row, which serializes the race
-- between "prediction submitted" and "over started".
CREATE TABLE simulator_state (
  match_id TEXT PRIMARY KEY REFERENCES matches(id),
  game_no INT NOT NULL DEFAULT 1 CHECK (game_no >= 1),
  innings_no INT NOT NULL DEFAULT 1 CHECK (innings_no = 1 OR innings_no = 2),
  batting_team TEXT NOT NULL,
  bowling_team TEXT NOT NULL,
  striker_id TEXT REFERENCES players(id),
  non_striker_id TEXT REFERENCES players(id),
  bowler_id TEXT REFERENCES players(id),
  next_batter_order INT NOT NULL DEFAULT 3 CHECK (next_batter_order BETWEEN 1 AND 12),
  legal_balls INT NOT NULL DEFAULT 0 CHECK (legal_balls BETWEEN 0 AND 120),
  score INT NOT NULL DEFAULT 0 CHECK (score >= 0),
  wickets INT NOT NULL DEFAULT 0 CHECK (wickets BETWEEN 0 AND 10),
  target INT,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status = 'live' OR status = 'innings_break' OR status = 'completed'),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  version BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE predictions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  match_id TEXT NOT NULL REFERENCES matches(id),
  game_no INT NOT NULL CHECK (game_no >= 1),
  innings_no INT NOT NULL CHECK (innings_no = 1 OR innings_no = 2),
  over_no INT NOT NULL CHECK (over_no BETWEEN 1 AND 20),
  bucket TEXT NOT NULL CHECK (bucket = '0-5' OR bucket = '6-10' OR bucket = '11+'),
  points INT CHECK (points = 0 OR points = 3 OR points = 10),
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, match_id, game_no, innings_no, over_no)
);

CREATE INDEX idx_predictions_leaderboard ON predictions (match_id, user_id);
CREATE INDEX idx_predictions_unsettled ON predictions (match_id, game_no, innings_no, over_no)
  WHERE points IS NULL;

CREATE TABLE chat_messages (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  game_no INT NOT NULL CHECK (game_no >= 1),
  user_id TEXT NOT NULL REFERENCES users(id),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_chat_match_id ON chat_messages (match_id, id);

-- Blocked chat content is never stored; only counts for admin stats.
CREATE TABLE moderation_events (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  user_id TEXT REFERENCES users(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE commentary_jobs (
  seq BIGINT PRIMARY KEY REFERENCES balls(seq),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status = 'pending' OR status = 'processing' OR status = 'failed'),
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_commentary_jobs_ready ON commentary_jobs (status, next_attempt_at);

-- Seed: fictional teams and players, clearly a simulated match.
INSERT INTO matches (id, name, team_a, team_b, format, is_simulated)
VALUES ('demo', 'Emerald City XI vs Harbor Royals (Simulated)', 'Emerald City XI', 'Harbor Royals', 'T20', TRUE);

INSERT INTO players (id, team_code, name, role, batting_order) VALUES
  ('eme-1', 'EME', 'Aarav Vale', 'batter', 1),
  ('eme-2', 'EME', 'Rohan Crest', 'batter', 2),
  ('eme-3', 'EME', 'Kabir Solace', 'batter', 3),
  ('eme-4', 'EME', 'Devan Quill', 'keeper', 4),
  ('eme-5', 'EME', 'Nikhil Harbor', 'allrounder', 5),
  ('eme-6', 'EME', 'Arjun Meadow', 'allrounder', 6),
  ('eme-7', 'EME', 'Vihaan Storm', 'bowler', 7),
  ('eme-8', 'EME', 'Aditya Fern', 'bowler', 8),
  ('eme-9', 'EME', 'Reyansh Vale', 'bowler', 9),
  ('eme-10', 'EME', 'Ishaan Brook', 'bowler', 10),
  ('eme-11', 'EME', 'Yash Ember', 'bowler', 11),
  ('har-1', 'HAR', 'Milan Cross', 'batter', 1),
  ('har-2', 'HAR', 'Sahil Drift', 'batter', 2),
  ('har-3', 'HAR', 'Varun Tide', 'batter', 3),
  ('har-4', 'HAR', 'Kian Anchor', 'keeper', 4),
  ('har-5', 'HAR', 'Rudra Sail', 'allrounder', 5),
  ('har-6', 'HAR', 'Tejas Wave', 'allrounder', 6),
  ('har-7', 'HAR', 'Omkar Reef', 'bowler', 7),
  ('har-8', 'HAR', 'Parth Beacon', 'bowler', 8),
  ('har-9', 'HAR', 'Naman Shore', 'bowler', 9),
  ('har-10', 'HAR', 'Dhruv Current', 'bowler', 10),
  ('har-11', 'HAR', 'Ayaan Compass', 'bowler', 11);

INSERT INTO match_games (id, match_id, game_no, status)
VALUES ('demo-game-1', 'demo', 1, 'live');

INSERT INTO innings (id, game_id, innings_no, batting_team, bowling_team, status)
VALUES ('demo-game-1-innings-1', 'demo-game-1', 1, 'EME', 'HAR', 'live');

INSERT INTO simulator_state (
  match_id, game_no, innings_no, batting_team, bowling_team,
  striker_id, non_striker_id, bowler_id, next_batter_order, status
) VALUES ('demo', 1, 1, 'EME', 'HAR', 'eme-1', 'eme-2', 'har-7', 3, 'live');
