const activeControllers = new Map<string, AbortController>();

export function registerSessionSignal(sessionId: string): AbortController {
  const existing = activeControllers.get(sessionId);
  if (existing && !existing.signal.aborted) return existing;
  const controller = new AbortController();
  activeControllers.set(sessionId, controller);
  return controller;
}

export function abortSession(sessionId: string): boolean {
  const controller = activeControllers.get(sessionId);
  if (!controller) return false;
  if (!controller.signal.aborted) {
    controller.abort(new Error("Worker cancelled by frontier."));
  }
  return true;
}

export function clearSessionSignal(sessionId: string): void {
  activeControllers.delete(sessionId);
}
