import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { PlatformAdapter } from "./platform-adapter.ts";
import { isAgentTool } from "./agent-tool.ts";
import { getDefaultCwd, resolveDefaultAgentTool } from "./config.ts";
import { validateDelegateEffort, validateDelegateModel } from "./agent-delegate-task-rpc.ts";
import { getAdapterForTool, loadSessionRegistryForBinding, worktreeDirectory, worktreeBusy } from "./session.ts";
import { getChatsForSession } from "./session-chat-binding.ts";
import { checkLocation, createTree, inspectRepo, isDirty, samePath, selectTree, type Location } from "./git-worktree.ts";

export interface Source {
  id: string;
  tool: string;
  chatId: string;
  openId: string;
  platform: PlatformAdapter;
}
export interface Request {
  action: "status" | "list" | "create" | "switch" | "main" | "delegate";
  name?: string;
  base?: string;
  tool?: string;
  model?: string;
  effort?: string;
  prompt?: string;
  share?: boolean;
}

const help = "/wt • /wt list • /wt new [名称] [--from 起点] • /wt use 名称 [--share] • /wt main [--share] • /new [Agent] --wt [名称]";
export function parseWorktree(text: string): Request | undefined {
  const delegate = /^\/new(?:\s+([^\s]+))?\s+--wt(?=\s|$)/i.exec(text);
  if (!delegate && !/^\/wt(?:\s|$)/i.test(text)) return;
  const args = text.slice(delegate?.[0].length ?? 3).trim().split(/\s+/).filter(Boolean);
  const verb = delegate ? "delegate" : args.shift()?.toLowerCase() ?? "status";
  if ((verb === "status" || verb === "list") && !args.length) return { action: verb };
  if (verb === "use" || verb === "main") {
    const share = args.at(-1) === "--share";
    if (share) args.pop();
    if (verb === "main" && !args.length) return { action: "main", share };
    if (verb === "use" && args.length) return { action: "switch", name: args.join(" "), share };
  }
  if (verb === "new" || delegate) {
    const name = args[0] === "--from" ? undefined : args.shift();
    if (args.length && (args.length !== 2 || args[0] !== "--from")) throw new Error(help);
    return { action: delegate ? "delegate" : "create", name, base: args[1], tool: delegate?.[1]?.toLowerCase() };
  }
  throw new Error(help);
}

function bindingPath(tool: string, id: string) {
  const key = createHash("sha256").update(JSON.stringify([tool, id])).digest("hex");
  return join(worktreeDirectory(), key + ".json");
}

export async function location(tool: string, id: string): Promise<Location | undefined> {
  try {
    const value = JSON.parse(await readFile(bindingPath(tool, id), "utf8"));
    if (!isAbsolute(value.cwd) || !isAbsolute(value.main)) throw new Error("工作树记录无效。");
    return value;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return undefined;
  }
}

export async function sessionDirectory(tool: string, id: string, fallback?: string) {
  const loc = await location(tool, id);
  if (!loc) return fallback;
  await checkLocation(loc);
  return loc.cwd;
}

async function persist(src: Source, value: Location) {
  const path = bindingPath(src.tool, src.id);
  const tmp = path + "." + randomUUID();
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

const switching = new Set<string>();
const reserved = new Set<string>();
export const switchingWorktree = (id: string) => switching.has(id);

async function occupied(src: Source, target: string) {
  const all = Object.values(await loadSessionRegistryForBinding());
  for (const row of all) {
    if (!row.sessionId || row.sessionId === src.id) continue;
    const path = (await location(row.tool, row.sessionId))?.cwd ?? row.lastCwd ?? row.person?.workspace;
    if (!path) continue;
    const rel = relative(target, path);
    if (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)) return true;
  }
  return false;
}

