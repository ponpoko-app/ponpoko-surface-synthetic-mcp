import type { WorkerProgress } from "./agent-progress.ts";

export interface LineMetricsTracker {
  rememberInitial: (normPath: string, priorContent: string | null) => void;
  initialLines: (normPath: string) => number;
  update: (normPath: string, nextContent: string) => void;
}

export function createLineMetricsTracker(progress: WorkerProgress): LineMetricsTracker {
  const initialLinesByFile = new Map<string, number>();
  const currentLinesByFile = new Map<string, number>();
  return {
    rememberInitial(normPath, priorContent) {
      if (initialLinesByFile.has(normPath)) return;
      initialLinesByFile.set(normPath, priorContent === null ? 0 : priorContent.split("\n").length);
    },
    initialLines(normPath) {
      return initialLinesByFile.get(normPath) ?? 0;
    },
    update(normPath, nextContent) {
      const currentLines = nextContent.split("\n").length;
      currentLinesByFile.set(normPath, currentLines);
      let totalDelta = 0;
      let best: { path: string; delta: number; initial: number; current: number } | null = null;
      for (const [p, cur] of currentLinesByFile.entries()) {
        const init = initialLinesByFile.get(p) ?? 0;
        const delta = cur - init;
        totalDelta += delta;
        if (delta > 0 && (!best || delta > best.delta)) {
          best = { path: p, delta, initial: init, current: cur };
        }
      }
      progress.net_lines_delta = totalDelta;
      progress.largest_growth_file = best && best.delta >= 50
        ? `${best.path} (+${best.delta}, ${best.initial}->${best.current})`
        : null;
    },
  };
}
