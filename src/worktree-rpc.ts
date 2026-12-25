import type { IncomingMessage, ServerResponse } from "node:http";
import { readUtf8JsonBody } from "./agent-rpc-body.ts";
import { validateAgentCapabilityGrant } from "./agent-capability-grants.ts";
import { activePrompts, getChatsForSession } from "./session-chat-binding.ts";
import { beginSafeMaintenanceTrackedWork, isSafeMaintenanceAdmissionClosed } from "./safe-maintenance.ts";
import { executeWorktree, type Request, type Source } from "./worktree-service.ts";

export interface WorktreeTurn {
  source: Source;
  readOnly: boolean;
  allowSwitch: boolean;
  pending?: Request;
  delegated?: boolean;
}

export async function handleWorktreeRequest(req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (!path.startsWith("/api/agent/worktree/")) return false;
  const reply = (status: number, message: string) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: status < 400, message }));
    return true;
  };
  if (req.method !== "POST") return reply(405, "POST only");
  const action = path.slice("/api/agent/worktree/".length);
  if (action !== "create" && action !== "switch" && action !== "delegate" && action !== "status" && action !== "list")
    return reply(404, "Unknown worktree action");
  const release = beginSafeMaintenanceTrackedWork("worktree-rpc");
  try {
    const body = await readUtf8JsonBody<Record<string, unknown>>(req, 32768);
    const id = body?.session_id;
    if (typeof id !== "string" || !id || !validateAgentCapabilityGrant(id, body.grant)) return reply(403, "Invalid grant");
    const active = activePrompts.get(id);
    const turn = active?.worktree;
    if (!turn || active?.stopped || active?.controller.signal.aborted ||
        !getChatsForSession(id).includes(turn.source.chatId)) return reply(403, "No active initiating turn");
    if (action === "list" || action === "status") return reply(200, await executeWorktree(turn.source, { action }));
    if (turn.readOnly || body.share || body.cwd || body.open_id) return reply(403, "禁止修改或覆盖会话身份、路径和共享确认。");
    if (isSafeMaintenanceAdmissionClosed() || turn.pending || turn.delegated) return reply(409, "维护中或本轮已有工作树操作。");
    const field = (key: string, limit: number) => {
      const value = body[key];
      if (value === undefined) return undefined;
      if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error("无效参数：" + key);
      return value.trim();
    };
    const name = field("name", 1024);
    const model = field("model", 128);
    const effort = field("effort", 32);
    if (action !== "delegate" && (model !== undefined || effort !== undefined)) {
      return reply(400, "model 和 effort 仅支持 delegate 操作。");
    }
    const task: Request = {
      action: action === "switch" && body.main === true ? "main" : action,
      name,
      base: field("base", 200),
      tool: field("tool", 32),
      model,
      effort,
      prompt: field("prompt", 12000),
    };
    if (action === "delegate") {
      turn.delegated = true;
      return reply(200, await executeWorktree(turn.source, task));
    }
    if (!turn.allowSwitch) return reply(409, "本轮不能预约切换，请在普通消息中提出。");
    if (task.action === "switch" && !name) return reply(400, "请指定目标。");
    turn.pending = task;
    return reply(202, "已预约，尚未切换。请立即正常结束本轮；切换成功后系统将在原会话继续。");
  } catch (err) {
    return reply(400, (err as Error).message);
  } finally {
    release();
  }
}
