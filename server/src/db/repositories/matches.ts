import type { DbPool, QueryFn } from "../pool.js";
import type { BallEvent, MatchSummary, Scorecard } from "../../../../shared/types.js";
import { oversNotation, type PlayerInfo } from "../../simulator/engine.js";
import { buildInningsScorecard } from "../../simulator/scorecard.js";

export interface SimulatorStateRow {
  matchId: string;
  gameNo: number;
  inningsNo: number;
  battingTeam: string;
  bowlingTeam: string;
  strikerId: string | null;
  nonStrikerId: string | null;
  bowlerId: string | null;
  nextBatterOrder: number;
  legalBalls: number;
  score: number;
  wickets: number;
  target: number | null;
  status: "live" | "innings_break" | "completed";
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  version: number;
}

const BALL_COLUMNS = `
  b.seq, b.match_id, b.game_no, b.innings_no, b.over_no,
  b.delivery_no_in_over, b.legal_ball_no_in_over,
  b.batter_id, batter.name AS batter_name,
  b.non_striker_id, non_striker.name AS non_striker_name,
  b.bowler_id, bowler.name AS bowler_name,
  b.runs_bat, b.extras_type, b.extras_runs, b.total_runs,
  b.is_legal, b.is_wicket, b.wicket_type, b.dismissed_player_id,
  b.score_after, b.wickets_after, b.legal_balls_after,
  b.commentary_text, b.commentary_source, b.created_at`;

const BALL_JOINS = `
  FROM balls b
  JOIN players batter ON batter.id = b.batter_id
  JOIN players non_striker ON non_striker.id = b.non_striker_id
  JOIN players bowler ON bowler.id = b.bowler_id`;

export function rowToBallEvent(row: any): BallEvent {
  return {
    type: "ball",
    seq: Number(row.seq),
    matchId: row.match_id,
    gameNo: Number(row.game_no),
    innings: Number(row.innings_no),
    over: Number(row.over_no),
    deliveryNoInOver: Number(row.delivery_no_in_over),
    legalBallNoInOver:
      row.legal_ball_no_in_over === null ? null : Number(row.legal_ball_no_in_over),
    batterId: row.batter_id,
    batterName: row.batter_name,
    nonStrikerId: row.non_striker_id,
    nonStrikerName: row.non_striker_name,
    bowlerId: row.bowler_id,
    bowlerName: row.bowler_name,
    runsBat: Number(row.runs_bat),
    extrasType: row.extras_type,
    extrasRuns: Number(row.extras_runs),
    totalRuns: Number(row.total_runs),
    isLegal: Boolean(row.is_legal),
    isWicket: Boolean(row.is_wicket),
    wicketType: row.wicket_type,
    dismissedPlayerId: row.dismissed_player_id,
    scoreAfter: Number(row.score_after),
    wicketsAfter: Number(row.wickets_after),
    legalBallsAfter: Number(row.legal_balls_after),
    oversAfter: oversNotation(Number(row.legal_balls_after)),
    commentary: row.commentary_text,
    commentarySource: row.commentary_source,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at)
  };
}

export function rowToState(row: any): SimulatorStateRow {
  return {
    matchId: row.match_id,
    gameNo: Number(row.game_no),
    inningsNo: Number(row.innings_no),
    battingTeam: row.batting_team,
    bowlingTeam: row.bowling_team,
    strikerId: row.striker_id,
    nonStrikerId: row.non_striker_id,
    bowlerId: row.bowler_id,
    nextBatterOrder: Number(row.next_batter_order),
    legalBalls: Number(row.legal_balls),
    score: Number(row.score),
    wickets: Number(row.wickets),
    target: row.target === null ? null : Number(row.target),
    status: row.status,
    leaseOwner: row.lease_owner,
    leaseExpiresAt:
      row.lease_expires_at instanceof Date
        ? row.lease_expires_at.toISOString()
        : row.lease_expires_at,
    version: Number(row.version)
  };
}

export interface MatchRepository {
  listMatches(): Promise<MatchSummary[]>;
  getMatchSummary(matchId: string): Promise<MatchSummary | null>;
  /** One page of balls after `since`, ascending (used by WS replay). */
  listBalls(matchId: string, since: number, limit: number): Promise<BallEvent[]>;
  /**
   * Every ball after `since`, ascending, assembled by paging internally
   * so one SQL query never loads an unbounded result. `limit: null`
   * means the contract case: return ALL missed balls, never truncated.
   * An explicit limit is honoured exactly.
   */
  listBallsAfter(
    matchId: string,
    since: number,
    limit: number | null
  ): Promise<BallEvent[]>;
  getScorecard(matchId: string): Promise<Scorecard | null>;
}

