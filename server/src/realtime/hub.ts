import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { BallEvent, ChatMessage, LeaderboardEntry } from "../../../shared/types.js";
import type { MatchRepository } from "../db/repositories/matches.js";

/**
 * Phase 3 realtime hub: native WebSocket rooms + reconnect replay.
 *
 * Protocol (contract): connect to /ws?matchId=demo&since=<seq>.
 * The server sends {"type":"connected",...}, then every ball with
 * seq > since as {"type":"ball","seq":...,...} in ascending order,
 * then {"type":"replay_complete","lastSeq":...}, then live balls as
 * they are committed to the database.
 *
 * The hard part is the handover from "replaying history" to "live":
 * a ball can be committed while we are still reading history from the
 * database. To never miss it and never send it twice we:
 *   1. register the connection in replay mode FIRST, so live balls
 *      arriving during replay are buffered instead of sent;
 *   2. page through the DB with seq > cursor ORDER BY seq (sequence
 *      gaps are legal, so we never assume seq increases by 1);
 *   3. flush the buffer, skipping anything already sent (seq check);
 *   4. only then switch the connection to live mode.
 * Broadcasts also skip seq <= lastSentSeq, which covers a ball that
 * was read from the DB during replay but whose broadcast call happens
 * after the connection went live.
 */

export interface RealtimeHubOptions {
  /** Ping interval; a client that misses a pong is terminated. */
  heartbeatMs?: number;
  /** Close a client whose unsent buffer grows past this many bytes. */
  maxBufferedBytes?: number;
  /** Balls read from the DB per replay page. */
  replayBatchSize?: number;
}

export interface RealtimeHub {
  /** Attach the /ws upgrade handler to an HTTP server. */
  attach(server: Server): void;
  /** Broadcast one committed ball to its match room. */
  broadcastBall(ball: BallEvent): void;
  /**
   * Broadcast the updated leaderboard after prediction settlement.
   * Sent to every client in the room (even mid-replay): it carries no
   * seq ordering, and the client also refetches it on load.
   */
  broadcastLeaderboard(matchId: string, leaderboard: LeaderboardEntry[]): void;
  /**
   * Broadcast one approved, already-persisted chat message to its
   * match room. Blocked messages never reach this function.
   */
  broadcastChat(message: ChatMessage): void;
  /**
   * Broadcast a validated AI commentary line replacing a ball's
   * template line (Phase 6). Carries seq so clients update in place.
   */
  broadcastCommentary(update: {
    matchId: string;
    seq: number;
    commentary: string;
    source: "ai";
  }): void;
  /** Connected clients, optionally for one match. */
  clientCount(matchId?: string): number;
  /** Stop heartbeat, terminate clients, close the WS server. */
  close(): Promise<void>;
}

