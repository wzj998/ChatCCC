import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, generateTextMock, streamTextMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  generateTextMock: vi.fn(),
  streamTextMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("ai", async () => {
  const actual = await vi.importActual<typeof import("ai")>("ai");
  return {
    ...actual,
    generateText: generateTextMock,
    streamText: streamTextMock,
  };
});

import { parseCompactCommand, type UnifiedBlock } from "../adapters/adapter-interface.ts";
import { createAntigravityAdapter } from "../adapters/antigravity-adapter.ts";
import {
  __setClaudeSdkModuleForTest,
  createClaudeAdapter,
  type ClaudeSdkModule,
} from "../adapters/claude-adapter.ts";
import { createCodexAdapter, normalizeCodexNotification } from "../adapters/codex-adapter.ts";
import { CodexAppServerManager, JsonRpcClient } from "../adapters/codex-app-server.ts";
import { createCccAdapter } from "../adapters/ccc-adapter.ts";
import { accumulateBlockContent } from "../session.ts";

function textStream(text: string): AsyncIterable<string> {
  return (async function* () {
    yield text;
  })();
}

beforeEach(() => {
  spawnMock.mockReset();
  generateTextMock.mockReset();
  streamTextMock.mockReset();
});

afterEach(() => {
  __setClaudeSdkModuleForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("parseCompactCommand", () => {
  it("parses bare /compact and /compact with instructions while rejecting lookalikes", () => {
    expect(parseCompactCommand("/compact")).toEqual({ instructions: "" });
    expect(parseCompactCommand("  /COMPACT  ")).toEqual({ instructions: "" });
    expect(parseCompactCommand("/compact 保留 OAuth 细节\n并继续")).toEqual({
      instructions: "保留 OAuth 细节\n并继续",
    });
    expect(parseCompactCommand("/compaction")).toBeNull();
    expect(parseCompactCommand("/compactfoo bar")).toBeNull();
    expect(parseCompactCommand("please /compact")).toBeNull();
  });
});

describe("accumulateBlockContent compact_boundary formatting", () => {
  it("formats compact_boundary gracefully with or without token counts", () => {
    const makeState = () => ({
      accumulatedContent: "",
      finalText: "",
      finalCompleteText: "",
      transcript: [],
      chunkCount: 0,
    });

    const both = makeState();
    accumulateBlockContent(
      { type: "compact_boundary", trigger: "manual", pre_tokens: 12000, post_tokens: 3000 },
      both,
      new Map(),
    );
    expect(both.accumulatedContent).toContain("手动");
    expect(both.accumulatedContent).toContain("12000");
    expect(both.accumulatedContent).toContain("3000");

    const preOnly = makeState();
    accumulateBlockContent(
      { type: "compact_boundary", trigger: "manual", pre_tokens: 9000 },
      preOnly,
      new Map(),
    );
    expect(preOnly.accumulatedContent).toContain("9000");
    expect(preOnly.accumulatedContent).not.toContain("undefined");

    const noTokens = makeState();
    accumulateBlockContent(
      { type: "compact_boundary", trigger: "manual", pre_tokens: 0 },
      noTokens,
      new Map(),
    );
    expect(noTokens.accumulatedContent).toContain("上下文压缩(手动)完成");
    expect(noTokens.accumulatedContent).not.toContain("undefined");
  });
});

describe("Antigravity adapter manual compact", () => {
  function setupAgyFixture({
    advertised = true,
    reply = "",
    stopReason = "end_turn",
  }: {
    advertised?: boolean;
    reply?: string;
    stopReason?: string;
  } = {}) {
    const requests: Array<{ method: string; params: any }> = [];
    vi.stubEnv("GEMINI_API_KEY", "");
    spawnMock.mockImplementation(() => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const send = (x: object) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...x }) + "\n");
      createInterface({ input: stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (!method) return;
        requests.push({ method, params });
        if (method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: 1,
              authMethods: [{ id: "oauth-personal", name: "Google" }],
              agentCapabilities: { sessionCapabilities: { resume: {} } },
            },
          });
        } else if (method === "session/resume") {
          send({ id, result: {} });
          send({
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: advertised ? [{ name: "compact", description: "Compact" }] : [],
              },
            },
          });
        } else if (method === "session/prompt") {
          if (reply) {
            send({
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
              },
            });
          }
          send({ id, result: { stopReason } });
        } else {
          send({ id, result: {} });
        }
      });
      return Object.assign(new PassThrough(), { stdin, stdout, stderr });
    });
    const adapter = createAntigravityAdapter({ enabled: true, store: { get: vi.fn(), set: vi.fn() } });
    return { adapter, requests };
  }

  it("sends leading /compact directly without IM wrapper and synthesizes confirmation when bare compact ends silently", async () => {
    const { adapter, requests } = setupAgyFixture({ advertised: true, reply: "" });
    const events = [];
    for await (const msg of adapter.prompt("agy-compact-1", "/compact", process.cwd(), undefined, {
      manualCompact: { instructions: "" },
    })) {
      events.push(msg);
    }

    const promptReq = requests.find((r) => r.method === "session/prompt");
    expect(promptReq?.params.prompt[0].text).toBe("/compact");
    const blocks = events.flatMap((e) => e.blocks);
    expect(blocks).toContainEqual({ type: "agent_status", status: "compacting" });
    expect(blocks).toContainEqual({ type: "compact_boundary", trigger: "manual", pre_tokens: 0 });
    expect(blocks.some((b) => b.type === "text" && b.text.includes("已完成手动上下文压缩"))).toBe(true);
    expect(events.at(-1)?.isFinalResponse).toBe(true);
  });

  it("preserves follow-up instructions on /compact <instructions> and forwards assistant reply", async () => {
    const { adapter, requests } = setupAgyFixture({ advertised: true, reply: "已压缩并继续排查。" });
    const events = [];
    for await (const msg of adapter.prompt("agy-compact-2", "/compact 保留认证结论", process.cwd(), undefined, {
      manualCompact: { instructions: "保留认证结论" },
    })) {
      events.push(msg);
    }

    const promptReq = requests.find((r) => r.method === "session/prompt");
    expect(promptReq?.params.prompt[0].text).toBe("/compact 保留认证结论");
    const text = events.flatMap((e) => e.blocks).filter((b) => b.type === "text").map((b) => b.text).join("");
    expect(text).toContain("已压缩并继续排查。");
  });

  it("fails closed when ACP does not advertise compact", async () => {
    const { adapter, requests } = setupAgyFixture({ advertised: false });
    await expect(async () => {
      for await (const _ of adapter.prompt("agy-compact-3", "/compact", process.cwd(), undefined, {
        manualCompact: { instructions: "" },
      })) {}
    }).rejects.toThrow("未提供原生 compact 命令");
    expect(requests.some((r) => r.method === "session/prompt")).toBe(false);
  });
});

