import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { SessionUpdate } from "@agentclientprotocol/sdk";

export interface ResidentPolicy {
  keepAlive?: boolean;
  idleTimeoutMinutes?: number;
  maxIdleSessions?: number;
  preserveBackgroundTasks?: boolean;
}
export type Activity = "busy" | "idle" | "unknown";
export function residentKey(id: string, cwd: string, path: string, readOnly: boolean, identity?: string) {
  let canonical = resolve(cwd);
  try {
    canonical = realpathSync.native(canonical);
  } catch {
    /* spawn validates cwd */
  }
  if (process.platform === "win32") canonical = canonical.toLowerCase();
  return createHash("sha256")
    .update(
      JSON.stringify([
        id,
        canonical,
        path,
        readOnly,
        identity,
        process.env.GEMINI_API_KEY?.trim() ? "api-key" : "oauth-personal",
        process.env.GEMINI_API_KEY?.trim(),
        process.env.GOOGLE_GEMINI_BASE_URL,
        process.env.GOOGLE_APPLICATION_CREDENTIALS,
        process.env.ANTIGRAVITY_CLI_HOME,
        process.env.GOOGLE_CLOUD_PROJECT,
        process.env.AGY_ADC_AUTH,
        process.env.USERPROFILE,
        process.env.HOME,
      ]),
    )
    .digest("hex");
}
export function pidAlive(pid?: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
export async function childActivity(pid?: number): Promise<Activity> {
  if (!pid || !Number.isSafeInteger(pid) || pid < 2) return "unknown";
  try {
    const win = process.platform === "win32";
    // A console host is infrastructure, not a user task. Child shells (including
    // hidden PowerShell) remain protected. POSIX descendants share a process group.
    const { stdout } = await promisify(execFile)(
      win ? "powershell.exe" : "ps",
      win
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -Filter 'ParentProcessId=" +
              pid +
              "' | Where-Object { $_.Name -ne 'conhost.exe' }).Count",
          ]
        : ["-eo", "pid=,ppid=,pgid="],
      { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (!/^\s*\d+(\s+\d+)*\s*$/.test(stdout)) return "unknown";
    if (win) return Number(stdout.trim()) > 0 ? "busy" : "idle";
    const rows = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/).map(Number));
    if (rows.some((row) => row.length !== 3) || !rows.some(([id]) => id === pid)) return "unknown";
    return rows.some(([id, ppid, pgid]) => id !== pid && (ppid === pid || pgid === pid)) ? "busy" : "idle";
  } catch {
    return "unknown";
  }
}

