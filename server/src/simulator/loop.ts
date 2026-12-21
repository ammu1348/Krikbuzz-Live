import type { SimulatorService } from "./tick.js";

export interface SimulatorLoop {
  start(): void;
  stop(): void;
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
  onBall?: (seq: number) => void;
  onError?: (error: unknown) => void;
}): SimulatorLoop {
  let timer: NodeJS.Timeout | null = null;
  let tickInFlight = false;

  async function runTick() {
    if (tickInFlight) return; // skip this beat, never overlap
    tickInFlight = true;
    try {
      const result = await deps.simulator.tick(deps.matchId ?? "demo");
      if (result.status === "ball") deps.onBall?.(result.ball.seq);
    } catch (error) {
      (deps.onError ?? ((e) => console.error("Simulator tick failed:", e)))(error);
    } finally {
      tickInFlight = false;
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
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    get running() {
      return timer !== null;
    }
  };
}