export function createMatchRepository(
  pool: DbPool,
  options?: { ballsPageSize?: number }
): MatchRepository {
  const ballsPageSize = options?.ballsPageSize ?? 500;
  const query: QueryFn = pool.query;

  async function summaryFor(matchRow: any): Promise<MatchSummary> {
    const stateResult = await query(
      "SELECT * FROM simulator_state WHERE match_id = $1",
      [matchRow.id]
    );
    const state = stateResult.rows[0] ? rowToState(stateResult.rows[0]) : null;
    let result: string | null = null;
    if (state && state.status === "completed") {
      const game = await query(
        "SELECT winner_team FROM match_games WHERE match_id = $1 AND game_no = $2",
        [matchRow.id, state.gameNo]
      );
      const winner = game.rows[0]?.winner_team;
      result = winner
        ? `${winner === "EME" ? matchRow.team_a : matchRow.team_b} won`
        : "Match tied";
    }
    return {
      id: matchRow.id,
      name: matchRow.name,
      teamA: matchRow.team_a,
      teamB: matchRow.team_b,
      format: matchRow.format,
      isSimulated: Boolean(matchRow.is_simulated),
      status: state?.status ?? "live",
      gameNo: state?.gameNo ?? 1,
      innings: state?.inningsNo ?? 1,
      battingTeam: state?.battingTeam ?? "EME",
      bowlingTeam: state?.bowlingTeam ?? "HAR",
      score: state?.score ?? 0,
      wickets: state?.wickets ?? 0,
      legalBalls: state?.legalBalls ?? 0,
      overs: oversNotation(state?.legalBalls ?? 0),
      target: state?.target ?? null,
      result
    };
  }

  async function listBallsPage(
    matchId: string,
    since: number,
    limit: number
  ): Promise<BallEvent[]> {
    // Replay contract: every ball after `since`, ascending. Sequence
    // gaps are legal, so this never assumes seq increments by 1.
    const result = await query(
      `SELECT ${BALL_COLUMNS} ${BALL_JOINS}
       WHERE b.match_id = $1 AND b.seq > $2
       ORDER BY b.seq ASC
       LIMIT $3`,
      [matchId, since, limit]
    );
    return result.rows.map(rowToBallEvent);
  }

  return {
    async listMatches() {
      const result = await query("SELECT * FROM matches ORDER BY id");
      const summaries: MatchSummary[] = [];
      for (const row of result.rows) summaries.push(await summaryFor(row));
      return summaries;
    },

    async getMatchSummary(matchId) {
      const result = await query("SELECT * FROM matches WHERE id = $1", [matchId]);
      return result.rows[0] ? summaryFor(result.rows[0]) : null;
    },

    listBalls: listBallsPage,

    async listBallsAfter(matchId, since, limit) {
      const balls: BallEvent[] = [];
      let cursor = since;
      for (;;) {
        const remaining = limit === null ? ballsPageSize : limit - balls.length;
        if (remaining <= 0) break;
        const pageSize = Math.min(ballsPageSize, remaining);
        const page = await listBallsPage(matchId, cursor, pageSize);
        balls.push(...page);
        if (page.length < pageSize) break; // history exhausted
        cursor = page[page.length - 1].seq;
      }
      return balls;
    },

    async getScorecard(matchId) {
      const matchResult = await query("SELECT * FROM matches WHERE id = $1", [matchId]);
      if (!matchResult.rows[0]) return null;
      const summary = await summaryFor(matchResult.rows[0]);

      const stateResult = await query(
        "SELECT * FROM simulator_state WHERE match_id = $1",
        [matchId]
      );
      const state = rowToState(stateResult.rows[0]);

      const playersResult = await query(
        "SELECT id, team_code, name, role, batting_order FROM players ORDER BY team_code, batting_order"
      );
      const players: PlayerInfo[] = playersResult.rows.map((row: any) => ({
        id: row.id,
        teamCode: row.team_code,
        name: row.name,
        role: row.role,
        battingOrder: Number(row.batting_order)
      }));

      // Scorecard covers the current game cycle only.
      const ballsResult = await query(
        `SELECT ${BALL_COLUMNS} ${BALL_JOINS}
         WHERE b.match_id = $1 AND b.game_no = $2
         ORDER BY b.seq ASC`,
        [matchId, state.gameNo]
      );
      const balls = ballsResult.rows.map(rowToBallEvent);

      const inningsRows = await query(
        `SELECT i.innings_no, i.batting_team, i.bowling_team, i.target
         FROM innings i
         JOIN match_games g ON g.id = i.game_id
         WHERE g.match_id = $1 AND g.game_no = $2
         ORDER BY i.innings_no`,
        [matchId, state.gameNo]
      );

      const inningsCards = inningsRows.rows.map((row: any) => {
        const inningsNo = Number(row.innings_no);
        const isCurrent = inningsNo === state.inningsNo;
        return buildInningsScorecard(balls, players, {
          inningsNo,
          battingTeam: row.batting_team,
          bowlingTeam: row.bowling_team,
          target: row.target === null ? state.target : Number(row.target),
          strikerId: isCurrent ? state.strikerId : null,
          nonStrikerId: isCurrent ? state.nonStrikerId : null,
          bowlerId: isCurrent ? state.bowlerId : null,
          isCurrentInnings: isCurrent
        });
      });

      const currentInnings =
        inningsCards.find((card) => card.innings === state.inningsNo) ??
        inningsCards[inningsCards.length - 1];

      return {
        match: summary,
        currentInnings,
        innings: inningsCards,
        lastBalls: balls.slice(-12)
      };
    }
  };
}
