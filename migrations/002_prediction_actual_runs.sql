-- Phase 4: record the actual runs in the predicted over at settlement
-- time, so prediction history can show "you picked 6-10, over made 8,
-- +10 points" without re-deriving it from balls. NULL actual_runs with
-- non-NULL points means the over was never bowled (innings ended
-- first) and the prediction was settled void at 0 points.
ALTER TABLE predictions ADD COLUMN actual_runs INT;
