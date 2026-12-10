import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { USER_DATA_DIR } from "./config.ts";

export type AntigravityGoalAction = { action: "start"; objective: string } | { action: "cancel" };
export type AntigravityGoalStatus = "active" | "cancel_requested" | "complete" | "cancelled" | "interrupted" | "unconfirmed" | "error";
export interface AntigravityGoalRecord {
  id: string; objective: string; status: AntigravityGoalStatus; updatedAt: string;
}
export const ANTIGRAVITY_CANCEL_GOAL = "Stop and cancel the current goal now. Do not start any new task. Confirm the native goal cancellation.";
const statuses = new Set<AntigravityGoalStatus>(["active","cancel_requested","complete","cancelled","interrupted","unconfirmed","error"]);

export function createAntigravityGoalStore(directory: string) {
  const file = (sid: string) => join(directory, createHash("sha256").update(sid).digest("hex") + ".json");
  const read = (sid: string): AntigravityGoalRecord | null => {
    if (!existsSync(file(sid))) return null;
    try {
      const value = JSON.parse(readFileSync(file(sid), "utf8")) as AntigravityGoalRecord;
      if (!value || typeof value.id !== "string" || !value.id || typeof value.objective !== "string" || !value.objective.trim() || !statuses.has(value.status) || typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))) throw new Error();
      return value;
    } catch { throw new Error("Antigravity Goal 本地状态损坏，未覆盖已有记录。"); }
  };
  const write = (sid: string, record: AntigravityGoalRecord) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = file(sid) + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
      renameSync(temp, file(sid));
    } finally { rmSync(temp, { force: true }); }
    return record;
  };
  const begin = (sid: string, objective: string) => {
    if (!objective.trim() || Array.from(objective).length > 4000) throw new Error("目标需要 1 至 4000 个字符。");
    return write(sid, { id: randomUUID(), objective: objective.trim(), status: "active", updatedAt: new Date().toISOString() });
  };
  const setStatus = (sid: string, id: string, status: AntigravityGoalStatus) => {
    const previous = read(sid);
    if (!previous || previous.id !== id || previous.status === "complete" || previous.status === "cancelled") return previous; // A late old turn cannot overwrite a new goal.
    return write(sid, { ...previous, status, updatedAt: new Date().toISOString() });
  };
  const requestCancel = (sid: string) => {
    const previous = read(sid);
    return previous ? setStatus(sid, previous.id, "cancel_requested") : null;
  };
  const clearEnded = (sid: string) => {
    const previous = read(sid);
    if (previous && previous.status !== "complete" && previous.status !== "cancelled") throw new Error("原生目标尚未确认结束。");
    rmSync(file(sid), { force: true });
  };
  return { read, begin, setStatus, requestCancel, clearEnded };
}
export type AntigravityGoalStore = ReturnType<typeof createAntigravityGoalStore>;
export const antigravityGoals = createAntigravityGoalStore(join(USER_DATA_DIR, "state", "antigravity-goals"));

export function describeAntigravityGoal(goal: AntigravityGoalRecord | null, running: boolean): string {
  if (!goal) return "ChatCCC 未记录此会话的原生目标；从 CLI 外部设置的 Goal 状态无法据此确认。用 /goal <目标> 启动。";
  return `Antigravity 原生 Goal（ChatCCC 接入记录）
目标：${goal.objective}
状态：${goal.status}
当前执行轮：${running ? "运行中" : "未运行"}
仅收到原生结束标记并正常结束请求后才确认完成／取消；未确认状态不会自动续跑。`;
}

/** Hold only possible native marker prefixes; never leak markers or lose split text. */
export function createAntigravityGoalTextFilter() {
  const markers = ["<!-- GOAL_COMPLETE -->", "<!-- GOAL_CANCELLED -->"] as const;
  let pending = "";
  let terminal: "complete" | "cancelled" | undefined;
  return {
    feed(chunk: string): string {
      let input = pending + chunk, output = ""; pending = "";
      while (input) {
        const index = input.indexOf("<!--");
        if (index < 0) {
          let tail = 0;
          for (let size = 1; size < markers[0].length && size <= input.length; size++) {
            if (markers.some(marker => marker.startsWith(input.slice(-size)))) tail = size;
          }
          output += input.slice(0, input.length - tail); pending = tail ? input.slice(-tail) : ""; break;
        }
        output += input.slice(0, index); input = input.slice(index);
        const complete = markers.find(marker => input.startsWith(marker));
        if (complete) {
          terminal = complete === markers[0] ? "complete" : "cancelled";
          input = input.slice(complete.length); continue;
        }
        if (markers.some(marker => marker.startsWith(input))) { pending = input; break; }
        output += input[0]; input = input.slice(1);
      }
      return output;
    },
    flush() { const value = pending; pending = ""; return value; },
    get terminal() { return terminal; },
  };
}
