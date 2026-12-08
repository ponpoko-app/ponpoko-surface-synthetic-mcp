export const EXIT_GRACE_MS = 60_000;

export interface ShutdownOptions {
  graceMs: number;
  pending: () => number;
  interrupt: () => void;
  finish: () => void;
  now?: () => number;
  schedule?: (tick: () => void, delayMs: number) => void;
  pollMs?: number;
}

export interface ShutdownController {
  request: () => void;
  check: () => void;
}

export function createShutdown(options: ShutdownOptions): ShutdownController {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((tick, delayMs) => {
    const timer = setTimeout(tick, delayMs);
    timer.unref?.();
  });
  const pollMs = options.pollMs ?? 200;
  let deadline: number | null = null;

  const finish = () => {
    options.interrupt();
    options.finish();
  };

  const check = () => {
    if (deadline === null) return;
    if (options.pending() === 0) {
      options.finish();
      return;
    }
    if (now() >= deadline) {
      finish();
      return;
    }
    schedule(check, pollMs);
  };

  return {
    request() {
      if (deadline !== null) return;
      deadline = now() + options.graceMs;
      check();
    },
    check() {
      check();
    },
  };
}
