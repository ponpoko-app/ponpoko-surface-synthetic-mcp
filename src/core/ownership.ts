export function normalizeOwnedPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globRegex(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += /[\\^$.|+()[\]{}]/.test(char) ? `\\${char}` : char;
    }
  }
  return new RegExp(`${source}$`);
}

export function matchesOwnedPath(path: string, pattern: string): boolean {
  const candidate = normalizeOwnedPath(path);
  const owned = normalizeOwnedPath(pattern);
  if (!candidate || !owned) return false;
  if (!/[?*]/.test(owned)) return candidate === owned || candidate.startsWith(`${owned}/`);
  return globRegex(owned).test(candidate);
}

export function isOutsideOwnedPaths(path: string, ownedPaths?: string[]): boolean {
  if (!ownedPaths?.length) return false;
  return !ownedPaths.some((pattern) => matchesOwnedPath(path, pattern));
}

export function outsideOwnedPaths(changedFiles: string[], ownedPaths?: string[]): string[] {
  return changedFiles.filter((file) => isOutsideOwnedPaths(file, ownedPaths));
}

export function extendOwnedPaths(current: string[] | undefined, additions?: string[]): string[] | undefined {
  if (!current?.length || !additions?.length) return current;
  return [...new Set([...current, ...additions])];
}
