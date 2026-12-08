import { statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

export interface BinaryIdentity {
  ino: number;
  mtimeMs: number;
  size: number;
}

export interface BinaryWatcherHandle {
  checkNow: () => boolean;
  close: () => void;
}

export function isCompiledSurfaceBinary(execPath = process.execPath): boolean {
  const name = basename(execPath).toLowerCase();
  return name !== "bun" && name !== "bun.exe" && name !== "node" && name !== "node.exe";
}

export function readBinaryIdentity(filePath: string): BinaryIdentity | null {
  try {
    const st = statSync(filePath);
    return { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

export function hasBinaryChanged(filePath: string, initial: BinaryIdentity): boolean {
  const current = readBinaryIdentity(filePath);
  if (!current) return true;
  return current.ino !== initial.ino || current.mtimeMs !== initial.mtimeMs || current.size !== initial.size;
}

export function watchSelfBinary(options: {
  execPath: string;
  onReplaced: () => void;
  debounceMs?: number;
}): BinaryWatcherHandle | null {
  const initial = readBinaryIdentity(options.execPath);
  if (!initial) return null;

  const binDir = dirname(options.execPath);
  const surfaceDir = dirname(binDir);
  const surfacesParent = dirname(surfaceDir);
  const surfaceName = basename(surfaceDir);
  const binName = basename(options.execPath);
  const debounceMs = Math.max(0, options.debounceMs ?? 100);

  let closed = false;
  let triggered = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const watchers: FSWatcher[] = [];

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    while (watchers.length) {
      try {
        watchers.pop()!.close();
      } catch {}
    }
  };

  const checkNow = (): boolean => {
    if (triggered || closed) return triggered;
    if (!hasBinaryChanged(options.execPath, initial)) return false;
    triggered = true;
    close();
    options.onReplaced();
    return true;
  };

  const scheduleCheck = () => {
    if (closed || triggered) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      checkNow();
    }, debounceMs);
    timer.unref?.();
  };

  const addWatcher = (dir: string, filter?: (filename: string | null) => boolean) => {
    try {
      const watcher = watch(dir, { persistent: false }, (_event, filename) => {
        const name = typeof filename === "string" ? filename : null;
        if (filter && name !== null && !filter(name)) return;
        scheduleCheck();
      });
      watcher.on("error", () => {});
      watchers.push(watcher);
    } catch {}
  };

  // Watch bin/ for in-place binary replacement (zero-CPU OS kqueue/inotify/ReadDirectoryChangesW).
  addWatcher(binDir, (name) => name === binName);

  // Also watch the parent surfaces/ directory when running from .../surfaces/<id>/bin/<cli>
  // so atomic directory swaps (rename live -> old, rename next -> live) trigger immediately.
  if (basename(binDir) === "bin" && surfacesParent !== surfaceDir && surfaceName) {
    addWatcher(surfacesParent, (name) => name === surfaceName);
  }

  return { checkNow, close };
}
