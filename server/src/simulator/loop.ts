import type { PublishBall, SimulatorService } from "./tick.js";

export interface SimulatorLoop {
  start(): void;
  /** Stop the timer and wait for any in-flight tick to finish. */
  stop(): Promise<void>;
  readonly running: boolean;
}

/**
 * Auto simulator: ticks every `intervalMs` (default 2500) whether or not
 * any client is connected. A tick never overlaps the previous one: if a
 * tick is still running when the timer fires, that beat is skipped.
 * There is deliberately no pause control in this phase, so the demo can
 * never be stopped by an admin action during evaluation.
 */
export function createSimulatorLoop(deps: {
  simulator: SimulatorService;
  intervalMs: number;
  matchId?: string;
  /** Called with the committed ball, after the DB transaction. */
  onBall?: PublishBall;
  onError?: (error: unknown) => void;
}): SimulatorLoop {
  let timer: NodeJS.Timeout | null = null;
  let tickInFlight: Promise<void> | null = null;

  async function runTick() {
    if (tickInFlight) return; // skip this beat, never overlap
    const tick = (async () => {
    try {
      // Serialized with admin-triggered ticks: broadcast order always
      // matches seq order (see tickAndPublish in tick.ts).
      await deps.simulator.tickAndPublish(
        deps.matchId ?? "demo",
        deps.onBall ?? (() => undefined)
      );
    } catch (error) {
      (deps.onError ?? ((e) => console.error("Simulator tick failed:", e)))(error);
    }
    })();
    tickInFlight = tick;
    try {
      await tick;
    } finally {
      if (tickInFlight === tick) tickInFlight = null;
    }
  }

  return {
    start() {
      if (timer) return;
      // First ball quickly after boot, then on the fixed interval.
      void runTick();
      timer = setInterval(() => void runTick(), deps.intervalMs);
      timer.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      // Wait for an in-flight tick so shutdown lease release cannot
      // race a tick that is about to re-acquire the lease.
      if (tickInFlight) await tickInFlight;
    },
    get running() {
      return timer !== null;
    }
  };
}
