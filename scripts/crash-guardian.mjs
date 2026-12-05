import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const READY_MESSAGE = "chatccc:crash-guardian-ready";
const INTERNAL_RESTART_ENV = "CHATCCC_INTERNAL_RESTART";
const RESTART_PARENT_PID_ENV = "CHATCCC_RESTART_PARENT_PID";
const CRASH_RECOVERY_ENV = "CHATCCC_CRASH_RECOVERY";
const CRASH_RECOVERY_PREVIOUS_PID_ENV = "CHATCCC_CRASH_PREVIOUS_PID";
const CRASH_RECOVERY_COUNT_ENV = "CHATCCC_CRASH_RECOVERY_COUNT";

const DEFAULT_POLL_MS = 2_000;
const DEFAULT_SETTLE_DELAY_MS = 300;
const DEFAULT_CRASH_WINDOW_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
const STARTUP_TRACE_MAX_BYTES = 8 * 1024 * 1024;

function log(message, details) {
  const suffix = details === undefined
    ? ""
    : ` ${typeof details === "string" ? details : JSON.stringify(details)}`;
  console.log(`${new Date().toISOString()} [CRASH-GUARDIAN] ${message}${suffix}`);
}

function appendStartupTraceLine(logDir, message, extra) {
  try {
    mkdirSync(logDir, { recursive: true });
    const traceFile = join(logDir, "startup-trace.log");
    const suffix = extra !== undefined && Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : "";
    const line = `[${new Date().toISOString()}] pid=${process.pid} ppid=${process.ppid} cwd=${process.cwd()} | ${message}${suffix}\n`;
    try {
      const previousBytes = statSync(traceFile).size;
      if (previousBytes > 0 && previousBytes + Buffer.byteLength(line) > STARTUP_TRACE_MAX_BYTES) {
        renameSync(traceFile, `${traceFile}.1`);
      }
    } catch { /* missing file or transient rename error */ }
    appendFileSync(traceFile, line, "utf8");
  } catch { /* diagnostic log must never break recovery */ }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(payload, null, 2);
  const temporary = `${filePath}.${process.pid}.tmp`;
  writeFileSync(temporary, serialized, "utf8");
  try {
    renameSync(temporary, filePath);
  } catch {
    writeFileSync(filePath, serialized, "utf8");
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
  }
}

function isSupersededByNewerGuardian(job) {
  const state = readJsonSafe(job.stateFile);
  return Boolean(state?.guardianId && state.guardianId !== job.guardianId);
}

function hasCleanShutdownIntent(job) {
  const intent = readJsonSafe(job.shutdownIntentFile);
  if (!intent || intent.pid !== job.targetPid) return null;
  return typeof intent.reason === "string" ? intent.reason : "clean_shutdown";
}

