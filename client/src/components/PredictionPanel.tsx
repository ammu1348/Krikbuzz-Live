import { useState } from "react";
import type {
  Prediction,
  PredictionBucket,
  PredictionWindow,
  PublicUser
} from "../../../shared/types";
import { getToken, unreachableMessage } from "../lib/api";
import { navigate } from "../lib/router";
import { useOnlineStatus } from "../lib/offline";
import { Card } from "./ui";

/**
 * Predict-the-next-over panel. The open over comes only from the
 * server (persisted deliveries), never derived client-side: a
 * first-delivery wide/no-ball locks an over without changing
 * legalBalls, so only the server can state the window correctly.
 */
export function PredictionPanel({
  user,
  predictionWindow,
  myPredictions,
  onPredictionSaved,
  onWindowStale
}: {
  user: PublicUser | null;
  predictionWindow: PredictionWindow | null;
  myPredictions: Prediction[];
  onPredictionSaved: (prediction: Prediction) => void;
  onWindowStale: () => void;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const online = useOnlineStatus();

  const nextTarget =
    predictionWindow && !predictionWindow.locked
      ? { innings: predictionWindow.innings, over: predictionWindow.over }
      : null;

  async function submitPrediction(bucket: PredictionBucket) {
    const token = getToken();
    if (!token || !nextTarget || submitting || !online) return;
    setSubmitting(true);
    setMessage(null);
    try {
      const res = await fetch("/api/matches/demo/predictions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ ...nextTarget, bucket })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error ?? "Prediction failed");
      }
      setMessage(
        `Prediction saved: innings ${nextTarget.innings}, over ${nextTarget.over}, ${bucket} runs.`
      );
      onPredictionSaved(data.prediction as Prediction);
    } catch (error) {
      setMessage(unreachableMessage(error, "Prediction failed"));
      // The over may have just locked (first delivery committed):
      // pull the server's current window so the panel moves on.
      onWindowStale();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card title="Predict the next over" labelledBy="predict-heading">
      {!user && (
        <div className="mt-3">
          <p className="text-muted">
            Create a free account to predict each over and climb the
            leaderboard.
          </p>
          <a
            href="/auth"
            onClick={(event) => {
              event.preventDefault();
              navigate("/auth");
            }}
            className="mt-3 inline-block rounded-xl bg-emerald2 px-6 py-3 font-extrabold text-accentInk"
          >
            Sign up or log in
          </a>
        </div>
      )}
      {user && (
        <div className="mt-3">
          {nextTarget ? (
            <>
              <p>
                How many runs in innings {nextTarget.innings}, over{" "}
                {nextTarget.over}? Correct bucket earns 10 points,
                adjacent bucket 3.
              </p>
              {!online && (
                <p className="mt-2 text-muted" role="status">
                  Offline — predictions are disabled until you reconnect.
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-3">
                {(["0-5", "6-10", "11+"] as PredictionBucket[]).map(
                  (bucket) => (
                    <button
                      key={bucket}
                      type="button"
                      disabled={submitting || !online}
                      className="rounded-xl border-2 border-emerald2 px-8 py-3 text-lg font-extrabold text-accentText transition-colors hover:bg-emerald2 hover:text-accentInk disabled:opacity-50"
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
            <p className="text-muted">
              No over is open for prediction right now.
            </p>
          )}
          {message && (
            <p className="mt-3 text-trophy" role="status">
              {message}
            </p>
          )}
          <h3 className="mt-6 text-sm font-semibold uppercase tracking-widest text-accentText">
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
              <li className="text-muted">No predictions yet.</li>
            )}
          </ul>
        </div>
      )}
    </Card>
  );
}
