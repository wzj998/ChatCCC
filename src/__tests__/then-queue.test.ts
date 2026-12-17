import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThenQueue, parseThen, type ThenOrigin } from "../then-queue.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const origin = { sessionId: "s", chatId: "chat", openId: "sender", platform: "feishu", tool: "antigravity" };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "chatccc-then-"));
  dirs.push(dir);
  const gate = { busy: true, bound: true };
  const run = vi.fn(async (_origin: ThenOrigin, _text: string): Promise<string> => "done");
  const notify = vi.fn(async () => true);
  const driver = { run, notify, bound: () => gate.bound, blocked: () => gate.busy };
  const queue = new ThenQueue(dir, driver);
  const command = (text: string, who = origin) => queue.command(who, parseThen("/then " + text)!);
  return { dir, driver, queue, gate, run, notify, command, wake: () => queue.wake("s", "antigravity") };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
describe("then queue parser", () => {
  it("uses only an exact command prefix and preserves multiline task case", () => {
    expect(parseThen("/thenx hi")).toBeNull();
    expect(parseThen("say /then")).toBeNull();
    expect(parseThen("/THEN  ABC\ncheck")).toEqual({ action: "add", text: "ABC\ncheck" });
    expect(parseThen("/then")).toEqual({ action: "list" });
    expect(parseThen("/then pause now")).toEqual({ action: "add", text: "pause now" });
    expect(parseThen("/then remove 3")).toEqual({ action: "remove", index: 3 });
    for (const text of ["remove", "remove 0", "remove x", "remove -1"])
      expect(parseThen("/then " + text)?.action).toBe("invalid");
  });
});
describe("then lifecycle", () => {
  it("claims FIFO synchronously and prevents duplicate or concurrent starts", async () => {
    const { command, gate, wake, run } = setup();
    let release!: (value: string) => void;
    run.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    command("one");
    command("two");
    gate.busy = false;
    wake();
    wake();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
    command("three");
    wake();
    expect(command("")).toContain("执行中：one");
    expect(command("")).toContain("2. three");
    release("done");
    await flush();
    expect(run.mock.calls.map((x) => x[1])).toEqual(["one", "two", "three"]);
    expect(command("")).toContain("暂无");
  });
  it("rejects item 51 without deleting earlier items; remove indexes waiting items only", async () => {
    const { command, gate, wake, run } = setup();
    for (let i = 1; i <= 50; i++) command("task" + i);
    expect(command("overflow")).toContain("已满");
    expect(command("remove 51")).toContain("没有");
    command("remove 2");
    expect(command("")).toContain("2. task3");
    command("clear");
    gate.busy = false;
    wake();
    await flush();
    expect(run).not.toHaveBeenCalled();
  });
  it("pause and clear do not interrupt a running turn", async () => {
    const { command, gate, run } = setup();
    let release!: (s: string) => void;
    run.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    gate.busy = false;
    command("one");
    command("two");
    command("pause");
    command("clear");
    expect(command("")).toContain("执行中：one");
    release("done");
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("preserves additions across manual pause and resumes in order", async () => {
    const { command, gate, wake, run } = setup();
    command("one");
    command("pause");
    command("two");
    gate.busy = false;
    wake();
    await flush();
    expect(run).not.toHaveBeenCalled();
    command("resume");
    await flush();
    expect(run.mock.calls.map((x) => x[1])).toEqual(["one", "two"]);
  });
  it.each(["error", "stopped", "auto_ended", "busy", "throw"])(
    "retains the failed head and pauses on %s",
    async (result) => {
      const { command, gate, wake, run, notify } = setup();
      if (result === "throw") run.mockRejectedValueOnce(Error("failed"));
      else run.mockResolvedValueOnce(result);
      command("one");
      command("two");
      gate.busy = false;
      wake();
      await flush();
      expect(run).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledOnce();
      expect(command("")).toContain("1. one");
      expect(command("")).toContain("2. two");
      command("remove 1");
      command("resume");
      await flush();
      expect(run.mock.calls.map((x) => x[1])).toEqual(["one", "two"]);
    },
  );
  it("waits for confirmed Goal completion, not a normal turn", async () => {
    const { queue, command, gate, wake, run } = setup();
    command("after");
    queue.goal("s", origin.tool, false);
    gate.busy = false;
    command("resume");
    wake();
    await flush();
    expect(run).not.toHaveBeenCalled();
    queue.goal("s", origin.tool, true);
    await flush();
    expect(run).toHaveBeenCalledOnce();
  });
  it("does not resume a manually paused queue on goal completion", async () => {
    const { queue, command, gate, run } = setup();
    command("after");
    command("pause");
    gate.busy = false;
    queue.goal("s", origin.tool, true);
    await flush();
    expect(run).not.toHaveBeenCalled();
  });
  it("prevents wrong binding execution and cross-sender disclosure", async () => {
    const { command, gate, wake, run } = setup();
    command("private");
    for (const change of [{ chatId: "b" }, { openId: "other" }, { platform: "wechat" }]) {
      expect(command("", { ...origin, ...change })).not.toContain("private");
      command("clear", { ...origin, ...change });
    }
    expect(command("")).toContain("private");
    gate.bound = false;
    gate.busy = false;
    wake();
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(command("")).toContain("绑定");
  });
  it("requires manual resume even if a later ordinary turn completes after restart", async () => {
    const { command, dir, driver, gate, run } = setup();
    command("one");
    const recovered = new ThenQueue(dir, driver);
    gate.busy = false;
    recovered.wake("s", origin.tool);
    expect(recovered.command(origin, { action: "list" })).toContain("重启");
    recovered.command(origin, { action: "add", text: "two" });
    await flush();
    expect(run).not.toHaveBeenCalled();
    recovered.command(origin, { action: "resume" });
    await flush();
    expect(run.mock.calls.map((x) => x[1])).toEqual(["one", "two"]);
  });
  it("retains an interrupted claim and warns rather than replaying it on restart", async () => {
    const { command, dir, driver, gate, run } = setup();
    gate.busy = false;
    run.mockImplementationOnce(() => new Promise(() => {}));
    command("possibly applied");
    const recovered = new ThenQueue(dir, driver);
    expect(recovered.command(origin, { action: "list" })).toContain("可能已执行");
    recovered.wake("s", origin.tool);
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("fails closed on malformed disk state and never rewrites it", () => {
    const { command, dir, driver } = setup();
    command("test");
    const file = join(dir, readdirSync(dir)[0]);
    writeFileSync(file, "broken");
    expect(() => new ThenQueue(dir, driver).command(origin, { action: "add", text: "x" })).toThrow();
    expect(readFileSync(file, "utf8")).toBe("broken");
  });
});

it("holds tasks queued during a Goal gap and requires explicit resume after clearing the goal", async () => {
  const { command, gate, queue, run } = setup();
  gate.busy = false;
  queue.beginGoal(origin.sessionId, origin.tool);
  expect(command("ship")).toContain("等待 Goal");
  await flush();
  expect(run).not.toHaveBeenCalled();
  queue.clearGoal(origin.sessionId, origin.tool);
  await flush();
  expect(run).not.toHaveBeenCalled();
  command("resume");
  await flush();
  expect(run).toHaveBeenCalledOnce();
});

it("does not report a phantom running item if durable claiming fails", async () => {
  const { dir, command, gate, wake, run } = setup();
  command("must survive");
  gate.busy = false;
  const file = join(dir, readdirSync(dir)[0]);
  const original = readFileSync(file);
  rmSync(file);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "not a directory");
  try {
    wake();
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(command("")).toContain("1. must survive");
    expect(command("")).not.toContain("执行中：");
  } finally {
    rmSync(dir);
    mkdirSync(dir);
    writeFileSync(file, original);
  }
  command("resume");
  await flush();
  expect(run).toHaveBeenCalledOnce();
});
it("queues cannot bleed between two sessions of the same sender", async () => {
  const { command, gate, wake, run } = setup();
  command("a");
  command("b", { ...origin, sessionId: "other" });
  gate.busy = false;
  wake();
  await flush();
  expect(run.mock.calls.map((c) => c[1])).toEqual(["a"]);
  expect(command("", { ...origin, sessionId: "other" })).toContain("1. b");
});

it("reconciles a goal completed after a cold start without replaying tasks until explicit resume", async () => {
  const { dir, driver, command, gate, queue, run } = setup();
  queue.beginGoal("s", origin.tool);
  command("deliver");
  gate.busy = false;
  const fresh = new ThenQueue(dir, driver);
  fresh.goal("s", origin.tool, true);
  await flush();
  expect(run).not.toHaveBeenCalled();
  expect(fresh.command(origin, { action: "list" })).toContain("重启");
  fresh.command(origin, { action: "resume" });
  await flush();
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.any(Object), "deliver");
});
