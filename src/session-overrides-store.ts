import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { USER_DATA_DIR } from "./config.ts";

export interface PersistedSessionOverride {
  model?: string;
  effort?: string;
  fastMode?: boolean;
}

export type PersistedSessionOverridesMap = Record<string, PersistedSessionOverride>;

export function defaultSessionOverridesFile(): string {
  return process.env.VITEST
    ? join(tmpdir(), `chatccc-vitest-session-overrides-${process.pid}-${randomUUID()}.json`)
    : join(USER_DATA_DIR, "state", "session-overrides.json");
}

function sanitizeOverrideEntry(raw: unknown): PersistedSessionOverride | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const entry: PersistedSessionOverride = {};
  if (typeof obj.model === "string" && obj.model.trim()) {
    entry.model = obj.model.trim();
  }
  if (typeof obj.effort === "string" && obj.effort.trim()) {
    entry.effort = obj.effort.trim().toLowerCase();
  }
  if (typeof obj.fastMode === "boolean") {
    entry.fastMode = obj.fastMode;
  }
  return entry.model !== undefined || entry.effort !== undefined || entry.fastMode !== undefined
    ? entry
    : null;
}

export function readSessionOverridesSync(filePath: string): PersistedSessionOverridesMap {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    console.warn(`[SESSION-OVERRIDES] Failed to read ${filePath}: ${(err as Error).message}`);
    return {};
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: PersistedSessionOverridesMap = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId.trim()) continue;
      const clean = sanitizeOverrideEntry(value);
      if (clean) out[sessionId] = clean;
    }
    return out;
  } catch (err) {
    console.warn(`[SESSION-OVERRIDES] Corrupted JSON in ${filePath}: ${(err as Error).message}`);
    return {};
  }
}

export function writeSessionOverridesSync(
  filePath: string,
  data: PersistedSessionOverridesMap,
): void {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf-8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch { /* ignore cleanup failure */ }
    console.warn(`[SESSION-OVERRIDES] Failed to write ${filePath}: ${(err as Error).message}`);
  }
}