export async function executeWorktree(src: Source, req: Request): Promise<string> {
  const change = ["create", "switch", "main"].includes(req.action);
  const delegate = req.action === "delegate";
  const { id, tool, chatId, platform, openId } = src;
  if (delegate && (!openId || platform.kind !== "feishu")) throw new Error("另开会话需要飞书发起者。");
  if (!id && !delegate) throw new Error("请先在已有会话使用 /wt。");
  const agent = req.tool === "anti" ? "antigravity" : req.tool ?? resolveDefaultAgentTool();
  if (delegate && !isAgentTool(agent)) throw new Error("未知 Agent。");
  const model = delegate ? validateDelegateModel(req.model, agent) : undefined;
  const effort = delegate ? validateDelegateEffort(req.effort, agent) : undefined;
  const guard = async () => {
    if (worktreeBusy(id, tool)) throw new Error("请等会话空闲并清空待执行队列后再切换工作树。");
    const row = (await loadSessionRegistryForBinding())[chatId];
    if (row?.sessionId !== id || row.tool !== tool || getChatsForSession(id).length !== 1)
      throw new Error("会话绑定已变化或被多个聊天共享，无法原地切换。");
  };
  if (switching.has(id)) throw new Error("工作树切换中，请稍后重试。");
  if (change) switching.add(id);
  let created: string | undefined;
  let reservation: string | undefined;
  try {
    if (change) await guard();
    const adapter = id ? getAdapterForTool(tool, id) : undefined;
    if (change && !adapter?.verifyWorktree) throw new Error("该引擎无法验证跨目录恢复，请用 /new --wt 另开会话。");
    const loc = id ? await location(tool, id) : undefined;
    const cwd = loc?.cwd ?? (adapter ? (await adapter.getSessionInfo(id))?.cwd : await getDefaultCwd(chatId));
    if (!cwd) throw new Error("无法确定当前会话工作目录。");
    const repo = await inspectRepo(loc && req.action === "main" ? loc.main : cwd);
    if (loc && !samePath(loc.main, repo.main)) throw new Error("仓库归属已变化，拒绝切换。");
    if (req.action === "list") return repo.trees.map(t =>
      (samePath(t.path, repo.root) ? "▶ " : "") + (t.branch || t.head.slice(0, 10)) + " · " + t.path + (t.stale ? "（失效）" : "")
    ).join("\n");
    const dirty = req.action !== "main" && await isDirty(repo.root);
    if (req.action === "status") return [repo.root, repo.current.branch || repo.current.head, dirty ? "有未提交修改" : "工作区干净"].join("\n");
    const target = delegate || req.action === "create"
      ? await createTree(repo, req.name, req.base)
      : req.action === "main" ? repo.trees[0] : selectTree(repo, req.name ?? "");
    if (delegate || req.action === "create") created = target.path;
    if (delegate) {
      const { delegateAgentTask } = await import("./agent-delegate-task.ts");
      const result = await delegateAgentTask({
        platform,
        tool: agent,
        cwd: target.path,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        openIds: [openId],
        backgroundPrompt: true,
        promptText: req.prompt ?? "",
        chatNamePrefix: target.branch,
      });
      return "已创建独立会话 " + result.sessionId + " · " + target.path + "，原会话未切换。";
    }
    if (!change || !adapter?.verifyWorktree) throw new Error(help);
    if (samePath(target.path, cwd)) return "已在此工作树：" + cwd;
    const key = process.platform === "win32" ? target.path.toLowerCase() : target.path;
    if (reserved.has(key)) throw new Error("目标工作树正被切换，请稍后重试。");
    reservation = key;
    reserved.add(key);
    if (!req.share && await occupied(src, target.path))
      throw new Error("其他会话正在使用目标目录，确认共享请亲自发送 /wt use " + target.path + " --share");
    const next = { cwd: target.path, main: repo.main };
    await checkLocation(next);
    await adapter.verifyWorktree(id, next.cwd);
    try {
      await guard();
      await persist(src, next);
    } catch (err) {
      // Resume may update a native runtime before we commit the local binding.
      await adapter.verifyWorktree(id, cwd).catch(() => {});
      throw err;
    }
    return "已原地切换：" + target.path + "\n分支：" + (target.branch || target.head) +
      "\n原会话不变。未迁移本地修改、依赖或后台进程。" + (dirty && req.action !== "main" ? "原工作树有未提交修改。" : "");
  } catch (err) {
    if (created) throw new Error((err as Error).message + "\n已保留新工作树：" + created + "，未切换原会话。");
    throw err;
  } finally {
    if (reservation) reserved.delete(reservation);
    if (change) switching.delete(id);
  }
}
