import type { DbPool } from "../db/pool.js";
import type { ChatMessage } from "../../../shared/types.js";
import {
  containsBlockedWord,
  ModerationUnavailableError,
  type ChatModerator
} from "./moderation.js";

/**
 * Phase 5 fan chat.
 *
 * Order for every send (route does auth -> Zod validation -> match
 * check first, so 401/400/404 never consume rate-limit budget):
 *   1. per-user rate limit (5 messages / 10 seconds)
 *   2. deterministic word-list check -> 422, LLM is not called
 *   3. structured LLM moderation -> 422 if abusive
 *   4. persist approved message, then the route broadcasts it
 * Blocked text is never stored as a chat message and never
 * broadcast; moderation_events records only the reason (no text).
 * If LLM moderation is unavailable the send fails closed with 503.
 *
 * Rate-limit counting decision: an attempt that reaches moderation
 * counts, whether it is approved or blocked — otherwise abuse could
 * probe/spam without limit. The one exception is a 503
 * (moderation unavailable): that attempt is refunded, because the
 * user did nothing wrong and must be able to retry when moderation
 * recovers instead of being locked out by our outage.
 *
 * The limiter is in-process memory (single server instance, like the
 * auth limiter). With multiple instances each would allow 5/10s per
 * user; a shared store (Redis) is the documented scaling path.
 */

export const CHAT_RATE_LIMIT_MAX = 5;
export const CHAT_RATE_LIMIT_WINDOW_MS = 10_000;
export const CHAT_HISTORY_DEFAULT_LIMIT = 100;
export const CHAT_HISTORY_MAX_LIMIT = 100;

export class ChatRateLimitError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterMs: number) {
    super("You are sending messages too fast. Please wait a few seconds.");
    this.name = "ChatRateLimitError";
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  }
}

export class ChatBlockedError extends Error {
  category: string;
  constructor(category: string) {
    super("Your message was blocked by chat moderation.");
    this.name = "ChatBlockedError";
    this.category = category;
  }
}

export class ChatRateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private max = CHAT_RATE_LIMIT_MAX,
    private windowMs = CHAT_RATE_LIMIT_WINDOW_MS,
    private now: () => number = Date.now
  ) {}

  /**
   * Record an attempt if the user is under the limit. Recording
   * happens BEFORE moderation runs, so parallel sends cannot race
   * past the limit while the LLM call is in flight.
   */
  acquire(userId: string): { ok: true; at: number } | { ok: false; retryAfterMs: number } {
    const now = this.now();
    const recent = (this.hits.get(userId) ?? []).filter(
      (t) => now - t < this.windowMs
    );
    if (recent.length >= this.max) {
      this.hits.set(userId, recent);
      return { ok: false, retryAfterMs: this.windowMs - (now - recent[0]) };
    }
    recent.push(now);
    this.hits.set(userId, recent);
    return { ok: true, at: now };
  }

  /** Give one attempt back (used only for 503 moderation outages). */
  refund(userId: string, at: number) {
    const recent = this.hits.get(userId) ?? [];
    const index = recent.indexOf(at);
    if (index >= 0) recent.splice(index, 1);
    if (recent.length === 0) this.hits.delete(userId);
    else this.hits.set(userId, recent);
  }
}

function rowToChatMessage(row: any): ChatMessage {
  return {
    id: Number(row.id),
    matchId: row.match_id,
    gameNo: Number(row.game_no),
    userId: row.user_id,
    authorName: row.author_name,
    text: row.text,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at)
  };
}

const CHAT_SELECT = `
  SELECT c.id, c.match_id, c.game_no, c.user_id, c.text, c.created_at,
         u.name AS author_name
  FROM chat_messages c
  JOIN users u ON u.id = c.user_id`;

