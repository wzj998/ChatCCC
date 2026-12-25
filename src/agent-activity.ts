import type { UnifiedBlock } from "./adapters/adapter-interface.ts";

export type AgentActivityKind =
  | "starting"
  | "thinking"
  | "tool"
  | "processing"
  | "responding"
  | "reconnecting"
  | "searching"
  | "compacting";

/** The user-visible activity of a running Agent turn. */
export interface AgentActivity {
  kind: AgentActivityKind;
  /** Time when the current activity began, used for truthful elapsed time. */
  startedAt: number;
  toolName?: string;
  toolCount?: number;
  attempt?: number;
}

interface ActiveTool {
  id: string;
  name: string;
  startedAt: number;
}

const MAX_BACKGROUND_TOOL_IDS = 256;

export interface AgentActivityTracker {
  activity: AgentActivity;
  activeTools: Map<string, ActiveTool>;
  /** Background/daemon or detached tool call IDs whose late tool_result must not hijack foreground state. */
  backgroundToolIds: Set<string>;
  nextAnonymousToolId: number;
}

export function createAgentActivityTracker(now = Date.now()): AgentActivityTracker {
  return {
    activity: { kind: "starting", startedAt: now },
    activeTools: new Map(),
    backgroundToolIds: new Set(),
    nextAnonymousToolId: 1,
  };
}

function recordBackgroundToolId(tracker: AgentActivityTracker, id: string): void {
  if (!id) return;
  tracker.backgroundToolIds.add(id);
  while (tracker.backgroundToolIds.size > MAX_BACKGROUND_TOOL_IDS) {
    const oldest = tracker.backgroundToolIds.values().next().value as string | undefined;
    if (!oldest) break;
    tracker.backgroundToolIds.delete(oldest);
  }
}

/**
 * Recognizes explicit background/daemon tool parameters across all supported agents:
 * Antigravity (`IsDaemon`), Claude (`run_in_background`), DeepCCC (`runInBackground`),
 * Cursor/Codex/DSH/MCP (`is_background`, `isBackground`, `background`, `daemon`, `detached`).
 */
function isBackgroundToolInput(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const rec = input as Record<string, unknown>;
  return rec.IsDaemon === true
    || rec.isDaemon === true
    || rec.daemon === true
    || rec.run_in_background === true
    || rec.runInBackground === true
    || rec.is_background === true
    || rec.isBackground === true
    || rec.background === true
    || rec.detached === true;
}

function demoteActiveToolsToBackground(tracker: AgentActivityTracker): void {
  for (const id of tracker.activeTools.keys()) {
    if (!id.startsWith("anonymous:")) {
      recordBackgroundToolId(tracker, id);
    }
  }
  tracker.activeTools.clear();
}

function sameVisibleActivity(left: AgentActivity, right: AgentActivity): boolean {
  return left.kind === right.kind
    && left.attempt === right.attempt
    && left.toolName === right.toolName
    && left.toolCount === right.toolCount;
}

function setActivity(tracker: AgentActivityTracker, next: AgentActivity): boolean {
  if (sameVisibleActivity(tracker.activity, next)) return false;
  tracker.activity = next;
  return true;
}

function refreshToolActivity(tracker: AgentActivityTracker): boolean {
  const tools = [...tracker.activeTools.values()];
  const first = tools[0];
  if (!first) return false;
  return setActivity(tracker, {
    kind: "tool",
    startedAt: first.startedAt,
    toolName: first.name,
    toolCount: tools.length,
  });
}

function removeCompletedTool(tracker: AgentActivityTracker, toolUseId: string): boolean {
  if (toolUseId && tracker.activeTools.delete(toolUseId)) return true;

  // Older adapters did not always include a tool ID. Prefer an anonymous entry;
  // if there is only one active call, it is still safe to match that result.
  const anonymousId = [...tracker.activeTools.keys()].find((id) => id.startsWith("anonymous:"));
  if (anonymousId) {
    tracker.activeTools.delete(anonymousId);
    return true;
  }
  if (tracker.activeTools.size === 1) {
    const onlyId = tracker.activeTools.keys().next().value as string | undefined;
    if (onlyId) {
      tracker.activeTools.delete(onlyId);
      return true;
    }
  }
  return false;
}

/**
 * Applies one normalized Agent event and returns whether the persisted activity
 * changed. Foreground tool calls take precedence until completed or detached.
 */
