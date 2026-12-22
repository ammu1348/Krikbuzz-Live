export type Role = "fan" | "admin";

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  role: Role;
}

export interface BallEvent {
  type: "ball";
  seq: number;
  matchId: string;
  gameNo: number;
  innings: number;
  over: number;
  deliveryNoInOver: number;
  legalBallNoInOver: number | null;
  batterId: string;
  batterName: string;
  nonStrikerId: string;
  nonStrikerName: string;
  bowlerId: string;
  bowlerName: string;
  runsBat: number;
  extrasType: "wide" | "no_ball" | null;
  extrasRuns: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedPlayerId: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
  /** Cricket notation, e.g. "12.3" = 12 overs and 3 legal balls. */
  oversAfter: string;
  commentary: string | null;
  commentarySource: "ai" | "template" | "pending";
  createdAt: string;
}

export interface MatchSummary {
  id: string;
  name: string;
  teamA: string;
  teamB: string;
  format: string;
  isSimulated: boolean;
  status: "live" | "innings_break" | "completed";
  gameNo: number;
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  score: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  target: number | null;
  result: string | null;
}

export interface BattingEntry {
  playerId: string;
  name: string;
  battingOrder: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  out: boolean;
  dismissal: string | null;
  isStriker: boolean;
  isNonStriker: boolean;
}

export interface BowlingEntry {
  playerId: string;
  name: string;
  legalBalls: number;
  overs: string;
  maidens: number;
  runs: number;
  wickets: number;
  economy: number;
}

export interface FallOfWicket {
  wicket: number;
  score: number;
  overs: string;
  playerId: string;
  playerName: string;
}

export interface InningsScorecard {
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  score: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  target: number | null;
  runRate: number;
  requiredRunRate: number | null;
  extras: { wides: number; wideRuns: number; noBalls: number; noBallRuns: number; total: number };
  batting: BattingEntry[];
  bowling: BowlingEntry[];
  fallOfWickets: FallOfWicket[];
  partnership: { runs: number; legalBalls: number };
  striker: { id: string; name: string } | null;
  nonStriker: { id: string; name: string } | null;
  bowler: { id: string; name: string } | null;
}

export interface Scorecard {
  match: MatchSummary;
  currentInnings: InningsScorecard;
  innings: InningsScorecard[];
  lastBalls: BallEvent[];
}

/** First WebSocket message after a successful /ws upgrade. */
export interface WsConnectedMessage {
  type: "connected";
  matchId: string;
  since: number;
}

/** Sent after historical replay finishes; live balls follow. */
export interface WsReplayCompleteMessage {
  type: "replay_complete";
  matchId: string;
  lastSeq: number;
}

/** One approved fan-chat message (blocked text is never stored/sent). */
export interface ChatMessage {
  id: number;
  matchId: string;
  gameNo: number;
  userId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

/** Sent to the match room after a chat message is approved + stored. */
export interface WsChatMessage {
  type: "chat";
  matchId: string;
  message: ChatMessage;
}

/** Sent after prediction settlement changes the leaderboard. */
export interface WsLeaderboardMessage {
  type: "leaderboard";
  matchId: string;
  leaderboard: LeaderboardEntry[];
}

/**
 * Sent when the async AI commentary worker replaces a ball's
 * template line with a validated AI line (Phase 6). Clients update
 * the ball with this seq in place; source is always "ai" here
 * because template lines arrive with the ball itself.
 */
export interface WsCommentaryMessage {
  type: "commentary";
  matchId: string;
  seq: number;
  commentary: string;
  source: "ai";
}

/** Sent when an innings summary is generated/persisted (Phase 9). */
export interface WsSummaryMessage {
  type: "summary";
  matchId: string;
  summary: InningsSummary;
}

export type WsServerMessage =
  | BallEvent
  | WsConnectedMessage
  | WsReplayCompleteMessage
  | WsLeaderboardMessage
  | WsChatMessage
  | WsCommentaryMessage
  | WsSummaryMessage;

export type PredictionBucket = "0-5" | "6-10" | "11+";

export interface Prediction {
  id: string;
  userId: string;
  matchId: string;
  gameNo: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  /** null while pending; 10 correct, 3 adjacent, 0 otherwise/void. */
  points: number | null;
  /** Actual runs in the over; null while pending or when void. */
  actualRuns: number | null;
  settledAt: string | null;
  createdAt: string;
}

/** The one over open for prediction, as computed by the server. */
export interface PredictionWindow {
  gameNo: number;
  innings: number;
  over: number;
  /** True only if a delivery for this over already exists (locked). */
  locked: boolean;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  totalPoints: number;
  correctCount: number;
  adjacentCount: number;
  settledCount: number;
}

/**
 * Real database counts for the admin page (Phase 7). Every number is
 * a COUNT(*) from the live tables — no estimated latency or health.
 */
export interface AdminMetrics {
  balls: number;
  games: number;
  users: number;
  predictions: number;
  settledPredictions: number;
  chatMessages: number;
  moderationEvents: number;
  commentaryJobsPending: number;
  commentaryJobsProcessing: number;
  /**
   * Completed commentary jobs. A job row is deleted when its AI line
   * is applied, so this equals the count of balls labelled AI.
   */
  commentaryJobsCompleted: number;
  commentaryJobsFailed: number;
  /**
   * Safe category of the most recent commentary job error (e.g.
   * "ai_unavailable:rate_limited", "validation", "missing_line"),
   * or null. Never a provider payload or secret.
   */
  lastCommentaryErrorCategory: string | null;
  aiCommentary: number;
  templateCommentary: number;
  /** Live WebSocket clients connected right now (hub count). */
  connectedFans: number;
  /** True when the always-live simulator loop is enabled. */
  simulatorLive: boolean;
  /**
   * Phase 9C aggregated security-event counters since process
   * start. Counts only — no IPs, emails, tokens or payloads.
   */
  securityEvents: {
    since: string;
    rejectedAuth: number;
    rateLimit: number;
    unauthorized: number;
    invalidRequests: number;
    rejectedChat: number;
    wsRejections: number;
  };
}

/**
 * Phase 9 bonus: summary of the latest completed innings.
 * Exactly three highlights, computed deterministically from the
 * persisted balls first. `source` is "ai" only when an LLM rewording
 * of those facts passed grounded validation (every number and player
 * name checked against the facts); otherwise the labelled template
 * highlights built from the same facts are served. Persisted per
 * innings, so repeat views never re-call the LLM.
 */
export interface InningsSummary {
  matchId: string;
  gameNo: number;
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  score: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  /** Exactly 3 grounded highlights. */
  highlights: [string, string, string];
  source: "ai" | "template";
  createdAt: string;
}
