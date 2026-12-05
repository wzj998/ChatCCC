import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { resolveChatCccRuntimeSpawnSpec } from "./runtime-entry.ts";

export const CRASH_GUARDIAN_READY_MESSAGE = "chatccc:crash-guardian-ready";
export const CRASH_RECOVERY_ENV_VAR = "CHATCCC_CRASH_RECOVERY";
export const CRASH_RECOVERY_PREVIOUS_PID_ENV_VAR = "CHATCCC_CRASH_PREVIOUS_PID";
export const CRASH_RECOVERY_COUNT_ENV_VAR = "CHATCCC_CRASH_RECOVERY_COUNT";
export const DISABLE_CRASH_GUARDIAN_ENV_VAR = "CHATCCC_DISABLE_CRASH_GUARDIAN";

export const CRASH_GUARDIAN_DEFAULT_POLL_MS = 2_000;
export const CRASH_GUARDIAN_DEFAULT_WINDOW_MS = 5 * 60 * 1_000;
export const CRASH_GUARDIAN_DEFAULT_MAX_RESTARTS = 5;
export const CRASH_GUARDIAN_DEFAULT_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 30_000];

const DEFAULT_USER_DATA_DIR = join(homedir(), ".chatccc");

export interface ShutdownIntent {
  schemaVersion: 1;
  pid: number;
  reason: string;
  recordedAt: string;
}

export interface CrashGuardianJob {
  schemaVersion: 1;
  guardianId: string;
  targetPid: number;
  pidFile: string;
  shutdownIntentFile: string;
  historyFile: string;
  stateFile: string;
  logDir: string;
  runtimeCommand: string;
  runtimeArgs: string[];
  runtimeCwd: string;
  nodeVersion: string;
  platform: string;
  pollIntervalMs?: number;
  settleDelayMs?: number;
  crashWindowMs?: number;
  maxRestartsInWindow?: number;
  backoffScheduleMs?: number[];
  cleanupPaths?: string[];
}

export interface CrashRecoveryContext {
  recovered: boolean;
  previousPid?: number;
  recoveryCount?: number;
}

export interface SpawnCrashGuardianOptions {
  projectRoot: string;
  userDataDir?: string;
  pidFile?: string;
  guardianSourcePath?: string;
  targetPid?: number;
  spawnImpl?: typeof spawn;
  trace?: (message: string, extra?: Record<string, unknown>) => void;
}

export interface SpawnedCrashGuardian {
  child: ChildProcess;
  guardianId: string;
  job: CrashGuardianJob;
}

type GuardianChildHandle = Pick<ChildProcess, "pid" | "exitCode" | "signalCode">
  & Partial<Pick<ChildProcess, "on" | "off" | "disconnect" | "connected" | "kill">>;

type GuardianOutcome =
  | { kind: "ready" }
  | { kind: "exit" }
  | { kind: "error"; error: Error };

interface GuardianMonitor {
  promise: Promise<GuardianOutcome>;
  cancel(): void;
}

const guardianMonitors = new WeakMap<object, GuardianMonitor>();

function parseNodeMajor(version: string): number | null {
  const match = /^v?(\d+)\./.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) ? major : null;
}

function writeJsonAtomicBestEffort(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(payload, null, 2);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, serialized, "utf8");
    try {
      renameSync(tempPath, filePath);
    } catch {
      writeFileSync(filePath, serialized, "utf8");
      try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    }
  } catch {
    try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    writeFileSync(filePath, serialized, "utf8");
  }
}

export function shouldEnableCrashGuardian(options: {
  env?: NodeJS.ProcessEnv;
  simulate?: boolean;
} = {}): boolean {
  if (options.simulate) return false;
  const env = options.env ?? process.env;
  if (env[DISABLE_CRASH_GUARDIAN_ENV_VAR] === "1") return false;
  if (env.VITEST || env.NODE_ENV === "test") return false;
  return true;
}

/**
 * Windows + Node.js 24.x has been observed to abort natively with 0xc0000409
 * (__fastfail / stack cookie check failure) outside JS try/catch. Surface a
 * clear advisory so operators know the guardian is active and Node 22 LTS is
 * the recommended fallback if native crashes repeat.
 */
export function checkNodeRuntimeAdvisory(
  version: string = process.version,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32") return null;
  const major = parseNodeMajor(version);
  if (major !== 24) return null;
  return (
    `当前运行环境为 Windows + Node.js ${version}。` +
    `该版本在 Windows 上已知偶发原生层 0xc0000409 (__fastfail) 闪退（JS 异常处理器无法拦截）。` +
    `ChatCCC 已启用崩溃守护自动拉起；如仍频繁触发原生崩溃，建议切换到 Node 22 LTS。`
  );
}

export function readCrashRecoveryContext(
  env: Record<string, string | undefined> = process.env,
): CrashRecoveryContext {
  if (env[CRASH_RECOVERY_ENV_VAR] !== "1") return { recovered: false };
  const parsedPid = Number(env[CRASH_RECOVERY_PREVIOUS_PID_ENV_VAR]);
  const parsedCount = Number(env[CRASH_RECOVERY_COUNT_ENV_VAR]);
  return {
    recovered: true,
    ...(Number.isInteger(parsedPid) && parsedPid > 0 ? { previousPid: parsedPid } : {}),
    ...(Number.isInteger(parsedCount) && parsedCount > 0 ? { recoveryCount: parsedCount } : {}),
  };
}

