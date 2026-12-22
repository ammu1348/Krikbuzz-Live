import { useEffect, useState } from "react";
import type { Scorecard } from "../../../shared/types";

/**
 * Phase 9B offline support.
 *
 * The last PUBLIC scorecard (no auth, no private data — the same
 * payload guests see) is kept in localStorage with its save time.
 * When the API is unreachable the UI shows it under an explicit
 * "Offline — last updated …" label; it is never presented as live.
 * JWTs, predictions, chat and admin data are never stored here.
 */

export const OFFLINE_SCORECARD_KEY = "krikbuzz_last_scorecard";

export interface OfflineScorecard {
  savedAt: string;
  scorecard: Scorecard;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function saveOfflineScorecard(
  scorecard: Scorecard,
  storage: StorageLike | null = defaultStorage(),
  now: Date = new Date()
): void {
  if (!storage) return;
  try {
    const entry: OfflineScorecard = {
      savedAt: now.toISOString(),
      scorecard
    };
    storage.setItem(OFFLINE_SCORECARD_KEY, JSON.stringify(entry));
  } catch {
    // Storage full/blocked: offline copy is best-effort only.
  }
}

export function loadOfflineScorecard(
  storage: StorageLike | null = defaultStorage()
): OfflineScorecard | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(OFFLINE_SCORECARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OfflineScorecard>;
    const card = parsed.scorecard as Scorecard | undefined;
    // Minimal shape check: a corrupt/foreign entry is ignored,
    // never rendered as a score.
    if (
      typeof parsed.savedAt !== "string" ||
      Number.isNaN(Date.parse(parsed.savedAt)) ||
      !card ||
      typeof card !== "object" ||
      !card.match ||
      typeof card.match.score !== "number" ||
      !card.currentInnings ||
      !Array.isArray(card.innings)
    ) {
      return null;
    }
    return { savedAt: parsed.savedAt, scorecard: card };
  } catch {
    return null;
  }
}

/** Browser online status, updating on online/offline events. */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator === "undefined" ? true : navigator.onLine
  );
  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);
  return online;
}
