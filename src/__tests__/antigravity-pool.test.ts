import { afterEach, expect, it, vi } from "vitest";
import {
  Resident,
  ResidentPool,
  residentKey,
  type Activity,
  type Transport,
} from "../adapters/antigravity-resident.ts";
import { normalizeAntiResidentPolicy } from "../config.ts";
const pools: ResidentPool<Transport>[] = [];
afterEach(async () => {
  for (const p of pools.splice(0)) await p.terminate();
  vi.useRealTimers();
});
function fixture(probe: () => Promise<Activity> = async () => "idle") {
  const pool = new ResidentPool<Transport>(probe);
  pools.push(pool);
  function add(id: string, age = 0, maxIdleSessions = 5) {
    const controller = new AbortController();
    const wire = {
      pid: process.pid,
      closed: controller.signal,
      exited: () => false,
      dispose: vi.fn(async () => controller.abort()),
    };
    const entry = new Resident(id, id, wire, { maxIdleSessions, idleTimeoutMinutes: 1 });
    entry.busy = false;
    entry.lastActivity = Date.now() - age;
    pool.put(entry);
    return { entry, controller, wire };
  }
  return { pool, add };
}
it("validates ranges without treating missing booleans as false", () => {
  expect(
    normalizeAntiResidentPolicy({ keepAlive: "false", idleTimeoutMinutes: 0, maxIdleSessions: -1 }),
  ).toEqual({ keepAlive: true, preserveBackgroundTasks: true, idleTimeoutMinutes: 60, maxIdleSessions: 5 });
  expect(
    normalizeAntiResidentPolicy({ keepAlive: false, preserveBackgroundTasks: false, maxIdleSessions: 0 }),
  ).toMatchObject({ keepAlive: false, preserveBackgroundTasks: false, maxIdleSessions: 0 });
});
it("normalizes paths and separates identity, mode, executable and session", () => {
  const key = residentKey("a", ".", "agy", false, "user");
  expect(residentKey("a", process.cwd(), "agy", false, "user")).toBe(key);
  for (const k of [
    residentKey("b", ".", "agy", false, "user"),
    residentKey("a", ".", "agy", true, "user"),
    residentKey("a", ".", "other", false, "user"),
    residentKey("a", ".", "agy", false, "different"),
  ])
    expect(k).not.toBe(key);
});
it("leaves active tools and subagents protected until terminal updates, then reaps idle", async () => {
  const { pool, add } = fixture();
  const { entry, wire } = add("a", 90000);
  entry.event({ sessionUpdate: "tool_call", toolCallId: "t", title: "render", status: "in_progress" });
  entry.event({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } } as any);
  await pool.sweep(Date.now() + 120000);
  expect(wire.dispose).not.toHaveBeenCalled();
  entry.event({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
  await pool.sweep(Date.now() + 120000);
  expect(wire.dispose).not.toHaveBeenCalled();
  entry.event({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "idle" } } as any);
  await pool.sweep(Date.now() + 120000);
  expect(wire.dispose).toHaveBeenCalledOnce();
});
it("does not count active, unknown or pending connections against the idle cap", async () => {
  const { pool, add } = fixture();
  add("recent", 10, 1);
  add("old", 1000, 1);
  add("active", 2000, 1).entry.busy = true;
  add("pending", 5000, 1).entry.pending = 1;
  await pool.sweep();
  expect(pool.snapshot().map((x) => x.sessionId)).toEqual(["recent", "active", "pending"]);
});
it("protects unknown probe results and active descendants; notifies only once after exit", async () => {
  let state: Activity = "unknown";
  const { pool, add } = fixture(async () => state);
  const { entry, wire } = add("a", 120000, 0);
  const notice = vi.fn();
  entry.notice = notice;
  await pool.sweep();
  state = "busy";
  await pool.sweep();
  expect(wire.dispose).not.toHaveBeenCalled();
  state = "idle";
  await pool.sweep();
  await pool.sweep();
  expect(notice).toHaveBeenCalledOnce();
  expect(wire.dispose).toHaveBeenCalledOnce();
});
it("fences a racing turn that starts during an idle scan", async () => {
  let release!: (state: Activity) => void;
  const { pool, add } = fixture(() => new Promise((resolve) => (release = resolve)));
  const { wire } = add("a", 100000);
  const scan = pool.sweep();
  await pool.acquire("a", {});
  release("idle");
  await scan;
  expect(wire.dispose).not.toHaveBeenCalled();
});
it("blocks replacement when a disconnected process is still alive", async () => {
  const { pool, add } = fixture();
  const { controller, wire } = add("a", 120000);
  controller.abort();
  await expect(pool.acquire("a", {})).rejects.toThrow("不重复启动");
  expect(wire.dispose).not.toHaveBeenCalled();
});
it("releases all owned sessions on shutdown, rejects new acquisitions", async () => {
  const { pool, add } = fixture();
  const first = add("one"),
    second = add("two");
  second.entry.busy = true;
  await pool.terminate();
  expect(first.wire.dispose).toHaveBeenCalledOnce();
  expect(second.wire.dispose).toHaveBeenCalledOnce();
  await expect(pool.acquire("new", {})).rejects.toThrow("正在关闭");
});

it("suppresses duplicate background text after the completion event and retains the originating recipient", async () => {
  vi.useFakeTimers();
  const { add } = fixture();
  const { entry } = add("a");
  const original = vi.fn(),
    later = vi.fn();
  entry.notice = original;
  entry.current = vi.fn();
  entry.event({ sessionUpdate: "tool_call", toolCallId: "t", title: "render", status: "in_progress" });
  entry.finishTurn();
  entry.notice = later;
  entry.event({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
  entry.event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private tool output" } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(original).toHaveBeenCalledOnce();
  expect(later).not.toHaveBeenCalled();
  expect(JSON.stringify(original.mock.calls)).not.toContain("private tool output");
});

it("does not report streamed remnants of a cancelled foreground call as fresh notifications", async () => {
  vi.useFakeTimers();
  const { add } = fixture();
  const { entry } = add("s");
  entry.notice = vi.fn();
  entry.pending = 1;
  entry.event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(entry.notice).not.toHaveBeenCalled();
});
it("retains failed cleanup ownership until an explicit retry succeeds", async () => {
  const { pool, add } = fixture();
  const { wire } = add("a");
  wire.dispose.mockRejectedValueOnce(new Error("busy"));
  await expect(pool.terminate("a")).rejects.toThrow("保留所有权");
  expect(pool.snapshot()).toHaveLength(1);
  await pool.terminate("a");
  expect(pool.snapshot()).toHaveLength(0);
});