export function buildRestartCardGreeting(
  context: CrashRecoveryContext,
  runtime: { nodeVersion?: string; platform?: NodeJS.Platform } = {},
): string {
  if (!context.recovered) return "Bot 已启动完成，可以继续使用。";
  const parts: string[] = [];
  const pidNote = context.previousPid ? `（原 PID ${context.previousPid}）` : "";
  const countNote = context.recoveryCount ? `（近期第 ${context.recoveryCount} 次自动恢复）` : "";
  parts.push(`检测到 ChatCCC 进程异常退出${pidNote}，已由崩溃守护自动重启恢复${countNote}，可以继续使用。`);
  parts.push("可查看 ~/.chatccc/logs/crash-guardian.log 与 startup-trace.log 了解详情。");
  const advisory = checkNodeRuntimeAdvisory(
    runtime.nodeVersion ?? process.version,
    runtime.platform ?? process.platform,
  );
  if (advisory) {
    parts.push("提示：当前为 Windows + Node.js 24，如反复出现原生闪退，建议切换到 Node 22 LTS。");
  }
  return parts.join("\n");
}

export function shutdownIntentPath(userDataDir: string = DEFAULT_USER_DATA_DIR): string {
  return join(userDataDir, "state", "shutdown-intent.json");
}

/**
 * Synchronously record an intentional shutdown or replacement for a specific PID
 * so the detached crash guardian does not resurrect an intentionally stopped process.
 */
export function recordShutdownIntent(
  pid: number,
  reason: string,
  userDataDir: string = DEFAULT_USER_DATA_DIR,
): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    const intent: ShutdownIntent = {
      schemaVersion: 1,
      pid,
      reason,
      recordedAt: new Date().toISOString(),
    };
    writeJsonAtomicBestEffort(shutdownIntentPath(userDataDir), intent);
  } catch {
    // Best effort: shutdown diagnostics must never block process exit.
  }
}

function monitorCrashGuardian(
  child: GuardianChildHandle,
  expectedTargetPid: number,
  expectedGuardianId: string,
): GuardianMonitor {
  const existing = guardianMonitors.get(child);
  if (existing) return existing;
  if (typeof child.on !== "function") {
    const unavailable: GuardianMonitor = {
      promise: Promise.resolve({ kind: "exit" }),
      cancel() {},
    };
    guardianMonitors.set(child, unavailable);
    return unavailable;
  }

  const addListener = child.on.bind(child) as (
    event: string,
    listener: (...args: any[]) => void,
  ) => unknown;
  const removeListener = typeof child.off === "function"
    ? child.off.bind(child) as (event: string, listener: (...args: any[]) => void) => unknown
    : undefined;
  let settlePromise: (outcome: GuardianOutcome) => void = () => {};
  let settled = false;
  const cleanup = () => {
    removeListener?.("message", onMessage);
    removeListener?.("exit", onExit);
    removeListener?.("error", onError);
  };
  const settle = (outcome: GuardianOutcome) => {
    if (settled) return;
    settled = true;
    cleanup();
    settlePromise(outcome);
  };
  const onMessage = (message: unknown) => {
    const ready = message as {
      type?: unknown;
      pid?: unknown;
      targetPid?: unknown;
      guardianId?: unknown;
    } | null;
    if (!ready || ready.type !== CRASH_GUARDIAN_READY_MESSAGE) return;
    if (ready.targetPid !== expectedTargetPid) return;
    if (ready.guardianId !== expectedGuardianId) return;
    if (typeof ready.pid === "number" && child.pid !== undefined && ready.pid !== child.pid) return;
    settle({ kind: "ready" });
  };
  const onExit = () => settle({ kind: "exit" });
  const onError = (error: Error) => settle({ kind: "error", error });
  const promise = new Promise<GuardianOutcome>((resolvePromise) => {
    settlePromise = resolvePromise;
  });
  const monitor = { promise, cancel: cleanup };
  guardianMonitors.set(child, monitor);
  addListener("message", onMessage);
  addListener("exit", onExit);
  addListener("error", onError);
  if (child.exitCode !== null || child.signalCode !== null) settle({ kind: "exit" });
  return monitor;
}