export interface Transport {
  pid?: number;
  closed: AbortSignal;
  exited(): boolean;
  dispose(): Promise<void>;
}
export type Notice = (sid: string, message: string) => void | Promise<void>;
export class Resident<T extends Transport> {
  readonly tasks = new Set<string>();
  readonly tools = new Set<string>();
  private readonly backgroundTools = new Set<string>();
  lastActivity = Date.now();
  busy = true;
  unclaimed = false;
  pending = 0;
  closing?: Promise<void>;
  health: "connected" | "disconnected" | "closing" = "connected";
  current?: (update: SessionUpdate) => void;
  commands?: SessionUpdate;
  activity: Activity = "unknown";
  activeRequest?: string;
  revision = 0;
  notice?: Notice;
  private hadChildren = false;
  private notified = new Set<string>();
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private unknownReported = false;
  private completionReported = false;
  private readonly toolRecipients = new Map<string, Notice>();
  private lastCompletion = 0;
  constructor(
    readonly id: string,
    public key: string,
    readonly wire: T,
    public policy: ResidentPolicy,
  ) {
    const lost = () => {
      if (this.health !== "connected") return;
      this.health = "disconnected";
      clearTimeout(this.noticeTimer);
      this.emit("disconnect", "Antigravity 连接已中断。后台任务状态未知；不会自动重放命令，请核对任务。");
    };
    if (wire.closed.aborted) lost();
    else wire.closed.addEventListener("abort", lost, { once: true });
  }
  touch() {
    this.lastActivity = Date.now();
    this.revision++;
  }
  emit(key: string, message: string, recipient = this.notice) {
    if (this.notified.has(key)) return;
    this.notified.add(key);
    if (this.notified.size > 256) this.notified.delete(this.notified.values().next().value!);
    if (recipient)
      void Promise.resolve()
        .then(() => recipient(this.id, message))
        .catch(() => console.warn("[Anti] 后台通知发送失败"));
  }
  event(update: SessionUpdate) {
    if (this.health !== "connected") return;
    if (update.sessionUpdate === "available_commands_update") this.commands = update;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.touch();
      const done = update.status === "completed" || update.status === "failed";
      const id = update.toolCallId;
      const background = this.backgroundTools.has(id) || !this.current;
      if (!done && this.notice && !this.toolRecipients.has(id)) this.toolRecipients.set(id, this.notice);
      const recipient = this.toolRecipients.get(id);
      if (done) this.toolRecipients.delete(id);
      if (done) {
        this.tools.delete(id);
        this.backgroundTools.delete(id);
      } else if (
        update.sessionUpdate === "tool_call" ||
        update.status === "in_progress" ||
        update.status === "pending"
      )
        this.tools.add(id);
      if (done && background) {
        this.completionReported = true;
        this.lastCompletion = Date.now();
        clearTimeout(this.noticeTimer);
        this.emit(
          "tool:" + id,
          update.status === "failed"
            ? "Antigravity 后台工具报告失败。"
            : "Antigravity 后台工具已结束，请核对结果。",
          recipient,
        );
      }
      if (background) return;
    }
    if (update.sessionUpdate === "subagent_update") {
      this.touch();
      const id = "sub:" + update.sessionId;
      if (update.state?.state === "idle") {
        if (this.tasks.delete(id)) this.emit(id, "Antigravity 后台子任务已返回空闲状态。");
      } else this.tasks.add(id);
    }
    if (update.sessionUpdate === "session_message" && !this.current) {
      this.touch();
      this.emit("message:" + update.messageId, "Antigravity 收到后台会话消息，请核对进度。");
    }
    const meta = update._meta as { antigravity?: { taskId?: string; taskStatus?: string } } | undefined;
    const task = meta?.antigravity;
    if (task?.taskId && task.taskStatus) {
      this.touch();
      if (["completed", "failed", "cancelled"].includes(task.taskStatus)) {
        this.tasks.delete(task.taskId);
        this.emit("task:" + task.taskId, "Antigravity 后台任务已结束：" + task.taskStatus);
      } else this.tasks.add(task.taskId);
    }
    if (this.current) this.current(update);
    else if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text" &&
      update.content.text.trim()
    ) {
      this.touch();
      // Late chunks from a locally cancelled foreground request are not new background messages.
      if (this.pending || (this.lastCompletion && Date.now() - this.lastCompletion < 30_000)) return;
      // Report an unsolicited response without forwarding raw output, secrets or tool data.
      clearTimeout(this.noticeTimer);
      const recipient = this.notice;
      this.noticeTimer = setTimeout(() => {
        if (!this.lastCompletion || Date.now() - this.lastCompletion >= 30_000) {
          this.lastCompletion = Date.now();
          this.emit("message:" + this.revision, "Antigravity 收到后台消息，请在原会话核对进度。", recipient);
        }
      }, 750);
      this.noticeTimer.unref?.();
    }
  }
  finishTurn() {
    for (const id of this.tools) this.backgroundTools.add(id);
    this.current = undefined;
    this.busy = false;
    this.touch();
    if (!this.pending) this.activeRequest = undefined;
  }
  get protected() {
    return (
      this.busy || this.pending > 0 || this.health !== "connected" || this.tools.size > 0 || this.tasks.size > 0
    );
  }
  async inspect(probe: typeof childActivity) {
    if (this.busy || this.pending || this.health !== "connected") return false;
    const revision = this.revision;
    const state = await probe(this.wire.pid).catch(() => "unknown" as const);
    if (this.revision !== revision || this.busy || this.pending || this.health !== "connected") return false;
    if (state === "unknown" && !this.unknownReported) {
      this.unknownReported = true;
      if (this.wire.pid) console.warn("[Anti] 子进程状态未知，暂不回收", this.wire.pid);
    }
    if (state !== "unknown") this.unknownReported = false;
    this.activity = state;
    if (state === "busy" && !this.hadChildren) {
      this.hadChildren = true;
      this.completionReported = false;
    }
    if (state === "idle" && this.hadChildren) {
      this.hadChildren = false;
      this.touch();
      if (!this.completionReported && !this.tasks.size && !this.tools.size) {
        this.lastCompletion = Date.now();
        clearTimeout(this.noticeTimer);
        this.emit("children:" + this.revision, "Antigravity 后台子进程已退出，请核对任务结果。");
      }
    }
    return !this.protected && state === "idle";
  }
  close() {
    if (this.closing) return this.closing;
    this.health = "closing";
    clearTimeout(this.noticeTimer);
    this.current = undefined;
    this.closing = this.wire.dispose().catch((error) => {
      this.health = "disconnected";
      this.closing = undefined;
      throw error;
    });
    return this.closing;
  }
}
export class ResidentPool<T extends Transport> {
  private entries = new Map<string, Resident<T>>();
  claim(unboundKey: string, key: string) {
    if (unboundKey === key || this.entries.has(key)) return;
    const entry = this.entries.get(unboundKey);
    if (
      !entry ||
      entry.busy ||
      entry.pending ||
      entry.current ||
      entry.health !== "connected" ||
      !entry.unclaimed
    )
      return;
    this.entries.delete(unboundKey);
    entry.key = key;
    entry.unclaimed = false;
    this.entries.set(key, entry);
  }
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private shuttingDown = false;
  private readonly interruptions = new Set<string>();
  constructor(private probe = childActivity) {}
  put(entry: Resident<T>) {
    if (this.shuttingDown || this.entries.has(entry.key)) throw new Error("Anti 连接重复或正在关闭。");
    this.entries.set(entry.key, entry);
    if (!this.timer) {
      this.timer = setInterval(() => void this.sweep().catch(() => console.warn("[Anti] 回收检查失败")), 15000);
      this.timer.unref?.();
    }
  }
  private async remove(entry: Resident<T>) {
    await entry.close();
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (!this.entries.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  async acquire(key: string, policy: ResidentPolicy) {
    if (this.shuttingDown) throw new Error("Antigravity 正在关闭。");
    if (this.interruptions.delete(key))
      throw new Error("Antigravity 原进程已退出，后台任务可能中断。未重放本次请求；核对后请重新发送。");
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.health === "closing") {
      await entry.closing;
      return;
    }
    if (entry.health === "disconnected" || entry.wire.exited()) {
      if (!entry.wire.exited() && pidAlive(entry.wire.pid))
        throw new Error("Antigravity 连接中断但原进程仍在；为保护后台任务不重复启动，请检查后显式关闭会话。");
      await this.remove(entry);
      throw new Error("Antigravity 原进程已退出，后台任务可能中断。未重放本次请求；核对后请重新发送。");
    }
    if (entry.busy || entry.pending) throw new Error("Antigravity 上一请求尚未确认结束，未重复提交。");
    entry.busy = true;
    entry.touch();
    entry.policy = policy;
    return entry;
  }
  release(entry: Resident<T>) {
    entry.finishTurn();
    if (entry.activity === "idle") entry.activity = "unknown";
    if (this.entries.get(entry.key) === entry && entry.policy.keepAlive !== false)
      void this.sweep().catch(() => console.warn("[Anti] 回收检查失败"));
  }
  async sweep(now = Date.now()) {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const idle: Array<{ entry: Resident<T>; revision: number }> = [];
      for (const entry of [...this.entries.values()]) {
        if (entry.health === "disconnected" && entry.wire.exited() && !entry.busy) {
          this.interruptions.add(entry.key);
          if (this.interruptions.size > 512)
            this.interruptions.delete(this.interruptions.values().next().value!);
          await this.remove(entry);
          continue;
        }
        if (
          entry.policy.preserveBackgroundTasks === false &&
          entry.activity === "idle" &&
          now - entry.lastActivity < (entry.policy.idleTimeoutMinutes ?? 60) * 60000 &&
          this.entries.size <= (entry.policy.maxIdleSessions ?? 5)
        )
          continue;
        if (await entry.inspect(this.probe)) idle.push({ entry, revision: entry.revision });
      }
      idle.sort((a, b) => b.entry.lastActivity - a.entry.lastActivity);
      for (const [index, { entry, revision }] of idle.entries()) {
        if (entry.protected || revision !== entry.revision || this.entries.get(entry.key) !== entry) continue;
        if (
          index >= (entry.policy.maxIdleSessions ?? 5) ||
          now - entry.lastActivity >= (entry.policy.idleTimeoutMinutes ?? 60) * 60000
        )
          await this.remove(entry);
      }
    } finally {
      this.sweeping = false;
    }
  }
  maintenanceLabels() {
    return [...this.entries.values()]
      .filter((entry) => entry.protected || entry.activity !== "idle")
      .map(
        (entry) =>
          "Antigravity: " +
          (entry.health !== "connected"
            ? "连接中断，请核对"
            : entry.activity === "unknown"
              ? "后台状态待确认"
              : "存在后台活动"),
      );
  }
  async retire(entry: Resident<T>) {
    await this.remove(entry);
  }
  async terminate(id?: string) {
    if (id === undefined) this.shuttingDown = true;
    const selected = [...this.entries.values()].filter((e) => id === undefined || e.id === id);
    const results = await Promise.allSettled(selected.map((e) => this.remove(e)));
    if (results.some((r) => r.status === "rejected"))
      throw new Error("部分 Antigravity 进程未确认退出，保留所有权。");
  }
  snapshot() {
    return [...this.entries.values()].map((e) => ({
      sessionId: e.id,
      pid: e.wire.pid,
      health: e.health,
      busy: e.busy,
      activeRequest: e.activeRequest,
      pending: e.pending,
      tools: e.tools.size,
      tasks: e.tasks.size,
      activity: e.activity,
      lastActivity: e.lastActivity,
    }));
  }
}