describe("Codex adapter manual compact", () => {
  it("normalizes contextCompaction items into compacting status and compact_boundary", () => {
    expect(normalizeCodexNotification("item/started", {
      item: { type: "contextCompaction", id: "cmp-1" },
    })).toEqual({
      type: "system",
      blocks: [{ type: "agent_status", status: "compacting" }],
    });

    expect(normalizeCodexNotification("item/completed", {
      item: { type: "contextCompaction", id: "cmp-1" },
    })).toEqual({
      type: "system",
      blocks: [{ type: "compact_boundary", trigger: "auto", pre_tokens: 0 }],
    });
  });

  it("calls thread/compact/start on existing thread without calling turn/start or thread/start", async () => {
    const threadId = "thread-existing";
    const client = {
      request: vi.fn(async (method: string) => {
        if (method === "thread/resume") return { thread: { id: threadId }, cwd: process.cwd() };
        if (method === "thread/compact/start") {
          client.onNotification?.("turn/started", { threadId, turn: { id: "turn-cmp" } });
          client.onNotification?.("item/started", { threadId, item: { type: "contextCompaction", id: "item-cmp" } });
          client.onNotification?.("item/completed", { threadId, item: { type: "contextCompaction", id: "item-cmp" } });
          client.onNotification?.("turn/completed", { threadId, turn: { id: "turn-cmp", status: "completed" } });
          return {};
        }
        return {};
      }),
      notify: vi.fn(),
      close: vi.fn(),
      onNotification: null as ((method: string, params: Record<string, unknown>) => void) | null,
      onClose: null as (() => void) | null,
      onServerRequest: null as ((method: string, params: Record<string, unknown>, id: number) => void) | null,
    };
    vi.spyOn(CodexAppServerManager, "get").mockReturnValue({
      ensureStarted: async () => 12345,
    } as unknown as CodexAppServerManager);
    vi.spyOn(JsonRpcClient, "connect").mockResolvedValue(client as unknown as JsonRpcClient);

    const adapter = createCodexAdapter({
      metaStore: {
        get: async () => ({ cwd: process.cwd(), threadId }),
        set: async () => {},
        setThreadId: async () => {},
      },
    });

    const events = [];
    for await (const event of adapter.prompt("sid-codex", "/compact", process.cwd(), undefined, {
      manualCompact: { instructions: "" },
    })) {
      events.push(event);
    }

    expect(client.request).toHaveBeenCalledWith("thread/compact/start", { threadId }, expect.any(Number));
    expect(client.request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
    expect(client.request.mock.calls.some(([m]) => m === "thread/start")).toBe(false);
    const blocks = events.flatMap((e) => e.blocks);
    expect(blocks).toContainEqual({ type: "agent_status", status: "compacting" });
    expect(blocks).toContainEqual({ type: "compact_boundary", trigger: "manual", pre_tokens: 0 });
    expect(blocks.some((b) => b.type === "text" && b.text.includes("已完成手动上下文压缩"))).toBe(true);
    expect(events.at(-1)?.isFinalResponse).toBe(true);
  });

  it("refuses to create a new thread when compacting a session without history", async () => {
    const ensureStarted = vi.fn();
    vi.spyOn(CodexAppServerManager, "get").mockReturnValue({
      ensureStarted,
    } as unknown as CodexAppServerManager);

    const adapter = createCodexAdapter({
      metaStore: {
        get: async () => ({ cwd: process.cwd() }),
        set: async () => {},
        setThreadId: async () => {},
      },
    });

    await expect(async () => {
      for await (const _ of adapter.prompt("sid-empty", "/compact", process.cwd(), undefined, {
        manualCompact: { instructions: "" },
      })) {}
    }).rejects.toThrow("还没有对话历史");
    expect(ensureStarted).not.toHaveBeenCalled();
  });

  it("rejects custom instructions for Codex native compact instead of silently dropping them", async () => {
    const adapter = createCodexAdapter({
      metaStore: {
        get: async () => ({ cwd: process.cwd(), threadId: "thread-existing" }),
        set: async () => {},
        setThreadId: async () => {},
      },
    });

    await expect(async () => {
      for await (const _ of adapter.prompt("sid-codex", "/compact focus on tests", process.cwd(), undefined, {
        manualCompact: { instructions: "focus on tests" },
      })) {}
    }).rejects.toThrow("不支持附带自定义压缩说明");
  });
});

describe("Claude adapter manual compact", () => {
  it("sends bare /compact without injection wrapper and succeeds without assistant prose", async () => {
    const sent: string[] = [];
    const fakeSdk: ClaudeSdkModule = {
      unstable_v2_createSession: () => {
        throw new Error("should not create");
      },
      unstable_v2_resumeSession: () => ({
        async send(text: string) {
          sent.push(text);
        },
        async *stream() {
          yield { type: "system", subtype: "status", status: "compacting" };
          yield {
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "manual", pre_tokens: 42000, post_tokens: 9500 },
          };
          yield { type: "result", subtype: "success" };
        },
        close() {},
      }),
      getSessionInfo: async () => null,
    };
    __setClaudeSdkModuleForTest(fakeSdk);

    const adapter = createClaudeAdapter({
      model: "",
      effort: "",
      isEmpty: (v) => !v.trim(),
    });

    const events = [];
    for await (const msg of adapter.prompt("claude-sid", "/compact 保留 API 变更", process.cwd(), undefined, {
      manualCompact: { instructions: "保留 API 变更" },
    })) {
      events.push(msg);
    }

    expect(sent).toEqual(["/compact 保留 API 变更"]);
    const blocks: UnifiedBlock[] = events.flatMap((e) => e.blocks);
    expect(blocks).toContainEqual({ type: "agent_status", status: "compacting" });
    expect(blocks).toContainEqual({
      type: "compact_boundary",
      trigger: "manual",
      pre_tokens: 42000,
      post_tokens: 9500,
    });
    expect(blocks.some((b) => b.type === "text" && b.text.includes("42000") && b.text.includes("9500"))).toBe(true);
    expect(events.at(-1)?.isFinalResponse).toBe(true);
  });
});

