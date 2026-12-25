import { describe, expect, it } from "vitest";

import {
  createAgentActivityTracker,
  formatAgentActivityTitle,
  updateAgentActivity,
} from "../agent-activity.ts";

describe("agent activity", () => {
  it("updates reconnection attempt counts without adding reply text", () => {
    const tracker = createAgentActivityTracker(0);
    updateAgentActivity(tracker, { type: "agent_status", status: "reconnecting", attempt: 1 }, 1000);
    updateAgentActivity(tracker, { type: "agent_status", status: "reconnecting", attempt: 3 }, 2000);
    expect(formatAgentActivityTitle(tracker.activity, 3000)).toContain("第 3 次");
  });
  it("starts with an explicit startup status", () => {
    const tracker = createAgentActivityTracker(1_000);

    expect(formatAgentActivityTitle(tracker.activity, 4_000)).toBe("正在启动 Agent · 3秒");
  });

  it("keeps the thinking timer stable across repeated thinking blocks", () => {
    const tracker = createAgentActivityTracker(1_000);

    expect(updateAgentActivity(tracker, { type: "thinking", thinking: "first" }, 2_000)).toBe(true);
    expect(updateAgentActivity(tracker, { type: "thinking", thinking: "second" }, 5_000)).toBe(false);
    expect(formatAgentActivityTitle(tracker.activity, 8_000)).toBe("思考中 · 6秒");
  });

  it("shows the active tool name and elapsed time", () => {
    const tracker = createAgentActivityTracker(1_000);

    updateAgentActivity(tracker, {
      type: "tool_use",
      id: "tool-1",
      name: "Bash",
      input: { command: "npm test" },
    }, 3_000);

    expect(formatAgentActivityTitle(tracker.activity, 38_000)).toBe("正在执行 Bash · 35秒");
  });

  it("tracks parallel tools and keeps the remaining tool after one result", () => {
    const tracker = createAgentActivityTracker(1_000);

    updateAgentActivity(tracker, { type: "tool_use", id: "read", name: "Read", input: {} }, 2_000);
    updateAgentActivity(tracker, { type: "tool_use", id: "grep", name: "Grep", input: {} }, 3_000);
    expect(formatAgentActivityTitle(tracker.activity, 4_000)).toBe("正在执行 Read 等 2 项 · 2秒");

    updateAgentActivity(tracker, {
      type: "tool_result",
      tool_use_id: "read",
      content: "done",
    }, 5_000);
    expect(formatAgentActivityTitle(tracker.activity, 7_000)).toBe("正在执行 Grep · 4秒");

    updateAgentActivity(tracker, {
      type: "tool_result",
      tool_use_id: "grep",
      content: "done",
    }, 8_000);
    expect(formatAgentActivityTitle(tracker.activity, 10_000)).toBe("正在处理工具结果 · 2秒");
  });

  it("switches to response and context-compaction statuses", () => {
    const tracker = createAgentActivityTracker(1_000);

    updateAgentActivity(tracker, { type: "text", text: "answer" }, 2_000);
    expect(formatAgentActivityTitle(tracker.activity, 3_000)).toBe("正在生成回复 · 1秒");

    updateAgentActivity(tracker, {
      type: "compact_boundary",
      trigger: "auto",
      pre_tokens: 100_000,
    }, 4_000);
    expect(formatAgentActivityTitle(tracker.activity, 5_000)).toBe("正在整理上下文 · 1秒");
  });

  it("uses explicit DeepCCC phase events before text is emitted", () => {
    const tracker = createAgentActivityTracker(1_000);

    expect(updateAgentActivity(tracker, { type: "agent_status", status: "compacting" }, 2_000)).toBe(true);
    expect(tracker.activity).toEqual({ kind: "compacting", startedAt: 2_000 });

    expect(updateAgentActivity(tracker, { type: "agent_status", status: "responding" }, 5_000)).toBe(true);
    expect(tracker.activity).toEqual({ kind: "responding", startedAt: 5_000 });
  });

  it("shows invisible DeepCCC reasoning progress as thinking without exposing its content", () => {
    const tracker = createAgentActivityTracker(1_000);

    expect(updateAgentActivity(tracker, { type: "agent_progress", phase: "reasoning" }, 2_000)).toBe(true);
    expect(tracker.activity).toEqual({ kind: "thinking", startedAt: 2_000 });
    expect(updateAgentActivity(tracker, { type: "agent_progress", phase: "reasoning" }, 5_000)).toBe(false);
  });

  it("labels streamed reply progress as responding without appending reasoning",()=>{
    const tracker=createAgentActivityTracker(1000);
    updateAgentActivity(tracker,{type:"agent_progress",phase:"reasoning"},2000);
    expect(updateAgentActivity(tracker,{type:"agent_progress",phase:"responding"},3000)).toBe(true);
    expect(tracker.activity).toEqual({kind:"responding",startedAt:3000});
  });

  it("formats longer elapsed time without decorative animation", () => {
    expect(formatAgentActivityTitle({ kind: "thinking", startedAt: 1_000 }, 74_000)).toBe("思考中 · 1分13秒");
  });

  it.each([
    { label: "Antigravity IsDaemon", input: { CommandLine: "npm run dev", IsDaemon: true } },
    { label: "Claude run_in_background", input: { command: "npm run dev", run_in_background: true } },
    { label: "DeepCCC runInBackground", input: { command: "npm run dev", runInBackground: true } },
    { label: "Cursor/Codex/DSH background", input: { command: "npm run dev", is_background: true } },
    { label: "generic background flag", input: { command: "npm run dev", background: true } },
  ])("does not let $label daemon tools pin the activity header or clobber foreground tools", ({ input }) => {
    const tracker = createAgentActivityTracker(1_000);

    // Daemon launches and shows briefly while no foreground tool is running
    expect(updateAgentActivity(tracker, {
      type: "tool_use",
      id: "daemon-1",
      name: "npm run dev",
      input,
    }, 2_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 4_000)).toBe("正在执行 npm run dev · 2秒");

    // Foreground tool starts -> must show foreground tool cleanly (not "npm run dev 等 2 项")
    expect(updateAgentActivity(tracker, {
      type: "tool_use",
      id: "fg-read",
      name: "Read",
      input: { path: "src/main.ts" },
    }, 5_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 8_000)).toBe("正在执行 Read · 3秒");

    // Foreground tool finishes -> transitions to processing (does NOT snap back to npm run dev)
    expect(updateAgentActivity(tracker, {
      type: "tool_result",
      tool_use_id: "fg-read",
      content: "ok",
    }, 9_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 11_000)).toBe("正在处理工具结果 · 2秒");

    // Model thinks & starts another foreground tool
    expect(updateAgentActivity(tracker, { type: "agent_progress", phase: "reasoning" }, 12_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 15_000)).toBe("思考中 · 3秒");

    expect(updateAgentActivity(tracker, {
      type: "tool_use",
      id: "fg-test",
      name: "npm test",
      input: { command: "npm test" },
    }, 16_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 20_000)).toBe("正在执行 npm test · 4秒");

    // Late daemon tool_result arrives while fg-test is running -> must NOT pop fg-test!
    expect(updateAgentActivity(tracker, {
      type: "tool_result",
      tool_use_id: "daemon-1",
      content: "terminated",
      is_error: true,
    }, 21_000)).toBe(false);
    expect(formatAgentActivityTitle(tracker.activity, 24_000)).toBe("正在执行 npm test · 8秒");
  });

  it("demotes implicitly backgrounded tools once foreground reasoning or text resumes", () => {
    const tracker = createAgentActivityTracker(1_000);

    // Command started without IsDaemon (e.g., WaitMsBeforeAsync exceeded into background task)
    updateAgentActivity(tracker, {
      type: "tool_use",
      id: "async-cmd",
      name: "long-build",
      input: { CommandLine: "npm run build", WaitMsBeforeAsync: 5000 },
    }, 2_000);
    expect(formatAgentActivityTitle(tracker.activity, 12_000)).toBe("正在执行 long-build · 10秒");

    // Claude input_json_delta emits agent_progress(responding) -> must NOT prematurely demote active tool
    expect(updateAgentActivity(tracker, { type: "agent_progress", phase: "responding" }, 13_000)).toBe(false);
    expect(formatAgentActivityTitle(tracker.activity, 14_000)).toBe("正在执行 long-build · 12秒");

    // Model resumes reasoning while async-cmd is still running in background -> demotes async-cmd
    expect(updateAgentActivity(tracker, { type: "agent_progress", phase: "reasoning" }, 15_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 18_000)).toBe("思考中 · 3秒");

    // Next foreground tool runs cleanly without being shadowed by async-cmd
    expect(updateAgentActivity(tracker, {
      type: "tool_use",
      id: "fg-edit",
      name: "Edit",
      input: {},
    }, 19_000)).toBe(true);
    expect(formatAgentActivityTitle(tracker.activity, 22_000)).toBe("正在执行 Edit · 3秒");

    // Late async-cmd completion does not clobber Edit
    expect(updateAgentActivity(tracker, {
      type: "tool_result",
      tool_use_id: "async-cmd",
      content: "done",
    }, 23_000)).toBe(false);
    expect(formatAgentActivityTitle(tracker.activity, 25_000)).toBe("正在执行 Edit · 6秒");
  });
});
