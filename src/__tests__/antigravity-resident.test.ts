import { it, expect, vi, afterEach } from "vitest";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn,
}));
import { antiResidents, createAntigravityAdapter } from "../adapters/antigravity-adapter.ts";
const store = { get: vi.fn(), set: vi.fn() };
const adapter = (extra = {}) => createAntigravityAdapter({ enabled: true, keepAlive: true, store, ...extra });
const cwd = process.cwd();
const wire = () => {
  const sent: any[] = [],
    peers: any[] = [];
  spawn.mockImplementation(() => {
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough();
    const child = Object.assign(new PassThrough(), { stdin, stdout, stderr });
    const send = (x: object) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...x }) + "\n");
    peers.push({ child, send });
    createInterface({ input: stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      sent.push({ method, params });
      if (method === "initialize")
        send({
          id,
          result: {
            protocolVersion: 1,
            authMethods: [
              { id: "oauth-personal", name: "Google" },
              { id: "gemini-api-key", name: "Key" },
            ],
            agentCapabilities: { sessionCapabilities: { resume: {} } },
          },
        });
      else if (method === "session/new" || method === "session/resume")
        send({
          id,
          result: {
            sessionId: params.sessionId ?? "resident",
            modes: {
              currentModeId: "default",
              availableModes: [
                { id: "default", name: "Normal" },
                { id: "plan", name: "Plan" },
              ],
            },
          },
        });
      else if (method === "session/prompt") {
        if (params.prompt[0].text === "hold") {
          peers.at(-1).held = id;
          return;
        }
        send({
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
          },
        });
        send({ id, result: { stopReason: "end_turn" } });
      } else if (method === "$/cancel_request")
        send({ id: peers.at(-1).held, result: { stopReason: "cancelled" } });
      else send({ id, result: {} });
    });
    return child;
  });
  return { sent, peers };
};
async function turn(
  a: ReturnType<typeof adapter>,
  id: string,
  text = "hello",
  dir = cwd,
  signal?: AbortSignal,
) {
  let answer = "";
  for await (const m of a.prompt(id, text, dir, signal))
    for (const b of m.blocks) if (b.type === "text") answer += b.text;
  return answer;
}
afterEach(async () => {
  for (const row of antiResidents.snapshot()) await adapter().closeSession(row.sessionId);
  spawn.mockReset();
  vi.unstubAllEnvs();
});
it("reuses one healthy process across create and ten turns including adapter replacement", async () => {
  const { sent } = wire();
  const { sessionId } = await adapter().createSession(cwd);
  for (let i = 0; i < 10; i++) expect(await turn(adapter(), sessionId)).toBe("OK");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(sent.filter((x) => x.method === "session/resume")).toHaveLength(0);
  expect(sent.filter((x) => x.method === "session/prompt")).toHaveLength(10);
});