interface ClientState {
  ws: WebSocket;
  matchId: string;
  mode: "replaying" | "live";
  /** Live balls that arrived while this client was still replaying. */
  buffer: BallEvent[];
  lastSentSeq: number;
  alive: boolean;
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_MAX_BUFFERED_BYTES = 1_000_000; // ~1 MB of unsent data
const DEFAULT_REPLAY_BATCH_SIZE = 500;
const MAX_REPLAY_BUFFER = 10_000;

/** Pure helper so the slow-client policy is unit-testable. */
export function isSlowClient(bufferedAmount: number, maxBufferedBytes: number): boolean {
  return bufferedAmount > maxBufferedBytes;
}

/** Parse ?since= strictly: digits only, safe integer, otherwise null. */
export function parseSinceParam(value: string | null): number | null {
  if (value === null) return 0; // no since = replay from the start
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function rejectUpgrade(socket: Duplex, status: number, message: string) {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`
  );
  socket.destroy();
}

export function createRealtimeHub(deps: {
  matches: Pick<MatchRepository, "getMatchSummary" | "listBalls">;
  options?: RealtimeHubOptions;
}): RealtimeHub {
  const heartbeatMs = deps.options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const maxBufferedBytes =
    deps.options?.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const replayBatchSize =
    deps.options?.replayBatchSize ?? DEFAULT_REPLAY_BATCH_SIZE;

  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map<string, Set<ClientState>>();

  function roomFor(matchId: string): Set<ClientState> {
    let room = rooms.get(matchId);
    if (!room) {
      room = new Set();
      rooms.set(matchId, room);
    }
    return room;
  }

  function removeClient(client: ClientState) {
    const room = rooms.get(client.matchId);
    if (room) {
      room.delete(client);
      if (room.size === 0) rooms.delete(client.matchId);
    }
  }

  function dropClient(client: ClientState, code: number, reason: string) {
    removeClient(client);
    try {
      client.ws.close(code, reason);
    } catch {
      // Socket already gone; terminate below still cleans up.
    }
    // A slow/dead client may never answer the close handshake.
    client.ws.terminate();
  }

  /** Send one ball if it is new for this client; returns false if dropped. */
  function sendBall(client: ClientState, ball: BallEvent): boolean {
    if (ball.seq <= client.lastSentSeq) return true; // duplicate, skip
    if (client.ws.readyState !== WebSocket.OPEN) {
      removeClient(client);
      return false;
    }
    if (isSlowClient(client.ws.bufferedAmount, maxBufferedBytes)) {
      // The client is not reading. Closing is safe: on reconnect it
      // replays from its last seq, so no ball is lost.
      dropClient(client, 1013, "slow consumer, reconnect to replay");
      return false;
    }
    client.ws.send(JSON.stringify(ball));
    client.lastSentSeq = ball.seq;
    return true;
  }

  function broadcastBall(ball: BallEvent) {
    const room = rooms.get(ball.matchId);
    if (!room) return;
    for (const client of [...room]) {
      if (client.mode === "replaying") {
        if (ball.seq > client.lastSentSeq) {
          client.buffer.push(ball);
          if (client.buffer.length > MAX_REPLAY_BUFFER) {
            dropClient(client, 1013, "replay buffer overflow, reconnect");
          }
        }
      } else {
        sendBall(client, ball);
      }
    }
  }

  function broadcastToRoom(matchId: string, payload: string) {
    const room = rooms.get(matchId);
    if (!room) return;
    for (const client of [...room]) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        removeClient(client);
        continue;
      }
      if (isSlowClient(client.ws.bufferedAmount, maxBufferedBytes)) {
        dropClient(client, 1013, "slow consumer, reconnect to replay");
        continue;
      }
      client.ws.send(payload);
    }
  }

  function broadcastLeaderboard(
    matchId: string,
    leaderboard: LeaderboardEntry[]
  ) {
    broadcastToRoom(
      matchId,
      JSON.stringify({ type: "leaderboard", matchId, leaderboard })
    );
  }

  function broadcastChat(message: ChatMessage) {
    broadcastToRoom(
      message.matchId,
      JSON.stringify({ type: "chat", matchId: message.matchId, message })
    );
  }

  function broadcastCommentary(update: {
    matchId: string;
    seq: number;
    commentary: string;
    source: "ai";
  }) {
    broadcastToRoom(
      update.matchId,
      JSON.stringify({ type: "commentary", ...update })
    );
  }

  async function replay(client: ClientState, since: number) {
    let cursor = since;
    // Page through history so a client that was away for hours still
    // catches up without loading every ball into memory at once.
    for (;;) {
      if (client.ws.readyState !== WebSocket.OPEN) return;
      const batch = await deps.matches.listBalls(
        client.matchId,
        cursor,
        replayBatchSize
      );
      for (const ball of batch) {
        if (!sendBall(client, ball)) return; // dropped (slow/closed)
        cursor = ball.seq;
      }
      if (batch.length < replayBatchSize) break;
    }

    // Flush live balls buffered during replay, oldest first, deduped
    // by the seq check inside sendBall. This loop is synchronous, so
    // no new broadcast can interleave halfway through the handover.
    const buffered = client.buffer.sort((a, b) => a.seq - b.seq);
    client.buffer = [];
    for (const ball of buffered) {
      if (!sendBall(client, ball)) return;
    }

    client.mode = "live";
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(
        JSON.stringify({
          type: "replay_complete",
          matchId: client.matchId,
          lastSeq: client.lastSentSeq
        })
      );
    }
  }

  async function handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ) {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }

    const matchId = url.searchParams.get("matchId");
    const since = parseSinceParam(url.searchParams.get("since"));
    if (!matchId) return rejectUpgrade(socket, 400, "matchId is required");
    if (since === null) {
      return rejectUpgrade(socket, 400, "since must be a non-negative integer");
    }

    let match;
    try {
      match = await deps.matches.getMatchSummary(matchId);
    } catch {
      return rejectUpgrade(socket, 500, "could not load match");
    }
    if (!match) return rejectUpgrade(socket, 404, "Match not found");

    wss.handleUpgrade(request, socket, head, (ws) => {
      const client: ClientState = {
        ws,
        matchId,
        mode: "replaying",
        buffer: [],
        lastSentSeq: since,
        alive: true
      };
      // Register BEFORE reading history: from this moment live balls
      // for this match are buffered for this client, not lost.
      roomFor(matchId).add(client);

      ws.on("pong", () => {
        client.alive = true;
      });
      ws.on("close", () => removeClient(client));
      ws.on("error", () => removeClient(client));

      ws.send(
        JSON.stringify({ type: "connected", matchId, since })
      );

      replay(client, since).catch(() => {
        dropClient(client, 1011, "replay failed, reconnect to retry");
      });
    });
  }

  // Heartbeat: ping every interval; a client that did not pong since
  // the last ping is dead (half-open TCP) and gets terminated so its
  // room slot and memory are freed.
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of [...room]) {
        if (!client.alive) {
          removeClient(client);
          client.ws.terminate();
          continue;
        }
        client.alive = false;
        if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  return {
    attach(server) {
      server.on("upgrade", (request, socket, head) => {
        void handleUpgrade(request, socket, head);
      });
    },

    broadcastBall,
    broadcastLeaderboard,
    broadcastChat,
    broadcastCommentary,

    clientCount(matchId) {
      if (matchId) return rooms.get(matchId)?.size ?? 0;
      let total = 0;
      for (const room of rooms.values()) total += room.size;
      return total;
    },

    async close() {
      clearInterval(heartbeat);
      for (const room of rooms.values()) {
        for (const client of room) client.ws.terminate();
      }
      rooms.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  };
}