function findOtherLivePidOwner(job) {
  if (!job.pidFile || !existsSync(job.pidFile)) return null;
  try {
    const parsed = Number.parseInt(readFileSync(job.pidFile, "utf8").trim(), 10);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed === job.targetPid) return null;
    return pidIsAlive(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function validateJob(job) {
  if (
    job?.schemaVersion !== 1
    || typeof job.guardianId !== "string"
    || !job.guardianId.trim()
    || !Number.isInteger(job.targetPid)
    || job.targetPid <= 0
    || typeof job.pidFile !== "string"
    || typeof job.shutdownIntentFile !== "string"
    || typeof job.historyFile !== "string"
    || typeof job.stateFile !== "string"
    || typeof job.logDir !== "string"
    || typeof job.runtimeCommand !== "string"
    || !Array.isArray(job.runtimeArgs)
    || job.runtimeArgs.length === 0
    || !job.runtimeArgs.every((arg) => typeof arg === "string")
    || typeof job.runtimeCwd !== "string"
  ) {
    throw new Error("崩溃守护任务文件无效。");
  }
  return job;
}

async function announceReady(job) {
  if (typeof process.send !== "function") return;
  await new Promise((resolvePromise) => {
    try {
      process.send({
        type: READY_MESSAGE,
        pid: process.pid,
        targetPid: job.targetPid,
        guardianId: job.guardianId,
      }, () => resolvePromise());
    } catch {
      resolvePromise();
    }
  });
  try { process.disconnect?.(); } catch { /* parent may disconnect first */ }
}

function loadRecentCrashes(historyFile, nowMs, windowMs) {
  const parsed = readJsonSafe(historyFile);
  const raw = Array.isArray(parsed?.crashes) ? parsed.crashes : [];
  return raw.filter((entry) =>
    entry
    && typeof entry === "object"
    && typeof entry.at === "number"
    && Number.isFinite(entry.at)
    && nowMs - entry.at <= windowMs
  );
}

function computeBackoffMs(schedule, crashIndex) {
  const list = Array.isArray(schedule) && schedule.length > 0 ? schedule : DEFAULT_BACKOFF_MS;
  const idx = Math.min(Math.max(0, crashIndex), list.length - 1);
  const value = list[idx];
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_BACKOFF_MS[0];
}

function launchRecoveredRuntime(job, recoveryCount) {
  const entryPath = job.runtimeArgs[0];
  if (!existsSync(entryPath)) {
    throw new Error(`恢复入口不存在：${entryPath}`);
  }
  mkdirSync(job.logDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stderrLogPath = join(job.logDir, `crash-recovery-${timestamp}.log`);
  const stderrFd = openSync(stderrLogPath, "a");
  try {
    const env = {
      ...process.env,
      [INTERNAL_RESTART_ENV]: "1",
      [RESTART_PARENT_PID_ENV]: String(process.pid),
      [CRASH_RECOVERY_ENV]: "1",
      [CRASH_RECOVERY_PREVIOUS_PID_ENV]: String(job.targetPid),
      [CRASH_RECOVERY_COUNT_ENV]: String(recoveryCount),
    };
    const child = spawn(job.runtimeCommand, job.runtimeArgs, {
      cwd: job.runtimeCwd,
      detached: true,
      stdio: ["ignore", "ignore", stderrFd],
      shell: false,
      windowsHide: true,
      env,
    });
    child.unref();
    return { pid: child.pid, stderrLogPath };
  } finally {
    closeSync(stderrFd);
  }
}

export async function runCrashGuardianJob(job) {
  const pollIntervalMs = Number.isInteger(job.pollIntervalMs) && job.pollIntervalMs > 0
    ? job.pollIntervalMs
    : DEFAULT_POLL_MS;
  const settleDelayMs = Number.isInteger(job.settleDelayMs) && job.settleDelayMs >= 0
    ? job.settleDelayMs
    : DEFAULT_SETTLE_DELAY_MS;
  const crashWindowMs = Number.isInteger(job.crashWindowMs) && job.crashWindowMs > 0
    ? job.crashWindowMs
    : DEFAULT_CRASH_WINDOW_MS;
  const maxRestartsInWindow = Number.isInteger(job.maxRestartsInWindow) && job.maxRestartsInWindow > 0
    ? job.maxRestartsInWindow
    : DEFAULT_MAX_RESTARTS;

  while (true) {
    if (isSupersededByNewerGuardian(job)) {
      log("superseded by newer guardian", { guardianId: job.guardianId, targetPid: job.targetPid });
      return { outcome: "superseded_by_guardian" };
    }
    if (!pidIsAlive(job.targetPid)) break;
    await sleep(pollIntervalMs);
  }

  // Allow concurrent shutdown-intent or replacement PID writes to settle.
  if (settleDelayMs > 0) await sleep(settleDelayMs);

  if (isSupersededByNewerGuardian(job)) {
    log("superseded by newer guardian after target exit", {
      guardianId: job.guardianId,
      targetPid: job.targetPid,
    });
    return { outcome: "superseded_by_guardian" };
  }

  const shutdownReason = hasCleanShutdownIntent(job);
  if (shutdownReason) {
    log("clean shutdown observed; guardian exiting", {
      targetPid: job.targetPid,
      reason: shutdownReason,
    });
    return { outcome: "clean_shutdown", reason: shutdownReason };
  }

  const liveOwnerPid = findOtherLivePidOwner(job);
  if (liveOwnerPid !== null) {
    log("another live ChatCCC instance owns PID file; guardian stepping down", {
      targetPid: job.targetPid,
      liveOwnerPid,
    });
    return { outcome: "superseded_by_live_pid", liveOwnerPid };
  }

  const nowMs = Date.now();
  const recentCrashes = loadRecentCrashes(job.historyFile, nowMs, crashWindowMs);
  if (recentCrashes.length >= maxRestartsInWindow) {
    const details = {
      targetPid: job.targetPid,
      crashesInWindow: recentCrashes.length,
      maxRestartsInWindow,
      crashWindowMs,
      nodeVersion: job.nodeVersion,
      platform: job.platform,
    };
    log("circuit breaker open; refusing further automatic restarts", details);
    appendStartupTraceLine(job.logDir, "crash-guardian: circuit breaker open", details);
    return { outcome: "circuit_breaker_open" };
  }

  const recoveryCount = recentCrashes.length + 1;
  const backoffMs = computeBackoffMs(job.backoffScheduleMs, recentCrashes.length);
  log("unexpected target exit detected; scheduling recovery", {
    targetPid: job.targetPid,
    recoveryCount,
    backoffMs,
    nodeVersion: job.nodeVersion,
    platform: job.platform,
  });

  // Check periodically during backoff in case the user starts ChatCCC manually.
  const backoffDeadline = Date.now() + backoffMs;
  while (Date.now() < backoffDeadline) {
    const remaining = backoffDeadline - Date.now();
    await sleep(Math.min(250, remaining));
    if (isSupersededByNewerGuardian(job)) {
      log("aborted recovery during backoff: newer guardian active", { targetPid: job.targetPid });
      return { outcome: "superseded_by_guardian" };
    }
    const manualOwner = findOtherLivePidOwner(job);
    if (manualOwner !== null) {
      log("aborted recovery during backoff: manual instance running", {
        targetPid: job.targetPid,
        liveOwnerPid: manualOwner,
      });
      return { outcome: "superseded_by_live_pid", liveOwnerPid: manualOwner };
    }
  }

  const updatedHistory = [
    ...recentCrashes,
    {
      crashedPid: job.targetPid,
      at: Date.now(),
      nodeVersion: job.nodeVersion,
      platform: job.platform,
    },
  ];
  try {
    writeJsonAtomic(job.historyFile, { schemaVersion: 1, crashes: updatedHistory });
  } catch (error) {
    log("failed to persist crash history", error instanceof Error ? error.message : String(error));
  }

  const launched = launchRecoveredRuntime(job, recoveryCount);
  const recoveryDetails = {
    crashedPid: job.targetPid,
    replacementPid: launched.pid,
    recoveryCount,
    backoffMs,
    stderrLogPath: launched.stderrLogPath,
    nodeVersion: job.nodeVersion,
    platform: job.platform,
  };
  log("recovery runtime launched", recoveryDetails);
  appendStartupTraceLine(job.logDir, "crash-guardian: restarted crashed process", recoveryDetails);
  return { outcome: "restarted", replacementPid: launched.pid };
}

async function main() {
  const jobPath = process.argv[2];
  if (!jobPath) throw new Error("缺少崩溃守护任务文件路径。");
  const job = validateJob(JSON.parse(readFileSync(jobPath, "utf8")));
  log("guardian started", {
    pid: process.pid,
    guardianId: job.guardianId,
    targetPid: job.targetPid,
    helper: basename(process.argv[1]),
  });
  await announceReady(job);
  try {
    await runCrashGuardianJob(job);
  } finally {
    for (const path of job.cleanupPaths ?? []) {
      try { rmSync(path, { force: true }); } catch { /* best effort */ }
    }
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((error) => {
    log("fatal", error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