function pruneStaleGuardianFiles(guardianDir: string, keepNames: Set<string>): void {
  try {
    for (const entry of readdirSync(guardianDir)) {
      if (keepNames.has(entry)) continue;
      if (!/^crash-guardian-(job-)?.*\.(mjs|json)$/.test(entry)) continue;
      try { rmSync(join(guardianDir, entry), { force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * Copy the standalone crash-guardian script outside the npm package directory
 * and launch it detached from ~/.chatccc so it never locks node_modules/chatccc
 * during Windows self-updates.
 */
export function spawnCrashGuardian(
  options: SpawnCrashGuardianOptions,
): SpawnedCrashGuardian | null {
  const projectRoot = options.projectRoot;
  const userDataDir = options.userDataDir ?? DEFAULT_USER_DATA_DIR;
  const guardianSourcePath = options.guardianSourcePath
    ?? join(projectRoot, "scripts", "crash-guardian.mjs");
  const trace = options.trace ?? (() => {});
  if (!existsSync(guardianSourcePath)) {
    trace("crash-guardian: source script missing, skipped", { guardianSourcePath });
    return null;
  }

  const targetPid = options.targetPid ?? process.pid;
  const pidFile = options.pidFile ?? join(userDataDir, "chatccc.pid");
  const spawnImpl = options.spawnImpl ?? spawn;

  const guardianDir = join(userDataDir, "guardian");
  const stateDir = join(userDataDir, "state");
  const logDir = join(userDataDir, "logs");
  mkdirSync(guardianDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const guardianId = `${Date.now()}-${randomUUID()}`;
  const guardianFileName = `crash-guardian-${guardianId}.mjs`;
  const jobFileName = `crash-guardian-job-${guardianId}.json`;
  const guardianPath = join(guardianDir, guardianFileName);
  const jobPath = join(guardianDir, jobFileName);
  const stateFile = join(stateDir, "crash-guardian.json");
  const historyFile = join(stateDir, "crash-guardian-history.json");

  copyFileSync(guardianSourcePath, guardianPath);
  const runtimeSpec = resolveChatCccRuntimeSpawnSpec(projectRoot);
  const runtimeCwd = runtimeSpec.args[0]?.endsWith("index.js") ? userDataDir : projectRoot;

  const job: CrashGuardianJob = {
    schemaVersion: 1,
    guardianId,
    targetPid,
    pidFile,
    shutdownIntentFile: shutdownIntentPath(userDataDir),
    historyFile,
    stateFile,
    logDir,
    runtimeCommand: runtimeSpec.command,
    runtimeArgs: [...runtimeSpec.args],
    runtimeCwd,
    nodeVersion: process.version,
    platform: process.platform,
    pollIntervalMs: CRASH_GUARDIAN_DEFAULT_POLL_MS,
    crashWindowMs: CRASH_GUARDIAN_DEFAULT_WINDOW_MS,
    maxRestartsInWindow: CRASH_GUARDIAN_DEFAULT_MAX_RESTARTS,
    backoffScheduleMs: [...CRASH_GUARDIAN_DEFAULT_BACKOFF_MS],
    cleanupPaths: [jobPath, guardianPath],
  };

  writeJsonAtomicBestEffort(jobPath, job);
  // Publish the new guardianId first so any older guardian steps down cleanly.
  writeJsonAtomicBestEffort(stateFile, {
    schemaVersion: 1,
    guardianId,
    targetPid,
    launchedAt: new Date().toISOString(),
  });
  pruneStaleGuardianFiles(guardianDir, new Set([guardianFileName, jobFileName]));

  const logPath = join(logDir, "crash-guardian.log");
  const logFd = openSync(logPath, "a");
  const stdio: StdioOptions = ["ignore", logFd, logFd, "ipc"];
  trace("crash-guardian: spawn begin", {
    guardianId,
    targetPid,
    guardianPath,
    cwd: userDataDir,
  });

  try {
    const child = spawnImpl(process.execPath, [guardianPath, jobPath], {
      cwd: userDataDir,
      detached: true,
      stdio,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    monitorCrashGuardian(child, targetPid, guardianId);
    return { child, guardianId, job };
  } finally {
    closeSync(logFd);
  }
}

export async function waitForCrashGuardianReady(
  child: GuardianChildHandle,
  options: {
    expectedTargetPid?: number;
    expectedGuardianId: string;
    timeoutMs?: number;
    trace?: (message: string, extra?: Record<string, unknown>) => void;
  },
): Promise<boolean> {
  const expectedTargetPid = options.expectedTargetPid ?? process.pid;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const trace = options.trace ?? (() => {});
  const monitor = guardianMonitors.get(child)
    ?? monitorCrashGuardian(child, expectedTargetPid, options.expectedGuardianId);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<GuardianOutcome>((resolvePromise) => {
    timer = setTimeout(() => resolvePromise({ kind: "exit" }), timeoutMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([monitor.promise, timeout]);
  if (timer) clearTimeout(timer);
  monitor.cancel();

  if (outcome.kind === "ready") {
    if (child.connected && typeof child.disconnect === "function") {
      try { child.disconnect(); } catch { /* guardian may disconnect first */ }
    }
    trace("crash-guardian: ready", {
      guardianPid: child.pid,
      guardianId: options.expectedGuardianId,
      targetPid: expectedTargetPid,
    });
    return true;
  }

  if (typeof child.kill === "function") {
    try { child.kill(); } catch { /* best effort */ }
  }
  trace("crash-guardian: unavailable", {
    guardianPid: child.pid,
    guardianId: options.expectedGuardianId,
    outcome: outcome.kind,
    error: outcome.kind === "error" ? outcome.error.message : undefined,
  });
  return false;
}
