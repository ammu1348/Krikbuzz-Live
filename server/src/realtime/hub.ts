import type { IncomingMessage, Server } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { BallEvent, ChatMessage, InningsSummary, LeaderboardEntry } from "../../../shared/types.js";
import type { MatchRepository } from "../db/repositories/matches.js";
import { recordSecurityEvent } from "../security/events.js";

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
  /**
   * Max simultaneous clients per IP (Phase 9C flood guard). Default
   * 60: the 50-client load test from one IP still passes with
   * headroom for a browser tab or two.
   */
  maxClientsPerIp?: number;
  /** Max simultaneous clients overall (Phase 9C audit). Default 200. */
  maxClientsTotal?: number;
  /** Max client->server message bytes; clients send nothing normally. */
  maxPayloadBytes?: number;
  /** Close a client whose unsent buffer grows past this many bytes. */
  maxBufferedBytes?: number;
  /** Balls read from the DB per replay page. */
  replayBatchSize?: number;
  /**
   * Honour x-forwarded-for for the per-IP limit. Default false:
   * direct clients can put anything in that header, so trusting it
   * unconditionally lets them spoof a fresh IP per connection and
   * evade the limit. Enable only behind exactly one trusted proxy
   * that appends the real client IP (Render in production; mirrors
   * Express `trust proxy: 1` in app.ts). See resolveClientIp.
   */
  trustProxy?: boolean;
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
  /** Broadcast a persisted innings summary (Phase 9 bonus). */
  broadcastSummary(summary: InningsSummary): void;
  /**
   * Established clients, optionally for one match. Pending upgrades
   * holding a reserved slot are not counted (admin connectedFans).
   */
  clientCount(matchId?: string): number;
  /** Stop heartbeat, terminate clients, close the WS server. */
  close(): Promise<void>;
}

