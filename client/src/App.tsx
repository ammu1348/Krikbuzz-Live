import { useEffect, useRef, useState } from "react";
import type {
  BallEvent,
  ChatMessage,
  LeaderboardEntry,
  Prediction,
  PredictionBucket,
  PredictionWindow,
  PublicUser,
  Scorecard,
  WsServerMessage
} from "../../shared/types";
import { LiveFeedTracker } from "./lib/liveFeed";

type ConnectionStatus = "connecting" | "live" | "reconnecting" | "disconnected";

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Reconnecting…",
  disconnected: "Disconnected"
};

// Phase 3 placeholder: initial scorecard over REST, then live balls over
// a native WebSocket (/ws?matchId=demo&since=lastSeq). Ordering and gap
// recovery live in lib/liveFeed.ts: lastSeq never advances past a
// possibly-missed ball — a jump is verified against the REST balls
// endpoint (no limit = all missed balls), and if recovery fails the
// socket reconnects with since=lastSeq so the server replays the gap.
// Reconnect uses bounded exponential backoff. Full UI arrives in Phase 7.
export default function App() {
  const [scorecard, setScorecard] = useState<Scorecard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);
  // Phase 4: minimal auth + predictions + leaderboard (full UI Phase 7).
  const [user, setUser] = useState<PublicUser | null>(() => {
    try {
      const saved = window.localStorage.getItem("krikbuzz_user");
      return saved ? (JSON.parse(saved) as PublicUser) : null;
    } catch {
      return null;
    }
  });
  const [authMode, setAuthMode] = useState<"login" | "signup">("signup");
  const [authName, setAuthName] = useState("");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [myPredictions, setMyPredictions] = useState<Prediction[]>([]);
  const [predictMessage, setPredictMessage] = useState<string | null>(null);
  // Server-computed immediate upcoming over. The client never derives
  // this from legalBalls: a first-delivery wide/no-ball locks an over
  // without changing legalBalls, so only the server (reading
  // persisted deliveries) can state the window correctly.
  const [predictionWindow, setPredictionWindow] =
    useState<PredictionWindow | null>(null);
  // Phase 5: fan chat (history over REST, live messages over WS).
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatText, setChatText] = useState("");
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatSending, setChatSending] = useState(false);
  // Phase 6: Ask the Match panel (guest-accessible).
  const [askQuestion, setAskQuestion] = useState("");
  const [askAnswer, setAskAnswer] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [askSending, setAskSending] = useState(false);
  const chatListRef = useRef<HTMLUListElement | null>(null);
  // Only auto-scroll when the reader is already near the bottom, so
  // reading older messages is never interrupted by a new arrival.
  const chatNearBottomRef = useRef(true);

  function mergeChatMessages(incoming: ChatMessage[]) {
    setChatMessages((previous) => {
      const byId = new Map(previous.map((m) => [m.id, m]));
      for (const message of incoming) byId.set(message.id, message);
      // History load and live broadcast can overlap; dedupe by id.
      return [...byId.values()].sort((a, b) => a.id - b.id).slice(-100);
    });
  }

  useEffect(() => {
    const list = chatListRef.current;
    if (list && chatNearBottomRef.current) {
      list.scrollTop = list.scrollHeight;
    }
  }, [chatMessages]);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let scorecardTimer: number | undefined;
    let attempt = 0;
    // Ball handling is serialized through this chain so a gap-fill REST
    // fetch can never apply balls out of order.
    let chain: Promise<void> = Promise.resolve();

    async function refreshPredictionWindow() {
      try {
        const res = await fetch("/api/matches/demo/predictions/window");
        if (!res.ok) return;
        const data = (await res.json()) as {
          predictionWindow: PredictionWindow;
        };
        if (!cancelled) setPredictionWindow(data.predictionWindow);
      } catch {
        // Keep the last known window; submission revalidates server-side.
      }
    }

    async function refreshScorecard() {
      try {
        const res = await fetch("/api/matches/demo/scorecard");
        if (!res.ok) throw new Error("API error");
        const card = (await res.json()) as Scorecard;
        if (cancelled) return;
        setScorecard(card);
        setError(null);
        // Every ball can move/lock the window (first delivery of an
        // over locks it, extras included), so refresh it with the
        // scorecard after each ball burst.
        void refreshPredictionWindow();
      } catch {
        if (!cancelled) setError("API not reachable — is the server running?");
      }
    }

    // Coalesce bursts (e.g. replay) into one scorecard refetch.
    function scheduleScorecardRefresh() {
      window.clearTimeout(scorecardTimer);
      scorecardTimer = window.setTimeout(() => void refreshScorecard(), 300);
    }

    const tracker = new LiveFeedTracker({
      fetchMissed: async (since) => {
        // No limit: the contract returns ALL missed balls.
        const res = await fetch(`/api/matches/demo/balls?since=${since}`);
        if (!res.ok) throw new Error("balls recovery failed");
        const data = (await res.json()) as { balls: BallEvent[] };
        return data.balls;
      },
      apply: (ball) => {
        setRecentBalls((previous) => [...previous, ball].slice(-12));
        scheduleScorecardRefresh();
      },
      onRecoveryFailed: () => {
        // lastSeq did not move; closing triggers reconnect replay
        // from since=lastSeq, which redelivers the whole gap.
        if (!cancelled) setStatus("reconnecting");
        ws?.close();
      }
    });

    function connect() {
      if (cancelled) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      tracker.resume();
      ws = new WebSocket(
        `${protocol}//${window.location.host}/ws?matchId=demo&since=${tracker.lastSeq}`
      );

      ws.onopen = () => {
        attempt = 0;
        if (!cancelled) setStatus("connecting"); // until replay completes
      };

      ws.onmessage = (event) => {
        let message: WsServerMessage;
        try {
          message = JSON.parse(event.data as string) as WsServerMessage;
        } catch {
          return;
        }
        if (message.type === "ball") {
          const ball = message;
          chain = chain.then(() => tracker.handle(ball)).then(() => undefined);
        } else if (message.type === "commentary") {
          // AI line replaces the template in place, by seq.
          if (!cancelled) {
            setRecentBalls((previous) =>
              previous.map((ball) =>
                ball.seq === message.seq
                  ? {
                      ...ball,
                      commentary: message.commentary,
                      commentarySource: message.source
                    }
                  : ball
              )
            );
          }
        } else if (message.type === "chat") {
          if (!cancelled) mergeChatMessages([message.message]);
        } else if (message.type === "leaderboard") {
          if (!cancelled) {
            setLeaderboard(message.leaderboard);
            void refreshMine();
          }
        } else if (message.type === "replay_complete") {
          if (!cancelled) {
            setStatus("live");
            setError(null);
          }
          void refreshScorecard();
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        setStatus("reconnecting");
        // Bounded exponential backoff with jitter: 1s, 2s, 4s … max 15s.
        const delay = Math.min(1000 * 2 ** attempt, 15_000) + Math.random() * 500;
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => ws?.close();
    }

    async function refreshMine() {
      const token = window.localStorage.getItem("krikbuzz_token");
      if (!token) return;
      try {
        const res = await fetch("/api/matches/demo/predictions/me", {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (!res.ok) return;
        const data = (await res.json()) as { predictions: Prediction[] };
        if (!cancelled) setMyPredictions(data.predictions);
      } catch {
        // Panel simply keeps its last known state.
      }
    }

    async function refreshChat() {
      try {
        const res = await fetch("/api/matches/demo/chat");
        if (!res.ok) return;
        const data = (await res.json()) as { messages: ChatMessage[] };
        if (!cancelled) mergeChatMessages(data.messages);
      } catch {
        // Panel simply keeps its last known state.
      }
    }

    async function refreshLeaderboard() {
      try {
        const res = await fetch("/api/matches/demo/leaderboard");
        if (!res.ok) return;
        const data = (await res.json()) as {
          leaderboard: LeaderboardEntry[];
        };
        if (!cancelled) setLeaderboard(data.leaderboard);
      } catch {
        // Panel simply keeps its last known state.
      }
    }

    async function start() {
      try {
        const res = await fetch("/api/matches/demo/scorecard");
        if (!res.ok) throw new Error("API error");
        const card = (await res.json()) as Scorecard;
        if (cancelled) return;
        setScorecard(card);
        setRecentBalls(card.lastBalls.slice(-12));
        // Seed the tracker at the scorecard's newest ball; the socket
        // then replays only what happens after this point.
        tracker.seed(
          card.lastBalls.length > 0
            ? card.lastBalls[card.lastBalls.length - 1].seq
            : 0
        );
        setError(null);
        void refreshPredictionWindow();
        void refreshLeaderboard();
        void refreshMine();
        void refreshChat();
        connect();
      } catch {
        if (cancelled) return;
        setStatus("disconnected");
        setError("API not reachable — is the server running?");
        reconnectTimer = window.setTimeout(() => void start(), 2500);
      }
    }

    void start();
    return () => {
      cancelled = true;
      window.clearTimeout(reconnectTimer);
      window.clearTimeout(scorecardTimer);
      ws?.close();
    };
  }, []);

  async function submitAuth(event: React.FormEvent) {
    event.preventDefault();
    setAuthError(null);
    try {
      const res = await fetch(`/api/auth/${authMode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          authMode === "signup"
            ? { name: authName, email: authEmail, password: authPassword }
            : { email: authEmail, password: authPassword }
        )
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error ?? "Login failed");
      }
      window.localStorage.setItem("krikbuzz_token", data.token);
      window.localStorage.setItem("krikbuzz_user", JSON.stringify(data.user));
      setUser(data.user as PublicUser);
      setAuthPassword("");
      const mineRes = await fetch("/api/matches/demo/predictions/me", {
        headers: { Authorization: `Bearer ${data.token}` }
      });
      if (mineRes.ok) {
        const mine = (await mineRes.json()) as { predictions: Prediction[] };
        setMyPredictions(mine.predictions);
      }
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : "Something went wrong"
      );
    }
  }

  function logout() {
    window.localStorage.removeItem("krikbuzz_token");
    window.localStorage.removeItem("krikbuzz_user");
    setUser(null);
    setMyPredictions([]);
    setPredictMessage(null);
    setChatError(null);
  }

  async function submitChat(event: React.FormEvent) {
    event.preventDefault();
    const token = window.localStorage.getItem("krikbuzz_token");
    const text = chatText.trim();
    if (!token || !text || chatSending) return;
    setChatSending(true);
    setChatError(null);
    try {
      const res = await fetch("/api/matches/demo/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ text })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Honest per-status message; the text stays in the box so a
        // 503/429 can simply be retried and a 422 can be edited.
        if (res.status === 422) {
          throw new Error("Your message was blocked by chat moderation.");
        }
        if (res.status === 429) {
          throw new Error("Slow down — max 5 messages every 10 seconds.");
        }
        if (res.status === 503) {
          throw new Error(
            "Chat moderation is unavailable right now, so your message was not sent. Please retry in a moment."
          );
        }
        if (res.status >= 500) {
          // Server/proxy failure (not the 503 moderation case above):
          // say plainly the server could not be reached.
          throw new Error(
            "Could not reach the server. Please retry in a moment."
          );
        }
        throw new Error(data.error ?? "Message could not be sent");
      }
      // The WS broadcast delivers it too; merge dedupes by id.
      mergeChatMessages([data.message as ChatMessage]);
      setChatText("");
      chatNearBottomRef.current = true;
    } catch (error) {
      // A thrown fetch (TypeError: server down / network lost) gets
      // the same honest unreachable message; our own Errors above
      // (422/429/503/5xx) keep their specific text.
      setChatError(
        error instanceof TypeError
          ? "Could not reach the server. Please retry in a moment."
          : error instanceof Error
            ? error.message
            : "Message could not be sent"
      );
    } finally {
      setChatSending(false);
    }
  }

  // The immediate upcoming over, exactly as the server computed it
  // from persisted deliveries. Locked/absent window = no buttons.
  const nextTarget =
    predictionWindow && !predictionWindow.locked
      ? { innings: predictionWindow.innings, over: predictionWindow.over }
      : null;

  async function submitAsk(questionOverride?: string) {
    const question = (questionOverride ?? askQuestion).trim();
    if (!question || askSending) return;
    if (questionOverride) setAskQuestion(questionOverride);
    setAskSending(true);
    setAskError(null);
    try {
      const res = await fetch("/api/matches/demo/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 429) {
          throw new Error("Too many questions — please wait a minute and retry.");
        }
        if (res.status >= 500) {
          throw new Error("Could not reach the server. Please retry in a moment.");
        }
        throw new Error(data.error ?? "Question could not be answered");
      }
      setAskAnswer(data.answer as string);
    } catch (error) {
      setAskError(
        error instanceof TypeError
          ? "Could not reach the server. Please retry in a moment."
          : error instanceof Error
            ? error.message
            : "Question could not be answered"
      );
    } finally {
      setAskSending(false);
    }
  }

  async function submitPrediction(bucket: PredictionBucket) {
    const token = window.localStorage.getItem("krikbuzz_token");
    if (!token || !nextTarget) return;
    setPredictMessage(null);
    try {
      const res = await fetch("/api/matches/demo/predictions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ ...nextTarget, bucket })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error ?? "Prediction failed");
      }
      setPredictMessage(
        `Prediction saved: innings ${nextTarget.innings}, over ${nextTarget.over}, ${bucket} runs.`
      );
      setMyPredictions((previous) => [data.prediction, ...previous]);
    } catch (error) {
      setPredictMessage(
        error instanceof Error ? error.message : "Prediction failed"
      );
      // The over may have just locked (first delivery committed):
      // pull the server's current window so the panel moves on.
      try {
        const res = await fetch("/api/matches/demo/predictions/window");
        if (res.ok) {
          const data = (await res.json()) as {
            predictionWindow: PredictionWindow;
          };
          setPredictionWindow(data.predictionWindow);
        }
      } catch {
        // Message above already explains the rejection honestly.
      }
    }
  }

  const current = scorecard?.currentInnings;
  const match = scorecard?.match;
  const battingName =
    current?.battingTeam === "EME" ? match?.teamA : match?.teamB;

  return (
    <main className="min-h-screen bg-pitch text-ivory">
      <section className="mx-auto max-w-3xl px-6 py-16">
        <p className="text-sm font-semibold uppercase tracking-widest text-emerald2">
          Simulated T20 Match · Fictional Teams
        </p>
        <h1 className="mt-3 text-5xl font-bold">Krikbuzz Live</h1>
        <p className="mt-4 text-lg text-ivory/80">
          Emerald City XI vs Harbor Royals. Fictional teams and players,
          simulated ball by ball.
        </p>

        <p
          className={`mt-8 inline-block rounded-full border px-4 py-2 text-sm ${
            status === "live"
              ? "border-emerald2 text-emerald2"
              : "border-trophy text-trophy"
          }`}
          role="status"
        >
          {status === "live" ? "● " : "○ "}
          {STATUS_LABEL[status]}
        </p>

        {error && (
          <p className="ml-3 mt-8 inline-block rounded-full border border-wicket px-4 py-2 text-sm">
            {error}
          </p>
        )}

        {match && current && (
          <div className="mt-10 rounded-2xl bg-surface p-6">
            <p className="text-sm uppercase tracking-widest text-ivory/60">
              Game {match.gameNo} · Innings {current.innings} · {match.status}
            </p>
            <p className="mt-2 text-4xl font-bold">
              {battingName} {current.score}/{current.wickets}
              <span className="ml-3 text-xl font-normal text-ivory/70">
                ({current.overs} overs)
              </span>
            </p>
            {current.target !== null && current.innings === 2 && (
              <p className="mt-2 text-ivory/80">
                Target {current.target}
                {current.requiredRunRate !== null &&
                  ` · Required run rate ${current.requiredRunRate}`}
              </p>
            )}
            {match.result && (
              <p className="mt-2 font-semibold text-trophy">{match.result}</p>
            )}
            <div className="mt-6 grid gap-2 text-ivory/90">
              <p>
                Striker: {current.striker?.name ?? "—"} · Non-striker:{" "}
                {current.nonStriker?.name ?? "—"}
              </p>
              <p>Bowler: {current.bowler?.name ?? "—"}</p>
              <p>
                Partnership: {current.partnership.runs} runs off{" "}
                {current.partnership.legalBalls} balls
              </p>
            </div>

            <h2 className="mt-8 text-sm font-semibold uppercase tracking-widest text-emerald2">
              Recent balls
            </h2>
            <ul className="mt-3 space-y-2">
              {recentBalls
                .slice()
                .reverse()
                .map((ball) => (
                  <li key={ball.seq} className="text-ivory/90">
                    <span className="mr-2 rounded bg-pitch px-2 py-0.5 text-xs">
                      {ball.isWicket
                        ? "W"
                        : ball.extrasType === "wide"
                          ? "Wd"
                          : ball.extrasType === "no_ball"
                            ? "Nb"
                            : ball.totalRuns}
                    </span>
                    {ball.commentary}{" "}
                    <span
                      className={`ml-1 rounded-full border px-2 py-0.5 text-xs ${
                        ball.commentarySource === "ai"
                          ? "border-emerald2 text-emerald2"
                          : "border-ivory/40 text-ivory/60"
                      }`}
                      title={
                        ball.commentarySource === "ai"
                          ? "AI commentary, validated against the ball facts"
                          : "Instant template commentary; an AI line may replace it"
                      }
                    >
                      {ball.commentarySource === "ai" ? "AI" : "Template"}
                    </span>
                  </li>
                ))}
              {recentBalls.length === 0 && (
                <li className="text-ivory/60">Waiting for the next delivery…</li>
              )}
            </ul>
          </div>
        )}

        <div className="mt-10 rounded-2xl bg-surface p-6">
          <h2 className="text-sm font-semibold uppercase tracking-widest text-emerald2">
            Predict the next over
          </h2>
          {!user && (
            <form onSubmit={submitAuth} className="mt-4 grid gap-3">
              <p className="text-ivory/80">
                {authMode === "signup"
                  ? "Create a free account to predict."
                  : "Log in to predict."}
              </p>
              {authMode === "signup" && (
                <label className="grid gap-1 text-sm">
                  Name
                  <input
                    className="rounded bg-pitch px-3 py-2 text-ivory"
                    value={authName}
                    onChange={(e) => setAuthName(e.target.value)}
                    required
                    autoComplete="name"
                  />
                </label>
              )}
              <label className="grid gap-1 text-sm">
                Email
                <input
                  className="rounded bg-pitch px-3 py-2 text-ivory"
                  type="email"
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                  required
                  autoComplete="email"
                />
              </label>
              <label className="grid gap-1 text-sm">
                Password
                <input
                  className="rounded bg-pitch px-3 py-2 text-ivory"
                  type="password"
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                  required
                  minLength={8}
                  autoComplete={
                    authMode === "signup" ? "new-password" : "current-password"
                  }
                />
              </label>
              {authError && <p className="text-wicket">{authError}</p>}
              <div className="flex gap-3">
                <button
                  type="submit"
                  className="rounded-full bg-emerald2 px-5 py-2 font-semibold text-pitch"
                >
                  {authMode === "signup" ? "Sign up" : "Log in"}
                </button>
                <button
                  type="button"
                  className="rounded-full border border-ivory/40 px-5 py-2"
                  onClick={() =>
                    setAuthMode(authMode === "signup" ? "login" : "signup")
                  }
                >
                  {authMode === "signup"
                    ? "Already have an account? Log in"
                    : "New here? Sign up"}
                </button>
              </div>
            </form>
          )}
          {user && (
            <div className="mt-4">
              <p className="text-ivory/80">
                Signed in as {user.name} ({user.role}).{" "}
                <button type="button" className="underline" onClick={logout}>
                  Log out
                </button>
              </p>
              {nextTarget ? (
                <>
                  <p className="mt-3">
                    How many runs in innings {nextTarget.innings}, over{" "}
                    {nextTarget.over}? Correct bucket earns 10 points,
                    adjacent bucket 3.
                  </p>
                  <div className="mt-3 flex gap-3">
                    {(["0-5", "6-10", "11+"] as PredictionBucket[]).map(
                      (bucket) => (
                        <button
                          key={bucket}
                          type="button"
                          className="rounded-full border border-emerald2 px-5 py-2 font-semibold text-emerald2"
                          onClick={() => void submitPrediction(bucket)}
                          aria-label={`Predict ${bucket} runs in over ${nextTarget.over}`}
                        >
                          {bucket}
                        </button>
                      )
                    )}
                  </div>
                </>
              ) : (
                <p className="mt-3 text-ivory/70">
                  No over is open for prediction right now.
                </p>
              )}
              {predictMessage && (
                <p className="mt-3 text-trophy" role="status">
                  {predictMessage}
                </p>
              )}
              <h3 className="mt-6 text-sm font-semibold uppercase tracking-widest text-emerald2">
                My predictions
              </h3>
              <ul className="mt-2 space-y-1 text-ivory/90">
                {myPredictions.slice(0, 10).map((prediction) => (
                  <li key={prediction.id}>
                    Game {prediction.gameNo} · Innings {prediction.innings} ·
                    Over {prediction.over} · Picked {prediction.bucket} ·{" "}
                    {prediction.points === null
                      ? "Pending"
                      : prediction.actualRuns === null
                        ? `Void (innings ended) · ${prediction.points} pts`
                        : `Over made ${prediction.actualRuns} · ${prediction.points} pts`}
                  </li>
                ))}
                {myPredictions.length === 0 && (
                  <li className="text-ivory/60">No predictions yet.</li>
                )}
              </ul>
            </div>
          )}
        </div>

        <div className="mt-10 rounded-2xl bg-surface p-6">
          <h2 className="text-sm font-semibold uppercase tracking-widest text-emerald2">
            Leaderboard
          </h2>
          {leaderboard.length === 0 ? (
            <p className="mt-3 text-ivory/60">
              No settled predictions yet — be the first on the board.
            </p>
          ) : (
            <ol className="mt-3 space-y-1 text-ivory/90">
              {leaderboard.map((entry) => (
                <li key={entry.userId}>
                  {entry.rank}. {entry.name} — {entry.totalPoints} pts (
                  {entry.correctCount} correct, {entry.settledCount} settled)
                </li>
              ))}
            </ol>
          )}
        </div>


        <div className="mt-10 rounded-2xl bg-surface p-6">
          <h2 className="text-sm font-semibold uppercase tracking-widest text-emerald2">
            Ask the Match
          </h2>
          <p className="mt-3 text-ivory/80">
            Ask about the score, target, top scorer, best bowler, last
            over, partnership, recent wickets or the leaderboard.
            Answers come from the match data, never from AI guessing.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {[
              "What is the score?",
              "Who is the top scorer?",
              "What happened in the last over?",
              "Who is leading the leaderboard?"
            ].map((example) => (
              <button
                key={example}
                type="button"
                className="rounded-full border border-ivory/40 px-3 py-1 text-sm text-ivory/80"
                onClick={() => void submitAsk(example)}
              >
                {example}
              </button>
            ))}
          </div>
          <form
            className="mt-4 grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void submitAsk();
            }}
          >
            <label className="grid gap-1 text-sm">
              Your question
              <input
                className="rounded bg-pitch px-3 py-2 text-ivory"
                value={askQuestion}
                onChange={(e) => setAskQuestion(e.target.value)}
                maxLength={300}
                placeholder="e.g. How many runs are needed to win?"
                aria-label="Ask the Match question"
              />
            </label>
            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={askSending || askQuestion.trim().length === 0}
                className="rounded-full bg-emerald2 px-5 py-2 font-semibold text-pitch disabled:opacity-50"
              >
                {askSending ? "Thinking…" : "Ask"}
              </button>
              <span className="text-sm text-ivory/60">
                {askQuestion.length}/300 · no login needed
              </span>
            </div>
            {askError && (
              <p className="text-wicket" role="alert">
                {askError}
              </p>
            )}
            {askAnswer && !askError && (
              <p className="mt-2 text-ivory/90" role="status">
                {askAnswer}
              </p>
            )}
          </form>
        </div>

        <div className="mt-10 rounded-2xl bg-surface p-6">
          <h2 className="text-sm font-semibold uppercase tracking-widest text-emerald2">
            Fan chat
          </h2>
          <ul
            ref={chatListRef}
            className="mt-4 max-h-80 space-y-2 overflow-y-auto pr-1"
            aria-live="polite"
            onScroll={(e) => {
              const el = e.currentTarget;
              chatNearBottomRef.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 120;
            }}
          >
            {chatMessages.map((message) => (
              <li key={message.id} className="text-ivory/90">
                <span className="font-semibold text-emerald2">
                  {message.authorName}
                </span>{" "}
                {/* Rendered as text only: React escapes it, so chat
                    can never inject HTML or scripts. */}
                <span>{message.text}</span>
              </li>
            ))}
            {chatMessages.length === 0 && (
              <li className="text-ivory/60">
                No messages yet — say something about the match.
              </li>
            )}
          </ul>
          {user ? (
            <form onSubmit={submitChat} className="mt-4 grid gap-2">
              <label className="grid gap-1 text-sm">
                Message
                <input
                  className="rounded bg-pitch px-3 py-2 text-ivory"
                  value={chatText}
                  onChange={(e) => setChatText(e.target.value)}
                  maxLength={500}
                  placeholder="Cheer for your team…"
                  aria-label="Chat message"
                />
              </label>
              <div className="flex items-center gap-3">
                <button
                  type="submit"
                  disabled={chatSending || chatText.trim().length === 0}
                  className="rounded-full bg-emerald2 px-5 py-2 font-semibold text-pitch disabled:opacity-50"
                >
                  {chatSending ? "Checking…" : "Send"}
                </button>
                <span className="text-sm text-ivory/60">
                  {chatText.length}/500 · max 5 messages every 10 seconds ·
                  every message is moderated
                </span>
              </div>
              {chatError && (
                <p className="text-wicket" role="alert">
                  {chatError}
                </p>
              )}
            </form>
          ) : (
            <p className="mt-4 text-ivory/80">
              Log in above to join the chat. Reading is open to everyone.
            </p>
          )}
        </div>

        {!match && !error && (
          <p className="mt-8 inline-block rounded-full border border-emerald2 px-4 py-2 text-sm">
            Loading live score…
          </p>
        )}
      </section>
    </main>
  );
}
