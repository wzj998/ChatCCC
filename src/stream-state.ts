import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { USER_DATA_DIR, ts } from "./config.ts";
import { createAgentActivityTracker } from "./agent-activity.ts";
import type { AgentActivity } from "./agent-activity.ts";
import type { TerminalErrorInfo } from "./terminal-error.ts";
import type { ExecutionTranscriptEntry } from "./execution-transcript.ts";

// ---------------------------------------------------------------------------
// stream-state.json — 每个 session 的流式输出持久化文件
// ---------------------------------------------------------------------------

export const STREAMS_DIR = join(USER_DATA_DIR, "state", "streams");

export interface StreamState {
  sessionId: string;
  status: "running" | "done" | "stopped" | "error" | "auto_ended";
  accumulatedContent: string;
  /** 本轮会话中 LLM 输出的全部文本内容（所有 text block 的累加）。
   *  命名含 "final" 但实为"全部累积文本"，并非仅"最终一段回复"。
   *  参见 session.ts 的 AccumulatorState 注释。 */
  finalReply: string;
  /** Ordered, provider-neutral events for the current turn. */
  transcript?: ExecutionTranscriptEntry[];
  /** Current user-visible work phase for running progress cards. */
  activity?: AgentActivity;
  /** The turn whose terminal text reply has already been delivered to IM. */
  finalReplySentTurn?: number;
  finalReplySentAt?: number;
  chunkCount: number;
  turnCount: number;
  contextTokens: number;
  updatedAt: number;
  cwd: string;
  tool: string;
  /** Set by stop-stuck-loop to prevent the session from being resumed.
   *  The orchestrator checks this before resuming and creates a new session instead. */
  stuckAt?: number;
  /** Set when the shared response watchdog ends a turn after three minutes without new characters. */
  autoEndedAt?: number;
  /** 脱敏后的用户可见根因；完整原始异常只保留在运行日志中。 */
  terminalError?: TerminalErrorInfo;
}

function getStreamStatePath(sessionId: string): string {
  return join(STREAMS_DIR, `${sessionId}.json`);
}

const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50];
const READ_RETRY_DELAYS_MS = [15, 35];

function isRetryableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && RETRYABLE_FS_CODES.has(code);
}

function isEnoentError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readStreamState(sessionId: string): Promise<StreamState | null> {
  const filePath = getStreamStatePath(sessionId);
  for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const raw = await readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw) as StreamState;
      if (parsed && typeof parsed.sessionId === "string") return parsed;
      return null;
    } catch (err) {
      if (isEnoentError(err)) return null;
      const retryable = err instanceof SyntaxError || isRetryableFsError(err);
      if (!retryable || attempt >= READ_RETRY_DELAYS_MS.length) {
        return null;
      }
      await sleep(READ_RETRY_DELAYS_MS[attempt]);
    }
  }
  return null;
}

// rename 的可注入实现——仅供测试模拟"Windows EPERM 降级"路径。
// 生产代码使用 node:fs/promises.rename。
let renameImpl: typeof rename = rename;

/** 同一 sessionId 串行落盘，避免并发写互相覆盖 .tmp 或把旧快照写回覆盖新快照。 */
const writeQueues = new Map<string, Promise<void>>();
let tempFileSeq = 0;

/**
 * 仅供单测：注入自定义 rename 实现以验证降级分支。
 * 调用方负责测试结束后用 _resetRenameForTest 还原。
 */
export function _setRenameForTest(impl: typeof rename): void {
  renameImpl = impl;
}

export function _resetRenameForTest(): void {
  renameImpl = rename;
}

/**
 * 把 StreamState 持久化到磁盘——尽量原子地写。
 *
 * 为什么需要原子写：display loop 每 3 秒读一次 stream-state.json,而
 * runAgentSession 每 2 秒写一次。如果用 `writeFile(filePath, ...)` 直接
 * 覆盖,reader 在写入过程中读会拿到半截 JSON,JSON.parse 报错——虽然
 * readStreamState 包了重试 + try/catch 兜底不会崩,但会增加抖动。
 *
 * 实现：
 *   1) 按 sessionId 串行队列执行，并使用唯一临时文件名，避免同 session 并发写抢占 `.tmp`
 *   2) 先把内容写到 `<filePath>.<pid>.<seq>.tmp`（reader 不会读 `.tmp`）
 *   3) 再用 `rename` 把 `.tmp` 替换成正式文件；Windows 上遇瞬时 EPERM/EBUSY/EACCES
 *      先短暂退避重试，避免偶发读锁立刻退化为非原子覆盖写
 *   4) 若重试后仍失败，降级为直接 `writeFile` 覆盖并清理 `.tmp`
 */
