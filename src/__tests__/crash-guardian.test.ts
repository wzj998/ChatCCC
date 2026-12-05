import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CRASH_GUARDIAN_READY_MESSAGE,
  CRASH_RECOVERY_COUNT_ENV_VAR,
  CRASH_RECOVERY_ENV_VAR,
  CRASH_RECOVERY_PREVIOUS_PID_ENV_VAR,
  DISABLE_CRASH_GUARDIAN_ENV_VAR,
  buildRestartCardGreeting,
  checkNodeRuntimeAdvisory,
  readCrashRecoveryContext,
  recordShutdownIntent,
  shouldEnableCrashGuardian,
  spawnCrashGuardian,
  waitForCrashGuardianReady,
  type CrashGuardianJob,
} from "../crash-guardian.ts";

class FakeChild extends EventEmitter {
  pid = 65432;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = true;
  disconnect = vi.fn(() => { this.connected = false; });
  kill = vi.fn(() => true);
  unref = vi.fn();
}

const GUARDIAN_SCRIPT_URL = pathToFileURL(
  resolve(process.cwd(), "scripts", "crash-guardian.mjs"),
).href;

describe("crash guardian", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
    tempDirs.length = 0;
  });

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("enables crash guardian only for real runtime sessions", () => {
    expect(shouldEnableCrashGuardian({ env: {} })).toBe(true);
    expect(shouldEnableCrashGuardian({ env: {}, simulate: true })).toBe(false);
    expect(shouldEnableCrashGuardian({ env: { VITEST: "true" } })).toBe(false);
    expect(shouldEnableCrashGuardian({ env: { NODE_ENV: "test" } })).toBe(false);
    expect(shouldEnableCrashGuardian({
      env: { [DISABLE_CRASH_GUARDIAN_ENV_VAR]: "1" },
    })).toBe(false);
  });

  it("reports a Windows Node 24 native crash advisory without blocking other runtimes", () => {
    const win24 = checkNodeRuntimeAdvisory("v24.15.0", "win32");
    expect(win24).toContain("v24.15.0");
    expect(win24).toContain("0xc0000409");
    expect(win24).toContain("Node 22 LTS");

    expect(checkNodeRuntimeAdvisory("v22.14.0", "win32")).toBeNull();
    expect(checkNodeRuntimeAdvisory("v20.19.0", "win32")).toBeNull();
    expect(checkNodeRuntimeAdvisory("v24.15.0", "linux")).toBeNull();
    expect(checkNodeRuntimeAdvisory("v24.15.0", "darwin")).toBeNull();
  });

  it("reads crash recovery context and formats restart greetings clearly", () => {
    const normal = readCrashRecoveryContext({});
    expect(normal).toEqual({ recovered: false });
    expect(buildRestartCardGreeting(normal, { nodeVersion: "v24.15.0", platform: "win32" }))
      .toBe("Bot 已启动完成，可以继续使用。");

    const recovered = readCrashRecoveryContext({
      [CRASH_RECOVERY_ENV_VAR]: "1",
      [CRASH_RECOVERY_PREVIOUS_PID_ENV_VAR]: "23732",
      [CRASH_RECOVERY_COUNT_ENV_VAR]: "2",
    });
    expect(recovered).toEqual({ recovered: true, previousPid: 23732, recoveryCount: 2 });

    const win24Greeting = buildRestartCardGreeting(recovered, {
      nodeVersion: "v24.15.0",
      platform: "win32",
    });
    expect(win24Greeting).toContain("23732");
    expect(win24Greeting).toContain("2");
    expect(win24Greeting).toContain("Node 22 LTS");

    const linuxGreeting = buildRestartCardGreeting(recovered, {
      nodeVersion: "v22.14.0",
      platform: "linux",
    });
    expect(linuxGreeting).toContain("23732");
    expect(linuxGreeting).not.toContain("Node 22 LTS");
  });

  it("copies guardian outside package root and writes active guardian state", async () => {
    const projectRoot = await tempDir("chatccc-guardian-pkg-");
    const userDataDir = await tempDir("chatccc-guardian-user-");
    const guardianSourcePath = join(projectRoot, "scripts", "crash-guardian.mjs");
    await mkdir(join(projectRoot, "scripts"), { recursive: true });
    await mkdir(join(projectRoot, "dist", "src"), { recursive: true });
    await mkdir(join(userDataDir, "guardian"), { recursive: true });
    await writeFile(join(projectRoot, "dist", "src", "index.js"), "", "utf8");
    await writeFile(guardianSourcePath, "export {};\n", "utf8");
    // Stale artifacts from earlier runs should be pruned.
    const staleFile = join(userDataDir, "guardian", "crash-guardian-old.mjs");
    await writeFile(staleFile, "// stale\n", "utf8");

    const fake = new FakeChild();
    const spawnImpl = vi.fn(() => fake as never);
    const spawned = spawnCrashGuardian({
      projectRoot,
      userDataDir,
      guardianSourcePath,
      targetPid: 23732,
      pidFile: join(userDataDir, "chatccc.pid"),
      spawnImpl,
    });

    expect(spawned).not.toBeNull();
    expect(spawned?.child).toBe(fake);
    expect(existsSync(staleFile)).toBe(false);

    const [command, args, options] = spawnImpl.mock.calls[0] as unknown as [
      string,
      string[],
      { cwd: string; detached: boolean; shell: boolean; windowsHide: boolean; stdio: unknown[] },
    ];
    expect(command).toBe(process.execPath);
    expect(resolve(args[0]).startsWith(resolve(projectRoot))).toBe(false);
    expect(resolve(args[1]).startsWith(resolve(projectRoot))).toBe(false);
    expect(options).toEqual(expect.objectContaining({
      cwd: userDataDir,
      detached: true,
      shell: false,
      windowsHide: true,
    }));
    expect(options.stdio[3]).toBe("ipc");

    const job = JSON.parse(await readFile(args[1], "utf8")) as CrashGuardianJob;
    expect(job).toEqual(expect.objectContaining({
      schemaVersion: 1,
      guardianId: spawned?.guardianId,
      targetPid: 23732,
      runtimeCommand: process.execPath,
      runtimeArgs: [join(projectRoot, "dist", "src", "index.js")],
      runtimeCwd: userDataDir,
    }));

    const state = JSON.parse(await readFile(job.stateFile, "utf8")) as {
      guardianId: string;
      targetPid: number;
    };
    expect(state.guardianId).toBe(spawned?.guardianId);
    expect(state.targetPid).toBe(23732);
  });

  it("handles guardian IPC readiness and timeout cleanup", async () => {
    const child = new FakeChild();
    const ready = waitForCrashGuardianReady(child as never, {
      expectedTargetPid: 23732,
      expectedGuardianId: "g-1",
      timeoutMs: 500,
    });
    child.emit("message", {
      type: CRASH_GUARDIAN_READY_MESSAGE,
      pid: child.pid,
      targetPid: 23732,
      guardianId: "g-1",
    });

    await expect(ready).resolves.toBe(true);
    expect(child.disconnect).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();

    const stalled = new FakeChild();
    await expect(waitForCrashGuardianReady(stalled as never, {
      expectedTargetPid: 23732,
      expectedGuardianId: "g-2",
      timeoutMs: 25,
    })).resolves.toBe(false);
    expect(stalled.kill).toHaveBeenCalledOnce();
  });

  it("restarts an unexpectedly terminated target process with crash recovery env", async () => {
    const { runCrashGuardianJob } = await import(GUARDIAN_SCRIPT_URL) as {
      runCrashGuardianJob: (job: CrashGuardianJob) => Promise<{ outcome: string; replacementPid?: number }>;
    };

    const userDataDir = await tempDir("chatccc-guardian-e2e-");
    const stateDir = join(userDataDir, "state");
    const logDir = join(userDataDir, "logs");
    await mkdir(stateDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const markerFile = join(userDataDir, "recovered.json");
    const replacementScript = join(userDataDir, "replacement.mjs");
    await writeFile(
      replacementScript,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({`,
        "  internalRestart: process.env.CHATCCC_INTERNAL_RESTART,",
        "  crashRecovery: process.env.CHATCCC_CRASH_RECOVERY,",
        "  previousPid: process.env.CHATCCC_CRASH_PREVIOUS_PID,",
        "  recoveryCount: process.env.CHATCCC_CRASH_RECOVERY_COUNT,",
        "}));",
      ].join("\n"),
      "utf8",
    );

    // Spawn a short-lived target that dies abruptly without writing shutdown intent.
    const victim = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(134), 120)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const victimPid = victim.pid!;
    const pidFile = join(userDataDir, "chatccc.pid");
    await writeFile(pidFile, String(victimPid), "utf8");

    const stateFile = join(stateDir, "crash-guardian.json");
    const guardianId = "guardian-test-crash";
    await writeFile(stateFile, JSON.stringify({ guardianId, targetPid: victimPid }), "utf8");

    const result = await runCrashGuardianJob({
      schemaVersion: 1,
      guardianId,
      targetPid: victimPid,
      pidFile,
      shutdownIntentFile: join(stateDir, "shutdown-intent.json"),
      historyFile: join(stateDir, "crash-guardian-history.json"),
      stateFile,
      logDir,
      runtimeCommand: process.execPath,
      runtimeArgs: [replacementScript],
      runtimeCwd: userDataDir,
      nodeVersion: "v24.15.0",
      platform: "win32",
      pollIntervalMs: 40,
      settleDelayMs: 40,
      backoffScheduleMs: [50],
    } as CrashGuardianJob);

    expect(result.outcome).toBe("restarted");
    expect(result.replacementPid).toBeGreaterThan(0);

    // Wait briefly for the spawned replacement script to write its marker file and exit
    // (on Windows the child holds a handle on cwd/stderr until process exit).
    const deadline = Date.now() + 5_000;
    while (!existsSync(markerFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(existsSync(markerFile)).toBe(true);
    if (result.replacementPid) {
      const exitDeadline = Date.now() + 5_000;
      while (Date.now() < exitDeadline) {
        try {
          process.kill(result.replacementPid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          break;
        }
      }
    }
    const marker = JSON.parse(await readFile(markerFile, "utf8")) as Record<string, string>;
    expect(marker).toEqual({
      internalRestart: "1",
      crashRecovery: "1",
      previousPid: String(victimPid),
      recoveryCount: "1",
    });

    const trace = await readFile(join(logDir, "startup-trace.log"), "utf8");
    expect(trace).toContain("crash-guardian: restarted crashed process");
  });

  it("does not restart when a clean shutdown intent was recorded for the target PID", async () => {
    const { runCrashGuardianJob } = await import(GUARDIAN_SCRIPT_URL) as {
      runCrashGuardianJob: (job: CrashGuardianJob) => Promise<{ outcome: string }>;
    };

    const userDataDir = await tempDir("chatccc-guardian-clean-");
    const stateDir = join(userDataDir, "state");
    const logDir = join(userDataDir, "logs");
    await mkdir(stateDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const markerFile = join(userDataDir, "should-not-exist.txt");
    const replacementScript = join(userDataDir, "replacement.mjs");
    await writeFile(
      replacementScript,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'bad');`,
      "utf8",
    );

    const victim = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 80)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const victimPid = victim.pid!;
    recordShutdownIntent(victimPid, "update_handoff", userDataDir);

    const stateFile = join(stateDir, "crash-guardian.json");
    await writeFile(stateFile, JSON.stringify({ guardianId: "g-clean", targetPid: victimPid }), "utf8");

    const result = await runCrashGuardianJob({
      schemaVersion: 1,
      guardianId: "g-clean",
      targetPid: victimPid,
      pidFile: join(userDataDir, "chatccc.pid"),
      shutdownIntentFile: join(stateDir, "shutdown-intent.json"),
      historyFile: join(stateDir, "crash-guardian-history.json"),
      stateFile,
      logDir,
      runtimeCommand: process.execPath,
      runtimeArgs: [replacementScript],
      runtimeCwd: userDataDir,
      nodeVersion: process.version,
      platform: process.platform,
      pollIntervalMs: 30,
      settleDelayMs: 30,
      backoffScheduleMs: [20],
    } as CrashGuardianJob);

    expect(result.outcome).toBe("clean_shutdown");
    expect(existsSync(markerFile)).toBe(false);
  });

  it("steps down without restarting when another live PID already owns PID_FILE", async () => {
    const { runCrashGuardianJob } = await import(GUARDIAN_SCRIPT_URL) as {
      runCrashGuardianJob: (job: CrashGuardianJob) => Promise<{ outcome: string }>;
    };

    const userDataDir = await tempDir("chatccc-guardian-superseded-");
    const stateDir = join(userDataDir, "state");
    const logDir = join(userDataDir, "logs");
    await mkdir(stateDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const replacementScript = join(userDataDir, "replacement.mjs");
    await writeFile(replacementScript, "process.exit(0);", "utf8");

    const victim = spawn(process.execPath, ["-e", "process.exit(1)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const victimPid = victim.pid!;
    // Current test runner PID is alive and owns chatccc.pid.
    const pidFile = join(userDataDir, "chatccc.pid");
    await writeFile(pidFile, String(process.pid), "utf8");

    const stateFile = join(stateDir, "crash-guardian.json");
    await writeFile(stateFile, JSON.stringify({ guardianId: "g-old", targetPid: victimPid }), "utf8");

    const result = await runCrashGuardianJob({
      schemaVersion: 1,
      guardianId: "g-old",
      targetPid: victimPid,
      pidFile,
      shutdownIntentFile: join(stateDir, "shutdown-intent.json"),
      historyFile: join(stateDir, "crash-guardian-history.json"),
      stateFile,
      logDir,
      runtimeCommand: process.execPath,
      runtimeArgs: [replacementScript],
      runtimeCwd: userDataDir,
      nodeVersion: process.version,
      platform: process.platform,
      pollIntervalMs: 30,
      settleDelayMs: 30,
      backoffScheduleMs: [20],
    } as CrashGuardianJob);

    expect(result.outcome).toBe("superseded_by_live_pid");
  });

  it("trips the circuit breaker after too many crashes inside the sliding window", async () => {
    const { runCrashGuardianJob } = await import(GUARDIAN_SCRIPT_URL) as {
      runCrashGuardianJob: (job: CrashGuardianJob) => Promise<{ outcome: string }>;
    };

    const userDataDir = await tempDir("chatccc-guardian-breaker-");
    const stateDir = join(userDataDir, "state");
    const logDir = join(userDataDir, "logs");
    await mkdir(stateDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const markerFile = join(userDataDir, "must-not-spawn.txt");
    const replacementScript = join(userDataDir, "replacement.mjs");
    await writeFile(
      replacementScript,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'bad');`,
      "utf8",
    );

    const victim = spawn(process.execPath, ["-e", "process.exit(1)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const victimPid = victim.pid!;
    const pidFile = join(userDataDir, "chatccc.pid");
    await writeFile(pidFile, String(victimPid), "utf8");

    const stateFile = join(stateDir, "crash-guardian.json");
    await writeFile(stateFile, JSON.stringify({ guardianId: "g-breaker", targetPid: victimPid }), "utf8");

    const now = Date.now();
    const historyFile = join(stateDir, "crash-guardian-history.json");
    await writeFile(historyFile, JSON.stringify({
      schemaVersion: 1,
      crashes: [
        { crashedPid: 101, at: now - 30_000 },
        { crashedPid: 102, at: now - 20_000 },
        { crashedPid: 103, at: now - 10_000 },
      ],
    }), "utf8");

    const result = await runCrashGuardianJob({
      schemaVersion: 1,
      guardianId: "g-breaker",
      targetPid: victimPid,
      pidFile,
      shutdownIntentFile: join(stateDir, "shutdown-intent.json"),
      historyFile,
      stateFile,
      logDir,
      runtimeCommand: process.execPath,
      runtimeArgs: [replacementScript],
      runtimeCwd: userDataDir,
      nodeVersion: "v24.15.0",
      platform: "win32",
      pollIntervalMs: 30,
      settleDelayMs: 30,
      crashWindowMs: 300_000,
      maxRestartsInWindow: 3,
      backoffScheduleMs: [20],
    } as CrashGuardianJob);

    expect(result.outcome).toBe("circuit_breaker_open");
    expect(existsSync(markerFile)).toBe(false);
    const trace = await readFile(join(logDir, "startup-trace.log"), "utf8");
    expect(trace).toContain("crash-guardian: circuit breaker open");
  });
});