interface ClientState {
  ws: WebSocket;
  matchId: string;
  ip: string;
  /**
   * Release this client's reserved connection slot (per-IP + total).
   * Idempotent: close/error/heartbeat/drop may all fire for one
   * client, but the slot is freed exactly once.
   */
  releaseSlot: () => void;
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

/**
 * Normalise one IP candidate, or return null if it is not a plain
 * IP literal. Length-capped before validation (longest textual form
 * is an IPv4-mapped IPv6 address, 45 chars), brackets/zone stripped,
 * lower-cased, and IPv4-mapped IPv6 folded to IPv4 so the same
 * client always lands in the same per-IP bucket.
 */
function normaliseIp(value: string | undefined): string | null {
  if (!value) return null;
  let candidate = value.trim().toLowerCase();
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  const zoneIndex = candidate.indexOf("%");
  if (zoneIndex !== -1) candidate = candidate.slice(0, zoneIndex);
  if (!candidate || candidate.length > 45 || isIP(candidate) === 0) {
    return null;
  }
  if (candidate.startsWith("::ffff:") && isIP(candidate.slice(7)) === 4) {
    return candidate.slice(7);
  }
  return candidate;
}

/**
 * Client IP for the per-IP connection limit.
 *
 * Without a trusted proxy, x-forwarded-for is attacker-controlled
 * and ignored entirely; the TCP peer address is the only truth.
 *
 * With trustProxy (exactly one trusted hop, Render in production —
 * the same assumption as Express `trust proxy: 1` in app.ts): the
 * proxy appends the client IP it actually saw to any
 * x-forwarded-for the client sent, so the header arrives as
 * [spoofed..., realClient]. The LAST entry is therefore the real
 * client (this is the "first untrusted address from the right" that
 * trust-proxy=1 resolves to); every entry to its left may be
 * spoofed and is never used, not even as a fallback. If the last
 * entry is missing/invalid we fall back to the TCP peer (the
 * proxy), which buckets those clients together — fail-closed for
 * the limit rather than trusting a spoofable entry.
 */
export function resolveClientIp(
  headers: IncomingMessage["headers"],
  remoteAddress: string | undefined,
  trustProxy: boolean
): string {
  const peer = normaliseIp(remoteAddress) ?? "unknown";
  if (!trustProxy) return peer;
  const forwarded = headers["x-forwarded-for"];
  const header = Array.isArray(forwarded)
    ? forwarded[forwarded.length - 1]
    : forwarded;
  if (!header) return peer;
  // Only the segment after the final comma matters; slicing it out
  // avoids splitting a potentially long spoofed prefix.
  const lastEntry = header.slice(header.lastIndexOf(",") + 1);
  return normaliseIp(lastEntry) ?? peer;
}

function rejectUpgrade(socket: Duplex, status: number, message: string) {
  recordSecurityEvent("wsRejections");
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

  const maxClientsPerIp = deps.options?.maxClientsPerIp ?? 60;
  const maxClientsTotal = deps.options?.maxClientsTotal ?? 200;
  const trustProxy = deps.options?.trustProxy ?? false;
  const maxPayloadBytes = deps.options?.maxPayloadBytes ?? 16_384;
  // maxPayload caps client->server frames: fans never need to send
  // anything, so a giant frame is abuse, not a feature.
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxPayloadBytes });
  const rooms = new Map<string, Set<ClientState>>();

  /**
   * Connection-slot reservations, counted separately from `rooms`.
   * A slot is reserved synchronously when an upgrade arrives —
   * before the async match lookup — and held until the client
   * disconnects or the upgrade fails. Counting only established
   * room members (the old behaviour) let any number of concurrent
   * upgrades pass the limit check while they were all still
   * awaiting the match lookup. `rooms`/`clientCount` still count
   * established clients only, so admin connectedFans never includes
   * half-open upgrades.
   */
  let reservedTotal = 0;
  const reservedByIp = new Map<string, number>();
  const activeReservations = new Set<() => void>();
  let hubClosed = false;

  /**
   * Atomically (synchronously, no await between check and count)
   * reserve one per-IP + total slot. Returns an idempotent release
   * function, or null when either limit is already reached.
   */
  function tryReserveSlot(ip: string): (() => void) | null {
    if (reservedTotal >= maxClientsTotal) return null;
    if ((reservedByIp.get(ip) ?? 0) >= maxClientsPerIp) return null;
    reservedTotal += 1;
    reservedByIp.set(ip, (reservedByIp.get(ip) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return; // double-release must not free others' slots
      released = true;
      activeReservations.delete(release);
      reservedTotal -= 1;
      const remaining = (reservedByIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) reservedByIp.delete(ip);
      else reservedByIp.set(ip, remaining);
    };
    activeReservations.add(release);
    return release;
  }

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
    // Every exit path funnels through here (close, error, heartbeat
    // termination, slow-client drop, dead socket found on send), so
    // releasing here covers them all; release itself is idempotent.
    client.releaseSlot();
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

  function broadcastSummary(summary: InningsSummary) {
    broadcastToRoom(
      summary.matchId,
      JSON.stringify({ type: "summary", matchId: summary.matchId, summary })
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

    // Origin validation (Phase 9C): browsers always send Origin on
    // WS upgrades; a cross-origin page must not open our feed.
    // Non-browser clients (load test, curl) send no Origin and are
    // allowed — the feed is public read-only data either way.
    const origin = request.headers.origin;
    if (origin) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = null;
      }
      if (!originHost || originHost !== request.headers.host) {
        return rejectUpgrade(socket, 403, "Origin not allowed");
      }
    }

    if (hubClosed) {
      return rejectUpgrade(socket, 503, "Server shutting down");
    }

    const ip = resolveClientIp(
      request.headers,
      request.socket.remoteAddress,
      trustProxy
    );
    // Reserve the slot SYNCHRONOUSLY, before the first await below.
    // Everything up to here runs in the upgrade event's tick, so
    // concurrent upgrades are serialised through tryReserveSlot and
    // cannot all observe the same pre-limit count.
    const releaseSlot = tryReserveSlot(ip);
    if (!releaseSlot) {
      return rejectUpgrade(socket, 429, "Too many connections");
    }

    // If the TCP socket dies while we await the match lookup (or at
    // any later point), free the slot immediately instead of leaking
    // it until the lookup settles. After establishment, removeClient
    // also drops the room entry; release is idempotent either way.
    let established: ClientState | null = null;
    let socketGone = false;
    const onSocketGone = () => {
      socketGone = true;
      if (established) removeClient(established);
      else releaseSlot();
    };
    socket.once("close", onSocketGone);
    socket.once("error", onSocketGone);

    // Reject + release in the same tick: the freed slot is visible
    // to the next upgrade, and no upgrade can interleave between.
    const fail = (status: number, message: string) => {
      releaseSlot();
      rejectUpgrade(socket, status, message);
    };

    let match;
    try {
      match = await deps.matches.getMatchSummary(matchId);
    } catch {
      if (!socketGone) fail(500, "could not load match");
      else releaseSlot();
      return;
    }
    if (socketGone || socket.destroyed) {
      // Client vanished during the lookup; nothing to upgrade.
      releaseSlot();
      socket.destroy();
      return;
    }
    if (hubClosed) return fail(503, "Server shutting down");
    if (!match) return fail(404, "Match not found");

    // ws handleUpgrade is synchronous when no verifyClient is set:
    // it either invokes the callback (upgraded) or aborts the
    // handshake itself (bad key/version/method, socket no longer
    // readable/writable, server closing) without invoking it.
    let upgraded = false;
    try {
      wss.handleUpgrade(request, socket, head, (ws) => {
        upgraded = true;
        const client: ClientState = {
          ws,
          matchId,
          ip,
          releaseSlot,
          mode: "replaying",
          buffer: [],
          lastSentSeq: since,
          alive: true
        };
        established = client;
        // Register BEFORE reading history: from this moment live balls
        // for this match are buffered for this client, not lost.
        roomFor(matchId).add(client);

        ws.on("pong", () => {
          client.alive = true;
        });
        // Fans never send application messages; count and ignore any
        // that arrive (oversized frames are cut by maxPayload).
        ws.on("message", () => {
          recordSecurityEvent("wsRejections");
        });
        ws.on("close", () => removeClient(client));
        ws.on("error", () => removeClient(client));

        try {
          ws.send(JSON.stringify({ type: "connected", matchId, since }));
        } catch {
          dropClient(client, 1011, "connection failed, reconnect to retry");
          return;
        }

        replay(client, since).catch(() => {
          dropClient(client, 1011, "replay failed, reconnect to retry");
        });
      });
    } catch {
      // handleUpgrade threw (e.g. called twice on one socket):
      // never leak the reservation on an upgrade failure.
      if (established) removeClient(established);
      else releaseSlot();
      socket.destroy();
      return;
    }
    if (!upgraded) {
      // Handshake aborted by ws; it already wrote the error and
      // destroyed the socket. Free the slot now rather than waiting
      // for the socket close event.
      releaseSlot();
    }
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
    broadcastSummary,

    clientCount(matchId) {
      if (matchId) return rooms.get(matchId)?.size ?? 0;
      let total = 0;
      for (const room of rooms.values()) total += room.size;
      return total;
    },

    async close() {
      hubClosed = true;
      clearInterval(heartbeat);
      for (const room of rooms.values()) {
        for (const client of room) client.ws.terminate();
      }
      rooms.clear();
      // Free every slot, including upgrades still awaiting their
      // match lookup (they bail on hubClosed when it settles, and
      // release is idempotent). Established clients' later
      // close/error events then release nothing a second time.
      for (const release of [...activeReservations]) release();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  };
}