export function updateAgentActivity(
  tracker: AgentActivityTracker,
  block: UnifiedBlock,
  now = Date.now(),
): boolean {
  if (block.type === "tool_use") {
    const toolName = block.name || "未知工具";
    if (isBackgroundToolInput(block.input)) {
      if (block.id) recordBackgroundToolId(tracker, block.id);
      if (tracker.activeTools.size > 0) return false;
      return setActivity(tracker, {
        kind: "tool",
        startedAt: now,
        toolName,
        toolCount: 1,
      });
    }

    const id = block.id || `anonymous:${tracker.nextAnonymousToolId++}`;
    const existing = tracker.activeTools.get(id);
    tracker.activeTools.set(id, {
      id,
      name: toolName,
      startedAt: existing?.startedAt ?? now,
    });
    return refreshToolActivity(tracker);
  }

  if (block.type === "tool_result") {
    if (block.tool_use_id && tracker.backgroundToolIds.delete(block.tool_use_id)) {
      if (tracker.activeTools.size > 0) return false;
      if (tracker.activity.kind === "tool") {
        return setActivity(tracker, { kind: "processing", startedAt: now });
      }
      return false;
    }
    const removedForeground = removeCompletedTool(tracker, block.tool_use_id);
    if (tracker.activeTools.size > 0) return refreshToolActivity(tracker);
    if (removedForeground || tracker.activity.kind === "tool") {
      return setActivity(tracker, { kind: "processing", startedAt: now });
    }
    return false;
  }

  if (tracker.activeTools.size > 0) {
    // Claude streams `input_json_delta` as `agent_progress(responding)` while building
    // parallel tool calls; keep foreground tools active for responding-only signals,
    // but demote still-open tools whenever the model resumes reasoning, prose, or compaction
    // (e.g. a command that detached into a background task after WaitMsBeforeAsync).
    const resumedForegroundModelPhase =
      block.type === "thinking"
      || block.type === "redacted_thinking"
      || (block.type === "agent_progress" && block.phase === "reasoning")
      || block.type === "text"
      || block.type === "text_final"
      || block.type === "compact_boundary"
      || (block.type === "agent_status" && (block.status === "compacting" || block.status === "reconnecting"));
    if (!resumedForegroundModelPhase) return false;
    demoteActiveToolsToBackground(tracker);
  }

  switch (block.type) {
    case "agent_progress":
      return setActivity(tracker, { kind: block.phase === "responding" ? "responding" : "thinking", startedAt: now });
    case "text_reset":
      return setActivity(tracker, { kind: "responding", startedAt: now });
    case "agent_status":
      return setActivity(tracker, {
        kind: block.status,
        startedAt: now,
        ...(block.attempt ? { attempt: block.attempt } : {}),
      });
    case "thinking":
    case "redacted_thinking":
      return setActivity(tracker, { kind: "thinking", startedAt: now });
    case "text":
    case "text_final":
      return setActivity(tracker, { kind: "responding", startedAt: now });
    case "search_result":
      return setActivity(tracker, { kind: "searching", startedAt: now });
    case "compact_boundary":
      return setActivity(tracker, { kind: "compacting", startedAt: now });
    case "input_injected":
      // 协作式让位：注入本身不是 agent 活动，不改变状态标题。
      return false;
  }
}

function formatElapsed(startedAt: number, now: number): string {
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return `${totalMinutes}分${seconds}秒`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}小时${minutes}分`;
}

function displayToolName(name: string | undefined): string {
  const normalized = (name || "未知工具").replace(/\s+/g, " ").trim();
  return normalized.length > 24 ? `${normalized.slice(0, 23)}…` : normalized;
}

export function formatAgentActivityTitle(
  activity: AgentActivity | undefined,
  now = Date.now(),
): string {
  if (!activity) return "正在处理";

  let label: string;
  switch (activity.kind) {
    case "starting":
      label = "正在启动 Agent";
      break;
    case "thinking":
      label = "思考中";
      break;
    case "tool": {
      const count = Math.max(1, activity.toolCount ?? 1);
      label = `正在执行 ${displayToolName(activity.toolName)}${count > 1 ? ` 等 ${count} 项` : ""}`;
      break;
    }
    case "processing":
      label = "正在处理工具结果";
      break;
    case "responding":
      label = "正在生成回复";
      break;
    case "reconnecting":
      label = `正在重新连接模型服务${activity.attempt ? `（第 ${activity.attempt} 次）` : ""}`;
      break;
    case "searching":
      label = "正在处理搜索结果";
      break;
    case "compacting":
      label = "正在整理上下文";
      break;
  }
  return `${label} · ${formatElapsed(activity.startedAt, now)}`;
}