export interface ChatRepository {
  /** Recent approved messages, oldest first (newest last). */
  listRecent(matchId: string, limit: number): Promise<ChatMessage[]>;
  insertApproved(input: {
    matchId: string;
    userId: string;
    text: string;
  }): Promise<ChatMessage>;
  /** Reason only — blocked text is never stored anywhere. */
  recordModerationEvent(input: {
    matchId: string;
    userId: string;
    reason: string;
  }): Promise<void>;
}

export function createChatRepository(pool: DbPool): ChatRepository {
  return {
    async listRecent(matchId, limit) {
      const result = await pool.query(
        `${CHAT_SELECT} WHERE c.match_id = $1 ORDER BY c.id DESC LIMIT $2`,
        [matchId, limit]
      );
      return result.rows.map(rowToChatMessage).reverse();
    },

    async insertApproved(input) {
      // game_no comes from server state, never the client. Chat sent
      // between games belongs to the latest game cycle.
      const inserted = await pool.query(
        `INSERT INTO chat_messages (match_id, game_no, user_id, text)
         VALUES ($1,
                 COALESCE((SELECT game_no FROM simulator_state
                           WHERE match_id = $1), 1),
                 $2, $3)
         RETURNING id`,
        [input.matchId, input.userId, input.text]
      );
      const result = await pool.query(`${CHAT_SELECT} WHERE c.id = $1`, [
        inserted.rows[0].id
      ]);
      return rowToChatMessage(result.rows[0]);
    },

    async recordModerationEvent(input) {
      await pool.query(
        `INSERT INTO moderation_events (match_id, user_id, reason)
         VALUES ($1, $2, $3)`,
        [input.matchId, input.userId, input.reason]
      );
    }
  };
}

export interface ChatService {
  listRecent(matchId: string, limit: number): Promise<ChatMessage[]>;
  /**
   * Moderate and persist one message. Throws ChatRateLimitError
   * (429), ChatBlockedError (422) or ModerationUnavailableError
   * (503, fail closed). The caller broadcasts ONLY the returned,
   * already-persisted message.
   */
  postMessage(input: {
    matchId: string;
    userId: string;
    text: string;
  }): Promise<ChatMessage>;
}

export function createChatService(deps: {
  repository: ChatRepository;
  moderator: ChatModerator;
  rateLimiter?: ChatRateLimiter;
}): ChatService {
  const rateLimiter = deps.rateLimiter ?? new ChatRateLimiter();

  async function recordEvent(matchId: string, userId: string, reason: string) {
    try {
      await deps.repository.recordModerationEvent({ matchId, userId, reason });
    } catch {
      // Stats must never change the moderation outcome: a blocked
      // message stays blocked and a 503 stays a 503 even if the
      // event insert fails.
    }
  }

  return {
    listRecent: (matchId, limit) => deps.repository.listRecent(matchId, limit),

    async postMessage(input) {
      const slot = rateLimiter.acquire(input.userId);
      if (!slot.ok) throw new ChatRateLimitError(slot.retryAfterMs);

      // 1) Word list first: instant, free, no LLM quota spent.
      if (containsBlockedWord(input.text)) {
        await recordEvent(input.matchId, input.userId, "word_list");
        throw new ChatBlockedError("word_list");
      }

      // 2) Structured LLM moderation. Any failure = unavailable =
      // fail closed (503), refund the rate-limit slot for the retry.
      let verdict;
      try {
        verdict = await deps.moderator.moderate(input.text);
      } catch (error) {
        rateLimiter.refund(input.userId, slot.at);
        await recordEvent(input.matchId, input.userId, "moderation_unavailable");
        if (error instanceof ModerationUnavailableError) throw error;
        throw new ModerationUnavailableError();
      }
      if (!verdict.allowed) {
        await recordEvent(input.matchId, input.userId, `llm_${verdict.category}`);
        throw new ChatBlockedError(verdict.category);
      }

      // 3) Approved: persist. Broadcast happens in the route, after
      // this insert commits, so clients never see unstored messages.
      return deps.repository.insertApproved(input);
    }
  };
}
