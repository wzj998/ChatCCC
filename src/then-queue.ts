import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ThenCommand =
  | { action: "add"; text: string }
  | { action: "list" | "clear" | "pause" | "resume" | "invalid" }
  | { action: "remove"; index: number };

export function parseThen(text: string): ThenCommand | null {
  const match = /^\/then(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const body = match[1]?.trim() ?? "";
  if (!body) return { action: "list" };
  const verb = body.toLowerCase();
  if (verb === "pause" || verb === "resume" || verb === "clear") return { action: verb };
  if (/^remove(?:\s|$)/i.test(body)) {
    const n = /^remove\s+([1-9]\d*)$/i.exec(body);
    return n ? { action: "remove", index: Number(n[1]) } : { action: "invalid" };
  }
  return { action: "add", text: body };
}

export interface ThenOrigin {
  sessionId: string;
  tool: string;
  chatId: string;
  openId: string;
  platform: string;
}
type Item = { id: string; text: string };
interface State extends ThenOrigin {
  items: Item[];
  running?: Item;
  paused?: string;
  goalPending?: boolean;
}
export interface ThenDriver {
  blocked(origin: ThenOrigin): boolean;
  bound(origin: ThenOrigin): boolean;
  run(origin: ThenOrigin, text: string): Promise<string>;
  notify(origin: ThenOrigin, text: string): Promise<unknown>;
}
const LIMIT = 50;
const keyOf = (id: string, tool: string) =>
  createHash("sha256")
    .update(JSON.stringify([tool, id]))
    .digest("hex");
const valid = (item: Item) =>
  item && typeof item.id === "string" && typeof item.text === "string" && !!item.text.trim();
const preview = (item: Item) => Array.from(item.text.replace(/\s+/g, " ")).slice(0, 80).join("");

/** Synchronous admission/claim; never hold a filesystem lock across a model turn. */
export class ThenQueue {
  private readonly queues = new Map<string, State>();
  private readonly pumps = new Set<string>();
  private readonly goals = new Set<string>();
  private readonly requested = new Set<string>();
  constructor(
    private readonly dir: string,
    private readonly driver: ThenDriver,
  ) {}

  private save(key: string, state: State) {
    const path = join(this.dir, key + ".json");
    if (!state.running && !state.items.length) {
      rmSync(path, { force: true });
      this.queues.delete(key);
      return;
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = path + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(temp, path);
      this.queues.set(key, state);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private load(origin: ThenOrigin, key: string): State {
    const memory = this.queues.get(key);
    if (memory) return memory;
    let raw: string;
    try {
      raw = readFileSync(join(this.dir, key + ".json"), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...origin, items: [] };
      throw e;
    }
    const q = JSON.parse(raw) as State;
    if (
      q?.sessionId !== origin.sessionId ||
      q.tool !== origin.tool ||
      !Array.isArray(q.items) ||
      !q.items.every(valid) ||
      (q.running !== undefined && !valid(q.running)) ||
      q.items.length > LIMIT + 1
    )
      throw new Error("Invalid /then queue");
    // A lost process might have applied side effects before recording success.
    // A first /then resume after a restart is an explicit decision to retry.
    q.paused = q.running
      ? "重启时任务未确认结束，第 1 项可能已执行；请先核对再恢复或移除。"
      : "服务重启后等待手动恢复。";
    if (q.running) q.items.unshift(q.running);
    delete q.running;
    this.queues.set(key, q);
    return q;
  }

  command(origin: ThenOrigin, cmd: ThenCommand): string {
    const key = keyOf(origin.sessionId, origin.tool);
    const old = this.load(origin, key);
    if (old.chatId !== origin.chatId || old.openId !== origin.openId || old.platform !== origin.platform)
      return "该会话已有其他来源的 /then 队列，请在原聊天由原发送者管理。";
    const q = { ...old, items: [...old.items] };
    if (this.goals.has(key)) q.goalPending = true;
    if (cmd.action === "list") {
      const lines = [
        q.paused ? "队列已暂停：" + q.paused : q.goalPending ? "等待 Goal 完成" : "后续任务队列",
      ];
      if (q.running) lines.push("执行中：" + preview(q.running));
      lines.push(...q.items.map((item, i) => i + 1 + ". " + preview(item)));
      if (!q.items.length) lines.push("暂无等待任务。");
      return lines.join("\n");
    }
    if (cmd.action === "invalid") return "用法：/then remove <正整数序号>";
    if (cmd.action === "remove") {
      if (!Number.isSafeInteger(cmd.index) || cmd.index < 1 || cmd.index > q.items.length)
        return "等待队列中没有这个序号。";
      q.items.splice(cmd.index - 1, 1);
      this.save(key, q);
      return "已移除第 " + cmd.index + " 项。";
    }
    if (cmd.action === "clear") {
      q.items = [];
      this.save(key, q);
      return "已清空等待队列，不中断当前任务。";
    }
    if (cmd.action === "pause") {
      if (!q.items.length && !q.running) return "暂无等待任务。";
      q.paused = "手动暂停";
      this.save(key, q);
      return "已暂停后续调度，当前任务不受影响。";
    }
    if (cmd.action === "resume") {
      if (!q.items.length && !q.running) return "暂无等待任务。";
      if (q.goalPending) return "Goal 尚未完成。请先完成 Goal，或清除目标后手动恢复队列。";
      delete q.paused;
      this.save(key, q);
      this.wake(q.sessionId, q.tool);
      return "已恢复后续调度。";
    }
    if (cmd.action !== "add" || !cmd.text.trim()) return "用法：/then <任务>";
    if (q.items.length >= LIMIT) return "等待队列已满（50 项），请先移除任务。";
    q.items.push({ id: randomUUID(), text: cmd.text });
    this.save(key, q);
    const position = q.items.length;
    const alreadyRunning = q.running !== undefined;
    this.wake(q.sessionId, q.tool);
    const saved = this.queues.get(key);
    return q.paused
      ? "已排在第 " + position + " 项，队列已暂停。请用 /then 查看，/then resume 恢复。"
      : q.goalPending
        ? "已加入 /then 队列，等待 Goal 完成。"
        : saved?.running && !alreadyRunning
          ? "正在执行后续任务。"
          : "已加入 /then 等待队列，第 " + position + " 项。";
  }

  pause(id: string, tool: string, reason: string) {
    const key = keyOf(id, tool),
      q = this.queues.get(key);
    if (!q) return;
    if (q.paused && q.paused !== "Goal 未确认完成，未执行后续任务。") return;
    q.paused = reason;
    this.save(key, q);
    void this.driver
      .notify(q, "/then 已暂停：" + reason + " 用 /then 查看，核对后 /then resume 恢复。")
      .catch(() => {});
  }

  beginGoal(id: string, tool: string) {
    const key = keyOf(id, tool);
    this.goals.add(key);
    const q = this.queues.get(key);
    if (q) {
      q.goalPending = true;
      this.save(key, q);
    }
  }
  private goalQueue(id: string, tool: string, key: string) {
    // A goal may finish after restart before the owner next opens /then.
    // Restore its queue paused; only update the gate, not the execution permission.
    const q = this.load({ sessionId: id, tool, chatId: "", openId: "", platform: "" }, key);
    return q.running || q.items.length ? q : undefined;
  }
  clearGoal(id: string, tool: string) {
    const key = keyOf(id, tool),
      q = this.goalQueue(id, tool, key);
    this.goals.delete(key);
    if (!q || !q.goalPending) return;
    q.goalPending = false;
    q.paused = "目标已清除，核对后可手动恢复。";
    this.save(key, q);
    void this.driver
      .notify(q, "目标已清除，/then 队列已暂停。核对后可用 /then resume 继续。")
      .catch(() => {});
  }

  goal(id: string, tool: string, complete: boolean) {
    const key = keyOf(id, tool),
      q = this.goalQueue(id, tool, key);
    if (complete) this.goals.delete(key);
    else this.goals.add(key);
    if (!q) return;
    q.goalPending = !complete;
    if (complete && q.paused === "Goal 未确认完成，未执行后续任务。") delete q.paused;
    this.save(key, q);
    if (!complete) this.pause(id, tool, "Goal 未确认完成，未执行后续任务。");
    else this.wake(id, tool);
  }

  // Only armed work participates in safe maintenance. Recovered and paused
  // queues remain on disk and never prevent an intentional maintenance restart.
  hasWork(id: string, tool: string): boolean {
    const q = this.load({ sessionId: id, tool, chatId: "", openId: "", platform: "" }, keyOf(id, tool));
    return this.goals.has(keyOf(id, tool)) || Boolean(q.running || q.goalPending || q.items.length);
  }

  pendingSessions(): string[] {
    return [...this.queues.values()]
      .filter((q) => !q.paused && !q.goalPending && (q.running || q.items.length))
      .map((q) => q.sessionId);
  }

  wake(id: string, tool: string) {
    const key = keyOf(id, tool);
    const queue = this.queues.get(key);
    if (!queue || queue.paused || queue.goalPending || !queue.items.length || this.driver.blocked(queue))
      return;
    if (this.pumps.has(key)) {
      this.requested.add(key);
      return;
    }
    this.pumps.add(key);
    void this.drain(key)
      .catch(() => {
        const q = this.queues.get(key);
        if (q) {
          q.paused = "队列读写失败，已停止自动执行。";
          void this.driver.notify(q, q.paused).catch(() => {});
        }
      })
      .finally(() => {
        this.pumps.delete(key);
        // A command can arrive during promise settlement, after the loop returned.
        if (this.requested.delete(key)) this.wake(id, tool);
      });
  }

  private async drain(key: string) {
    for (;;) {
      const q = this.queues.get(key);
      if (
        !q ||
        q.running ||
        q.paused ||
        q.goalPending ||
        this.goals.has(key) ||
        !q.items.length ||
        this.driver.blocked(q)
      )
        return;
      if (!this.driver.bound(q)) {
        this.pause(q.sessionId, q.tool, "会话绑定已改变，不会转发到其他聊天。");
        return;
      }
      // Commit the claim before exposing running state or executing side effects.
      const [item, ...waiting] = q.items;
      const claimed = { ...q, items: waiting, running: item };
      this.save(key, claimed);
      let result: string;
      try {
        result = await this.driver.run(claimed, item.text);
      } catch {
        result = "error";
      }
      // Re-read: the user may have appended, removed, paused, or cleared while running.
      const last = this.queues.get(key);
      if (!last || last.running?.id !== item.id) return;
      const current = { ...last, items: [...last.items] };
      delete current.running;
      // If saving completion fails, leave an actionable paused in-memory
      // queue; the old on-disk claim will require confirmation on restart.
      this.queues.set(key, current);
      if (result !== "done") {
        current.items.unshift(item);
        current.paused = "上项未正常完成，已保留在第 1 项。恢复将重试，若已有副作用请先移除。";
        this.save(key, current);
        void this.driver
          .notify(current, "/then 已暂停：" + current.paused + " 用 /then 查看。")
          .catch(() => {});
        return;
      }
      this.save(key, current);
    }
  }
}