describe("DeepCCC adapter manual compact", () => {
  it("compacts session history via ChatSession.compact and emits compact_boundary", async () => {
    const contextDir = await mkdtemp(join(tmpdir(), "chatccc-ccc-manual-compact-"));
    const adapter = createCccAdapter({
      apiKey: "sk-test",
      provider: "openai-chat-completions",
      contextDir,
      compactAtTokens: 1_000_000,
    });
    const { sessionId } = await adapter.createSession("F:\\repo");

    streamTextMock.mockReturnValueOnce({ textStream: textStream("已记录历史内容。") });
    for await (const _ of adapter.prompt(sessionId, "记录一下项目背景", "F:\\repo")) {}

    generateTextMock.mockResolvedValueOnce({
      text: [
        "## 当前事实与状态",
        "- 已记录项目背景。",
        "",
        "## 仍待处理",
        "- 无",
        "",
        "## 已取代的历史",
        "无",
        "",
        "## 已核实的项目事实",
        "- 无",
        "",
        "## 证据、推断与局限",
        "- 无",
        "",
        "## 重要操作记录",
        "- 无",
      ].join("\n"),
    });

    const events = [];
    for await (const msg of adapter.prompt(sessionId, "/compact 保留项目背景", "F:\\repo", undefined, {
      manualCompact: { instructions: "保留项目背景" },
    })) {
      events.push(msg);
    }

    const blocks = events.flatMap((e) => e.blocks);
    expect(blocks).toContainEqual({ type: "agent_status", status: "compacting" });
    expect(blocks.some((b) => b.type === "compact_boundary" && b.trigger === "manual" && b.pre_tokens > 0)).toBe(true);
    expect(blocks.some((b) => b.type === "text" && b.text.includes("已完成手动上下文压缩"))).toBe(true);
    expect(events.at(-1)?.isFinalResponse).toBe(true);
  });
});
