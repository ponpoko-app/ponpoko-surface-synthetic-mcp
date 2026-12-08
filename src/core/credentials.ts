import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getCredentialsPath } from "./paths.ts";

export interface AuthStatus {
  configured: boolean;
  source: "credentials_file" | "env" | "none";
  masked: string | null;
  credentials_path: string;
}

interface StoredCredentials {
  api_key?: string;
  updated_at?: string;
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function readStoredKey(credPath: string): string | null {
  if (!existsSync(credPath)) return null;
  try {
    const raw = readFileSync(credPath, "utf8");
    const parsed = JSON.parse(raw) as StoredCredentials;
    const key = parsed?.api_key?.trim();
    return key ? key : null;
  } catch {
    return null;
  }
}

export function resolveApiKey(env: NodeJS.ProcessEnv = process.env): {
  apiKey: string | null;
  source: "credentials_file" | "env" | "none";
} {
  const stored = readStoredKey(getCredentialsPath(env));
  if (stored) return { apiKey: stored, source: "credentials_file" };

  const fromEnv = env.SYNTHETIC_API_KEY?.trim();
  if (fromEnv) return { apiKey: fromEnv, source: "env" };

  return { apiKey: null, source: "none" };
}

export function getAuthStatus(env: NodeJS.ProcessEnv = process.env): AuthStatus {
  const credentials_path = getCredentialsPath(env);
  const { apiKey, source } = resolveApiKey(env);
  return {
    configured: Boolean(apiKey),
    source,
    masked: apiKey ? maskApiKey(apiKey) : null,
    credentials_path,
  };
}

export function saveApiKey(apiKey: string, env: NodeJS.ProcessEnv = process.env): AuthStatus {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error("API key must not be empty");
  }
  const credPath = getCredentialsPath(env);
  mkdirSync(dirname(credPath), { recursive: true });
  const payload: StoredCredentials = {
    api_key: trimmed,
    updated_at: new Date().toISOString(),
  };
  writeFileSync(credPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(credPath, 0o600);
  }
  return getAuthStatus(env);
}

export function clearApiKey(env: NodeJS.ProcessEnv = process.env): AuthStatus {
  const credPath = getCredentialsPath(env);
  if (existsSync(credPath)) {
    rmSync(credPath, { force: true });
  }
  return getAuthStatus(env);
}