async function writeStreamStateOnce(state: StreamState): Promise<void> {
  const filePath = getStreamStatePath(state.sessionId);
  const payload = JSON.stringify(state, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${++tempFileSeq}.tmp`;
  let tmpWritten = false;
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(tmpPath, payload, "utf-8");
    tmpWritten = true;
    let lastRenameErr: unknown = null;
    let renamed = false;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
      try {
        await renameImpl(tmpPath, filePath);
        renamed = true;
        break;
      } catch (renameErr) {
        lastRenameErr = renameErr;
        if (!isRetryableFsError(renameErr) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
          break;
        }
        await sleep(RENAME_RETRY_DELAYS_MS[attempt]);
      }
    }
    if (!renamed) {
      // Windows 持续 EPERM/EBUSY：降级为直接覆盖写。
      // 此次写入失去原子性（reader 可能读到半截 JSON，readStreamState 会短暂重试，
      // display loop 在会话活跃期间也会保留卡片跳过本帧）。
      console.warn(
        `[${ts()}] [STREAM-STATE] rename failed for ${state.sessionId}, ` +
          `fallback to overwrite: ${(lastRenameErr as Error).message}`,
      );
      await writeFile(filePath, payload, "utf-8");
      await unlink(tmpPath).catch(() => {});
    }
  } catch (err) {
    if (tmpWritten) {
      await unlink(tmpPath).catch(() => {});
    }
    console.error(`[${ts()}] Failed to write stream-state for ${state.sessionId}: ${(err as Error).message}`);
  }
}

export async function writeStreamState(state: StreamState): Promise<void> {
  const key = state.sessionId;
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => writeStreamStateOnce(state));
  writeQueues.set(key, current);
  try {
    await current;
  } finally {
    if (writeQueues.get(key) === current) {
      writeQueues.delete(key);
    }
  }
}

export function isFinalReplySentForTurn(state: Pick<StreamState, "turnCount" | "finalReplySentTurn">): boolean {
  return state.finalReplySentTurn === state.turnCount;
}

export async function markFinalReplySent(sessionId: string, turnCount: number, sentAt = Date.now()): Promise<void> {
  const state = await readStreamState(sessionId);
  if (!state) return;
  if (state.turnCount !== turnCount) return;
  if (state.status === "running") return;

  state.finalReplySentTurn = turnCount;
  state.finalReplySentAt = sentAt;
  state.updatedAt = Date.now();
  await writeStreamState(state);
}

export function createEmptyStreamState(sessionId: string, cwd: string, tool: string, turnCount: number): StreamState {
  const now = Date.now();
  return {
    sessionId,
    status: "running",
    accumulatedContent: "",
    finalReply: "",
    transcript: [],
    activity: createAgentActivityTracker(now).activity,
    chunkCount: 0,
    turnCount,
    contextTokens: 0,
    updatedAt: now,
    cwd,
    tool,
  };
}

/** 进程重启时修正虚假的 "running" 状态 */
export async function fixStaleStreamStates(): Promise<void> {
  // 启动时将残留的 running 标记为 error
  // 实际 agent 进程已不存在，下次 prompt 时会自然覆盖
  try {
    const { readdir } = await import("node:fs/promises");
    let entries: string[];
    try {
      entries = await readdir(STREAMS_DIR);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const state = await readStreamState(entry.replace(".json", ""));
      if (state && state.status === "running") {
        state.status = "error";
        state.accumulatedContent += "\n\n⚠️ 进程重启，流式输出中断。";
        state.updatedAt = Date.now();
        await writeStreamState(state);
        console.log(`[${ts()}] [STREAM-STATE] marked stale running as error: ${state.sessionId}`);
      }
    }
  } catch (err) {
    console.error(`[${ts()}] [STREAM-STATE] fixStaleStreamStates failed: ${(err as Error).message}`);
  }
}