it("isolates read-only prompts, credentials, directories and adapter profiles", async () => {
  const { peers, sent } = wire();
  vi.stubEnv("GEMINI_API_KEY", "one");
  await turn(adapter(), "resident");
  await turn(adapter(), "resident", "/ask inspect");
  await turn(adapter(), "resident", "/plan inspect");
  await turn(adapter(), "resident", "plain", cwd + "/.");
  expect(peers).toHaveLength(2);
  expect(spawn.mock.calls[1][1]).toEqual(["acp", "--sandbox"]);
  expect(sent.some((x) => x.method === "session/set_mode" && x.params.modeId === "plan")).toBe(true);
  await turn(adapter(), "resident", "hello", cwd + "/src");
  vi.stubEnv("GEMINI_API_KEY", "two");
  await turn(adapter(), "resident");
  await turn(adapter({ identity: "another" }), "resident");
  expect(peers).toHaveLength(5);
  expect(JSON.stringify(antiResidents.snapshot())).not.toContain("another");
  expect(peers[0].child.stdin.destroyed).toBe(false);
});
it("serializes acquisition and cancels the active prompt, not the process", async () => {
  const { peers, sent } = wire();
  const c = new AbortController();
  const pending = turn(adapter(), "resident", "hold", cwd, c.signal);
  await expect(turn(adapter(), "resident")).rejects.toThrow("仍在执行");
  await vi.waitFor(() => expect(peers[0].held).toBeDefined());
  c.abort();
  await expect(pending).rejects.toBeDefined();
  await vi.waitFor(() => expect(antiResidents.snapshot()[0].pending).toBe(0));
  expect(sent.filter((x) => x.method === "$/cancel_request")).toHaveLength(1);
  expect(await turn(adapter(), "resident")).toBe("OK");
  expect(spawn).toHaveBeenCalledTimes(1);
  await adapter().closeSession("resident");
  expect(peers[0].child.stdin.destroyed).toBe(true);
  expect(antiResidents.snapshot()).toHaveLength(0);
});
it("keeps concurrent sessions separate and deduplicates late tool completions", async () => {
  const { peers } = wire();
  const notice = vi.fn();
  await Promise.all([
    turn(adapter({ onBackground: notice }), "a"),
    turn(adapter({ onBackground: notice }), "b"),
  ]);
  const send = (id: string) =>
    peers[0].send({
      method: "session/update",
      params: {
        sessionId: id,
        update: { sessionUpdate: "tool_call_update", toolCallId: "task-1", status: "completed" },
      },
    });
  send("b");
  send("a");
  send("a");
  await vi.waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
  expect(notice).toHaveBeenCalledWith("a", expect.stringContaining("结束"));
  await adapter().closeSession("a");
  expect(antiResidents.snapshot().map((x) => x.sessionId)).toEqual(["b"]);
});
it("does not silently replay the first prompt after a dead transport", async () => {
  const { peers, sent } = wire();
  await turn(adapter(), "resident");
  peers[0].child.emit("exit", 1);
  await expect(turn(adapter(), "resident", "unsafe")).rejects.toThrow("未重放");
  expect(sent.filter((x) => x.method === "session/prompt")).toHaveLength(1);
  expect(await turn(adapter(), "resident", "user approved")).toBe("OK");
  expect(spawn).toHaveBeenCalledTimes(2);
});
it("releases disabled resident mode after every turn", async () => {
  const { peers } = wire();
  const a = adapter({ keepAlive: false });
  await a.createSession(cwd);
  await turn(a, "resident");
  await turn(a, "resident");
  expect(peers).toHaveLength(3);
  expect(peers.every((x) => x.child.stdin.destroyed)).toBe(true);
});
it("keeps event listener and handle counts bounded under 200 turns", async () => {
  const { peers } = wire();
  await turn(adapter(), "resident");
  const count = () =>
    peers[0].child.eventNames().reduce((n: number, k: string) => n + peers[0].child.listenerCount(k), 0);
  const before = count();
  for (let i = 0; i < 200; i++) expect(await turn(adapter(), "resident")).toBe("OK");
  expect(count()).toBe(before);
  expect(peers).toHaveLength(1);
  expect(antiResidents.snapshot()[0]).toMatchObject({ busy: false, pending: 0, tools: 0 });
});

it("claims a new process once per IM identity without sharing it with another sender", async () => {
  wire();
  const sid = (await adapter().createSession(cwd)).sessionId;
  for (const antiIdentity of ["alice", "bob", "alice"]) {
    for await (const _ of adapter().prompt(sid, "test", cwd, undefined, { antiIdentity })) {
    }
  }
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(antiResidents.snapshot())).not.toContain("alice");
});

it("retains busy steering beyond the previous 10 second deadline and accepts a late result once", async () => {
  const { sent, peers } = wire();
  const reject = vi.fn(),
    notice = vi.fn();
  const blocks: any[] = [];
  let drained = false;
  const run = (async () => {
    for await (const m of adapter({ onBackground: notice }).prompt("resident", "hold", cwd, undefined, {
      drainInput: () => {
        if (drained || !peers[0]?.held) return;
        drained = true;
        return "hold";
      },
      onInjectionRejected: reject,
    }))
      blocks.push(...m.blocks);
  })();
  await vi.waitFor(() => expect(peers[0]?.held).toBeDefined());
  const first = peers[0].held;
  await vi.waitFor(() => expect(peers[0].held).not.toBe(first));
  const second = peers[0].held;
  peers[0].send({ id: first, result: { stopReason: "end_turn" } });
  await vi.waitFor(() => expect(notice).toHaveBeenCalledOnce(), { timeout: 13000, interval: 100 });
  expect(sent.some((x) => x.method === "$/cancel_request")).toBe(false);
  peers[0].send({ id: second, result: { stopReason: "end_turn" } });
  await run;
  expect(blocks.filter((b) => b.type === "input_injected")).toHaveLength(1);
  expect(reject).not.toHaveBeenCalled();
  expect(sent.filter((x) => x.method === "session/prompt")).toHaveLength(2);
  expect(spawn).toHaveBeenCalledOnce();
}, 16000);

it("does not consume the active task's privileged connection for a wrapped read-only turn", async () => {
  const { peers } = wire();
  await turn(adapter(), "resident");
  peers[0].send({
    method: "session/update",
    params: {
      sessionId: "resident",
      update: { sessionUpdate: "tool_call", title: "render", toolCallId: "job", status: "in_progress" },
    },
  });
  await vi.waitFor(() => expect(antiResidents.snapshot()[0].tools).toBe(1));
  await turn(adapter(), "resident", "[User message]\n/ask inspect only\n[/User message]");
  expect(spawn.mock.calls[1][1]).toEqual(["acp", "--sandbox"]);
  expect(peers[0].child.stdin.destroyed).toBe(false);
  await turn(adapter(), "resident");
  expect(peers).toHaveLength(2);
  expect(antiResidents.snapshot()[0].tools).toBe(1);
});
