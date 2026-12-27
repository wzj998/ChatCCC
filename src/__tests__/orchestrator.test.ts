import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { PlatformAdapter } from "../platform-adapter.ts";
import type { SessionInfo, ToolAdapter } from "../adapters/adapter-interface.ts";

const mockStreamStates = new Map<string, { turnCount?:number; finalReplySentTurn?:number; status: "running" | "done" | "stopped"; finalReply: string }>();
const mockGetCodexUsageSummary = vi.hoisted(() => vi.fn());
const mockGetCursorUsageSummary = vi.hoisted(() => vi.fn());
const mockNativeGoals = vi.hoisted(() => ({ read: vi.fn(), requestCancel: vi.fn(), clearEnded: vi.fn() }));
vi.mock("../antigravity-goal.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../antigravity-goal.ts")>(), antigravityGoals: mockNativeGoals,
}));
const mockGetAntigravityUsageSummary = vi.hoisted(() => vi.fn());
vi.mock("../antigravity-usage.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../antigravity-usage.ts")>(),
  getAntigravityUsageSummary: mockGetAntigravityUsageSummary,
}));
const mockGetChatGptSubscriptionStatus = vi.hoisted(() => vi.fn());
const mockReloadRuntimeConfig = vi.hoisted(() => vi.fn());

vi.mock("../im-skills.ts", () => ({
  buildImSkillsPrompt: async () => "",
  buildImSkillsPromptCached: async () => "",
  exportSkillSubDocs: async () => {},
  clearImSkillsPromptCache: () => {},
  sessionImSkillsCacheDir: (root: string, sessionId: string) => join(root, `test-${sessionId}`),
}));

vi.mock("../stream-state.ts", () => ({
  readStreamState: async (sessionId: string) => {
    const state = mockStreamStates.get(sessionId);
    if (!state) return null;
    return {
      sessionId,
      status: state.status,
      accumulatedContent: "",
      finalReply: state.finalReply,
      chunkCount: 0,
      turnCount: state.turnCount ?? 1,
      finalReplySentTurn: state.finalReplySentTurn,
      contextTokens: 0,
      updatedAt: Date.now(),
      cwd: "F:\\repo",
      tool: "claude",
    };
  },
  writeStreamState: async (state: { sessionId: string; turnCount?:number; status: "running" | "done" | "stopped"; finalReply: string }) => {
    mockStreamStates.set(state.sessionId, {
      turnCount:state.turnCount,
      status: state.status,
      finalReply: state.finalReply,
    });
  },
  createEmptyStreamState: (sessionId: string, cwd: string, tool: string, turnCount: number) => ({
    sessionId,
    status: "running" as const,
    accumulatedContent: "",
    finalReply: "",
    chunkCount: 0,
    turnCount,
    contextTokens: 0,
    updatedAt: Date.now(),
    cwd,
    tool,
  }),
  isFinalReplySentForTurn:(s:{turnCount:number;finalReplySentTurn?:number})=>s.finalReplySentTurn===s.turnCount,
  markFinalReplySent:async(id:string,turn:number)=>{
    const s=mockStreamStates.get(id);
    if(s?.turnCount===turn)s.finalReplySentTurn=turn;
  },
  fixStaleStreamStates: async () => {},
}));

vi.mock("../feishu-platform.ts", () => ({
  getCodexUsageSummary: mockGetCodexUsageSummary,
  getTenantAccessToken: vi.fn(async () => "tenant-token"),
  sendPostMessage: vi.fn(async () => true),
}));

vi.mock("../cursor-usage.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cursor-usage.ts")>();
  return {
    ...actual,
    getCursorUsageSummary: mockGetCursorUsageSummary,
  };
});

vi.mock("../chatgpt-subscription.ts", () => ({
  getChatGptSubscriptionStatus: mockGetChatGptSubscriptionStatus,
}));

vi.mock("../runtime-reload.ts", () => ({
  reloadRuntimeConfig: mockReloadRuntimeConfig,
}));

import { handleCommand } from "../orchestrator.ts";
import {
  _clearAdapterCacheForTest,
  _resetSessionRegistryFileForTest,
  _resetSessionToolsFileForTest,
  _setAdapterForToolForTest,
  _setSessionRegistryFileForTest,
  _setSessionToolsFileForTest,
  loadSessionRegistryForBinding,
  recordSessionRegistry,
  resetState,
  sessionInfoMap,
  getEffectiveEffortForTool,
  getEffectiveFastModeForTool,
  thenQueue,
  managedGoals,
} from "../session.ts";
import {
  activePrompts,
  dequeueMessage,
  shiftInjection,
  pushInjection,
  getChatsForSession,
  resetBindingState,
} from "../session-chat-binding.ts";
import { ABD_APPEND_PROMPT } from "../shared-prefix.ts";
import { config } from "../config.ts";

function mockPlatform(kind: "wechat" | "feishu" = "wechat"): PlatformAdapter {
  return {
    kind,
    sendText: vi.fn(async () => true),
    sendCard: vi.fn(async () => true),
    sendRawCard: vi.fn(async () => true),
    createGroup: vi.fn(async () => "feishu-group"),
    updateChatInfo: vi.fn(async () => {}),
    getChatInfo: vi.fn(async () => ({ name: kind === "wechat" ? "微信会话" : "飞书会话", description: "" })),
    disbandChat: vi.fn(async () => {}),
    setChatAvatar: vi.fn(async () => {}),
    extractSessionInfo: vi.fn(() => null),
    cardCreate: vi.fn(async () => "card-id"),
    cardSend: vi.fn(async () => "message-id"),
    cardUpdate: vi.fn(async () => {}),
  };
}

function mockAdapter(sessionId = "sid-wechat", promptText = "done"): ToolAdapter {
  return {
    displayName: "Claude",
    sessionDescPrefix: "Claude Session:",
    createSession: vi.fn(async () => ({ sessionId })),
    prompt: async function* () {
      yield {
        type: "assistant",
        blocks: [{ type: "text", text: promptText }],
      };
    },
    getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
      sessionId,
      cwd: "F:\\repo",
    }),
    closeSession: async () => {},
  };
}

describe("handleCommand WeChat processing ack", () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.useFakeTimers();
    tempDir = await mkdtemp(join(tmpdir(), "chatccc-orchestrator-"));
    _setSessionRegistryFileForTest(join(tempDir, "session-registry.json"));
    _setSessionToolsFileForTest(join(tempDir, "sessions.json"));
    resetState();
    resetBindingState();
    config.claude.defaultAgent = true;
    config.cursor.defaultAgent = false;
    config.codex.defaultAgent = false;
    config.codex.fastMode = false;
    config.ccc.enabled = true;
    config.ccc.defaultAgent = false;
    config.ccc.DEEPSEEK_API_KEY = "sk-test-ccc";
    config.ccc.DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
    config.ccc.model = "deepseek-v4-pro";
    config.ccc.alternativeModel = "deepseek-v4-flash";
    config.dsh.enabled = true;
    config.dsh.defaultAgent = false;
    config.dsh.apiKey = "sk-test-dsh";
    config.dsh.baseUrl = "https://api.deepseek.com/v1";
    config.dsh.model = "deepseek-v4-flash";
    mockStreamStates.clear();
    mockNativeGoals.read.mockReset().mockReturnValue(null);
    mockNativeGoals.requestCancel.mockReset();
    mockNativeGoals.clearEnded.mockReset();
    mockGetCodexUsageSummary.mockReset();
    mockGetCursorUsageSummary.mockReset();
    mockGetChatGptSubscriptionStatus.mockReset();
    mockReloadRuntimeConfig.mockReset();
    mockGetCodexUsageSummary.mockResolvedValue({
      fiveHour: { usedPercent: 0, remainingPercent: 100, resetAtEpochSeconds: null, resetAfterSeconds: null },
      weekly: { usedPercent: 0, remainingPercent: 100, resetAtEpochSeconds: null, resetAfterSeconds: null },
      rateLimitResetCreditsAvailable: null,
      rateLimitResetCredits: null,
    });
    mockGetCursorUsageSummary.mockResolvedValue({
      billingCycleStart: "1779357999000",
      billingCycleEnd: "1782036399000",
      planUsage: {
        totalSpend: 8159,
        includedSpend: 2000,
        bonusSpend: 6159,
        limit: 2000,
        remainingBonus: false,
        autoPercentUsed: 0,
        apiPercentUsed: 100,
        totalPercentUsed: 100,
      },
      spendLimitUsage: {
        pooledLimit: 48950000,
        pooledUsed: 31808224,
        pooledRemaining: 17141776,
        individualUsed: 101252,
        limitType: "team",
      },
      displayThreshold: 200,
      enabled: true,
      displayMessage: "You've hit your usage limit",
      autoBucketModels: ["default"],
    });
    mockGetChatGptSubscriptionStatus.mockResolvedValue({
      ok: false,
      code: "chrome_cdp_disabled",
      reason: "Chrome CDP guard is disabled in ChatCCC config.",
      chromeCdp: { enabled: false, port: 15166, status: "skipped" },
    });
    mockReloadRuntimeConfig.mockResolvedValue({
      configPath: "C:\\Users\\me\\.chatccc\\config.json",
      defaultAgent: "codex",
      reloadedAt: "2026-07-02T05:00:00.000Z",
    });
    _setAdapterForToolForTest("claude", mockAdapter());
  });

  afterEach(async () => {
    resetState();
    resetBindingState();
    _clearAdapterCacheForTest();
    _resetSessionRegistryFileForTest();
    _resetSessionToolsFileForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("does not send the WeChat processing ack when the session is already running", async () => {
    const platform = mockPlatform();
    await recordSessionRegistry({
      chatId: "wx-chat",
      sessionId: "sid-wechat",
      tool: "claude",
      chatName: "busy-session",
      running: true,
    });
    activePrompts.set("sid-wechat", {
      controller: new AbortController(),
      stopped: false,
      startTime: Date.now(),
    });

    await handleCommand(platform, "继续说明", "wx-chat", "wx-user", Date.now(), "p2p");

    // 不再发"生成中"卡片，改为入队文本通知
    expect(platform.sendText).not.toHaveBeenCalledWith("wx-chat", "生成中...");
    expect(platform.sendText).toHaveBeenCalledWith(
      "wx-chat",
      "当前会话正在生成中，你的消息已进入缓存队列，生成完成后会立即处理。发送 /cancel 可取消缓存。",
    );
    // sendCard 不再被调用（WeChat 用 sendText）
    expect(platform.sendCard).not.toHaveBeenCalled();
  });

  it("sends the WeChat processing ack after the busy check for normal prompts", async () => {
    const platform = mockPlatform();
    await recordSessionRegistry({
      chatId: "wx-chat",
      sessionId: "sid-wechat",
      tool: "claude",
      chatName: "ready-session",
      running: false,
    });

    await handleCommand(platform, "继续说明", "wx-chat", "wx-user", Date.now(), "p2p");

    expect(platform.sendText).toHaveBeenCalledWith("wx-chat", "生成中...");
  });

  it("falls back to the group session registry when getChatInfo temporarily fails", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockRejectedValue(
      new Error(`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`),
    );
    const prompt = vi.fn(async function* (_sessionId: string, userText: string) {
      yield {
        type: "assistant" as const,
        blocks: [{ type: "text" as const, text: `收到: ${userText}` }],
      };
    });
    _setAdapterForToolForTest("claude", {
      ...mockAdapter("sid-feishu-group"),
      prompt,
    });
    await recordSessionRegistry({
      chatId: "feishu-group",
      sessionId: "sid-feishu-group",
      tool: "claude",
      chatType: "group",
      chatName: "已有会话",
      turnCount: 3,
      running: false,
    });

    await handleCommand(
      platform,
      "继续刚才的问题",
      "feishu-group",
      "ou-user",
      Date.now(),
      "group",
    );

    expect(prompt).toHaveBeenCalledWith(
      "sid-feishu-group",
      expect.stringContaining("继续刚才的问题"),
      "F:\\repo",
      expect.any(AbortSignal),
      expect.any(Object),
    );
    expect(getChatsForSession("sid-feishu-group")).toContain("feishu-group");
    expect(platform.sendRawCard).not.toHaveBeenCalled();
  });

  it("reports a temporary routing error instead of sending the help card when getChatInfo fails without a registry record", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockRejectedValue(
      new Error(`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`),
    );
    const adapter = mockAdapter("should-not-be-created");
    const prompt = vi.fn(adapter.prompt);
    _setAdapterForToolForTest("claude", {
      ...adapter,
      prompt,
    });

    await handleCommand(
      platform,
      "这是一条普通消息",
      "unknown-feishu-group",
      "ou-user",
      Date.now(),
      "group",
    );

    expect(adapter.createSession).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(platform.sendRawCard).not.toHaveBeenCalled();
    expect(platform.sendCard).toHaveBeenCalledWith(
      "unknown-feishu-group",
      "会话识别失败",
      expect.stringContaining("本条消息未发送给 Agent"),
      "yellow",
    );
  });

  it("treats /abd as a shared prompt prefix in an existing session", async () => {
    const platform = mockPlatform();
    const prompt = vi.fn(async function* (_sessionId: string, userText: string) {
      yield {
        type: "assistant" as const,
        blocks: [{ type: "text" as const, text: "done" }],
      };
    });
    _setAdapterForToolForTest("claude", {
      displayName: "Claude",
      sessionDescPrefix: "Claude Session:",
      createSession: vi.fn(async () => ({ sessionId: "sid-wechat" })),
      prompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: "F:\\repo",
      }),
      closeSession: async () => {},
    });
    await recordSessionRegistry({
      chatId: "wx-chat",
      sessionId: "sid-wechat",
      tool: "claude",
      chatName: "ready-session",
      running: false,
    });

    await handleCommand(platform, "/abd帮我分析", "wx-chat", "wx-user", Date.now(), "p2p");

    expect(platform.sendText).toHaveBeenCalledWith("wx-chat", "生成中...");
    const userText = prompt.mock.calls[0][1];
    expect(userText).toContain(`[User message]\n帮我分析\n\n---\n${ABD_APPEND_PROMPT}\n[/User message]`);
    expect(userText).not.toContain("/abd");
  });

  it("does not send the stopped success text until the running prompt really exits", async () => {
    const platform = mockPlatform();
    await recordSessionRegistry({
      chatId: "wx-chat",
      sessionId: "sid-wechat",
      tool: "claude",
      chatName: "busy-session",
      running: true,
    });
    activePrompts.set("sid-wechat", {
      controller: new AbortController(),
      stopped: false,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/stop", "wx-chat", "wx-user", Date.now(), "p2p");

    expect(platform.sendText).not.toHaveBeenCalledWith("wx-chat", "会话已停止。");
  });

  it("resumes the Feishu p2p session in place instead of creating a group", async () => {
    const platform = mockPlatform("feishu");
    const prompt = vi.fn(async function* (_sessionId: string, userText: string) {
      yield {
        type: "assistant" as const,
        blocks: [{ type: "text" as const, text: `收到: ${userText}` }],
      };
    });
    _setAdapterForToolForTest("claude", {
      displayName: "Claude",
      sessionDescPrefix: "Claude Session:",
      createSession: vi.fn(async () => ({ sessionId: "sid-feishu-new" })),
      prompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: homedir(),
      }),
      closeSession: async () => {},
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-private",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    await handleCommand(platform, "帮我看一下日志", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(platform.updateChatInfo).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledWith(
      "sid-feishu-private",
      expect.stringContaining("帮我看一下日志"),
      homedir(),
      expect.any(AbortSignal),
      expect.any(Object),
    );

    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private");
  });

  it("sends the normal session state card in an established Feishu p2p chat", async () => {
    const platform = mockPlatform("feishu");
    _setAdapterForToolForTest("claude", mockAdapter("sid-feishu-state"));
    await recordSessionRegistry({
      chatId: "feishu-p2p-state",
      sessionId: "sid-feishu-state",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      turnCount: 2,
      running: false,
    });

    await handleCommand(platform, "/state", "feishu-p2p-state", "ou-user", Date.now(), "p2p");

    expect(platform.getChatInfo).not.toHaveBeenCalled();
    expect(platform.sendRawCard).toHaveBeenCalledTimes(1);
    const cardText = vi.mocked(platform.sendRawCard).mock.calls[0][1];
    expect(cardText).toContain("sid-feishu-state");
    expect(cardText).toContain("Claude Code");
    expect(cardText).toContain("2");
  });

  it("shows an explicit state card without creating an Agent when a Feishu p2p chat is not bound yet", async () => {
    const platform = mockPlatform("feishu");
    const adapter = mockAdapter("should-not-be-created");
    _setAdapterForToolForTest("claude", adapter);

    await handleCommand(platform, "/state", "feishu-p2p-empty", "ou-user", Date.now(), "p2p");

    expect(adapter.createSession).not.toHaveBeenCalled();
    expect(platform.sendRawCard).toHaveBeenCalledTimes(1);
    const cardText = vi.mocked(platform.sendRawCard).mock.calls[0][1];
    expect(cardText).toContain("未建立会话");
    expect(cardText).toContain("Claude Code");
  });

  it("switches an idle Feishu p2p chat to a fresh session when the default Agent changes", async () => {
    const platform = mockPlatform("feishu");
    const oldPrompt = vi.fn(async function* () {
      yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "old" }] };
    });
    _setAdapterForToolForTest("claude", {
      ...mockAdapter("sid-old-claude"),
      prompt: oldPrompt,
    });

    const createCursorSession = vi.fn(async () => ({ sessionId: "sid-new-cursor" }));
    const cursorPrompt = vi.fn(async function* () {
      yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "new" }] };
    });
    _setAdapterForToolForTest("cursor", {
      ...mockAdapter("sid-new-cursor"),
      displayName: "Cursor",
      sessionDescPrefix: "Cursor Session:",
      createSession: createCursorSession,
      prompt: cursorPrompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({ sessionId, cwd: homedir() }),
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-old-claude",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    const originalCursorEnabled = config.cursor.enabled;
    try {
      config.cursor.enabled = true;
      config.claude.defaultAgent = false;
      config.cursor.defaultAgent = true;

      await handleCommand(platform, "/state", "feishu-p2p", "ou-user", Date.now(), "p2p");
      expect(createCursorSession).not.toHaveBeenCalled();
      expect((await loadSessionRegistryForBinding())["feishu-p2p"]?.sessionId).toBe("sid-old-claude");

      await handleCommand(platform, "使用新的默认 Agent", "feishu-p2p", "ou-user", Date.now(), "p2p");

      expect(createCursorSession).toHaveBeenCalledWith(homedir(), expect.any(AbortSignal));
      expect(oldPrompt).not.toHaveBeenCalled();
      expect(cursorPrompt).toHaveBeenCalledWith(
        "sid-new-cursor",
        expect.stringContaining("使用新的默认 Agent"),
        homedir(),
        expect.any(AbortSignal),
        expect.any(Object),
      );
      expect(platform.updateChatInfo).not.toHaveBeenCalled();
      expect(platform.sendCard).toHaveBeenCalledWith(
        "feishu-p2p",
        "默认 Agent 已切换",
        expect.stringContaining("Claude Code → Cursor"),
        "green",
      );

      const registry = await loadSessionRegistryForBinding();
      expect(registry["feishu-p2p"]).toMatchObject({
        sessionId: "sid-new-cursor",
        tool: "cursor",
        chatType: "p2p",
        turnCount: 1,
      });
    } finally {
      config.cursor.enabled = originalCursorEnabled;
    }
  });

  it("waits for a running Feishu p2p Agent before switching the queued message to the new default", async () => {
    const platform = mockPlatform("feishu");
    const createCursorSession = vi.fn(async () => ({ sessionId: "sid-cursor-after-wait" }));
    const cursorPrompt = vi.fn(async function* () {
      yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "new" }] };
    });
    _setAdapterForToolForTest("cursor", {
      ...mockAdapter("sid-cursor-after-wait"),
      displayName: "Cursor",
      sessionDescPrefix: "Cursor Session:",
      createSession: createCursorSession,
      prompt: cursorPrompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({ sessionId, cwd: homedir() }),
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p-wait",
      sessionId: "sid-running-claude",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: true,
    });
    activePrompts.set("sid-running-claude", {
      controller: new AbortController(),
      stopped: false,
      startTime: Date.now(),
    });

    const originalCursorEnabled = config.cursor.enabled;
    try {
      config.cursor.enabled = true;
      config.claude.defaultAgent = false;
      config.cursor.defaultAgent = true;

      await handleCommand(platform, "等当前回复完成后处理", "feishu-p2p-wait", "ou-user", Date.now(), "p2p");

      expect(createCursorSession).not.toHaveBeenCalled();
      const queued = dequeueMessage("sid-running-claude");
      expect(queued?.text).toContain("等当前回复完成后处理");
      expect(platform.sendCard).toHaveBeenCalledWith(
        "feishu-p2p-wait",
        "Agent 切换等待中",
        expect.stringContaining("完成后会切换到 Cursor"),
        "blue",
      );

      activePrompts.delete("sid-running-claude");
      await handleCommand(
        platform,
        queued!.text,
        queued!.chatId,
        queued!.openId,
        queued!.msgTimestamp,
        queued!.chatType,
        queued!.traceId,
      );

      expect(createCursorSession).toHaveBeenCalledTimes(1);
      expect(cursorPrompt).toHaveBeenCalledWith(
        "sid-cursor-after-wait",
        expect.stringContaining("等当前回复完成后处理"),
        homedir(),
        expect.any(AbortSignal),
        expect.any(Object),
      );
    } finally {
      config.cursor.enabled = originalCursorEnabled;
    }
  });

  it("creates the first Feishu p2p session in the OS user directory and sends the first prompt in place", async () => {
    const platform = mockPlatform("feishu");
    const createSession = vi.fn(async () => ({ sessionId: "sid-feishu-private" }));
    const prompt = vi.fn(async function* (_sessionId: string, userText: string) {
      yield {
        type: "assistant" as const,
        blocks: [{ type: "text" as const, text: `收到: ${userText}` }],
      };
    });
    _setAdapterForToolForTest("claude", {
      displayName: "Claude",
      sessionDescPrefix: "Claude Session:",
      createSession,
      prompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: homedir(),
      }),
      closeSession: async () => {},
    });

    await handleCommand(platform, "帮我看一下日志", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(createSession).toHaveBeenCalledWith(homedir(), expect.any(AbortSignal));
    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(platform.updateChatInfo).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledWith(
      "sid-feishu-private",
      expect.stringContaining("帮我看一下日志"),
      homedir(),
      expect.any(AbortSignal),
      expect.any(Object),
    );

    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private");
    expect(registry["feishu-p2p"]?.tool).toBe("claude");
    expect(registry["feishu-p2p"]?.chatType).toBe("p2p");
  });

  it("replaces an unmarked legacy Feishu p2p binding with a home-directory session", async () => {
    const platform = mockPlatform("feishu");
    const createSession = vi.fn(async () => ({ sessionId: "sid-feishu-migrated" }));
    const prompt = vi.fn(async function* () {
      yield {
        type: "assistant" as const,
        blocks: [{ type: "text" as const, text: "done" }],
      };
    });
    _setAdapterForToolForTest("claude", {
      displayName: "Claude",
      sessionDescPrefix: "Claude Session:",
      createSession,
      prompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: homedir(),
      }),
      closeSession: async () => {},
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-legacy",
      tool: "claude",
      chatName: "旧私聊绑定",
      running: false,
    });

    await handleCommand(platform, "继续", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(createSession).toHaveBeenCalledWith(homedir(), expect.any(AbortSignal));
    expect(prompt).toHaveBeenCalledWith(
      "sid-feishu-migrated",
      expect.stringContaining("继续"),
      homedir(),
      expect.any(AbortSignal),
      expect.any(Object),
    );
    expect(platform.createGroup).not.toHaveBeenCalled();
    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-migrated");
    expect(registry["feishu-p2p"]?.chatType).toBe("p2p");
  });

  it("creates a Feishu p2p session for /abd and sends the transformed prompt without creating a group", async () => {
    const platform = mockPlatform("feishu");
    const createSession = vi.fn(async () => ({ sessionId: "sid-feishu-abd" }));
    const prompt = vi.fn(async function* (_sessionId: string, userText: string) {
      yield {
        type: "assistant" as const,
        blocks: [{ type: "text" as const, text: "done" }],
      };
    });
    _setAdapterForToolForTest("claude", {
      displayName: "Claude",
      sessionDescPrefix: "Claude Session:",
      createSession,
      prompt,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: homedir(),
      }),
      closeSession: async () => {},
    });

    await handleCommand(platform, "/abd帮我看一下日志", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(createSession).toHaveBeenCalledWith(homedir(), expect.any(AbortSignal));
    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(platform.updateChatInfo).not.toHaveBeenCalled();
    const userText = prompt.mock.calls[0][1];
    expect(userText).toContain(`[User message]\n帮我看一下日志\n\n---\n${ABD_APPEND_PROMPT}\n[/User message]`);
    expect(userText).not.toContain("/abd");
  });

  it("keeps the Feishu p2p binding when handling commands", async () => {
    const platform = mockPlatform("feishu");
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-private",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    await handleCommand(platform, "/model", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(platform.sendRawCard).toHaveBeenCalled();
    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private");
  });

  it("queries and switches Fast mode for the current Codex session", async () => {
    const platform = mockPlatform("feishu");
    await recordSessionRegistry({
      chatId: "feishu-codex",
      sessionId: "sid-codex-fast",
      tool: "codex",
      chatType: "p2p",
      chatName: "Codex",
      running: false,
    });

    await handleCommand(platform, "/fast", "feishu-codex", "ou-user", Date.now(), "p2p");
    let card = JSON.parse(
      vi.mocked(platform.sendRawCard).mock.calls.at(-1)?.[1] ?? "{}",
    ) as { elements?: Array<{ tag: string; text?: { content: string } }> };
    expect(card.elements?.find((element) => element.tag === "div")?.text?.content).toContain("OFF");

    await handleCommand(platform, "/fast on", "feishu-codex", "ou-user", Date.now(), "p2p");
    expect(getEffectiveFastModeForTool("codex", "sid-codex-fast")).toBe(true);
    expect(platform.setChatAvatar).toHaveBeenLastCalledWith(
      "feishu-codex",
      "codex",
      "idle",
      { fastMode: true },
    );

    await handleCommand(platform, "/fast off", "feishu-codex", "ou-user", Date.now(), "p2p");
    expect(getEffectiveFastModeForTool("codex", "sid-codex-fast")).toBe(false);
    expect(platform.setChatAvatar).toHaveBeenLastCalledWith(
      "feishu-codex",
      "codex",
      "idle",
      { fastMode: false },
    );
    card = JSON.parse(
      vi.mocked(platform.sendRawCard).mock.calls.at(-1)?.[1] ?? "{}",
    ) as { elements?: Array<{ tag: string; text?: { content: string } }> };
    expect(card.elements?.find((element) => element.tag === "div")?.text?.content).toContain("OFF");
  });

  it("uses a text fallback for Fast mode commands on WeChat", async () => {
    const platform = mockPlatform("wechat");
    await recordSessionRegistry({
      chatId: "wechat-codex",
      sessionId: "sid-wechat-codex-fast",
      tool: "codex",
      chatType: "p2p",
      chatName: "Codex",
      running: false,
    });

    await handleCommand(platform, "/fast on", "wechat-codex", "wx-user", Date.now(), "p2p");

    expect(getEffectiveFastModeForTool("codex", "sid-wechat-codex-fast")).toBe(true);
    expect(platform.sendText).toHaveBeenCalledWith(
      "wechat-codex",
      expect.stringContaining("ON (Fast)"),
    );
    expect(platform.sendRawCard).not.toHaveBeenCalled();
  });

  describe("worktree commands", () => {
    const sid = "wt-existing";
    let repo: string;
    let platform: PlatformAdapter;
    let calls: { id: string; text: string; cwd: string }[];
    let verify: ReturnType<typeof vi.fn>;
    const send = (text: string) => handleCommand(platform, text, "wt-chat", "owner", Date.now(), "group");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
    beforeEach(async () => {
      vi.useRealTimers();
      repo = join(tempDir, "demo repo");
      await mkdir(repo);
      git("init", "-q", "-b", "trunk");
      await writeFile(join(repo, "base"), "committed");
      git("add", "base");
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
      await writeFile(join(repo, "base"), "dirty");
      platform = mockPlatform("feishu");
      platform.extractSessionInfo = vi.fn(() => ({ sessionId: sid, tool: "codex" }));
      calls = [];
      verify = vi.fn(async () => {});
      _setAdapterForToolForTest("codex", {
        ...mockAdapter("new-sid"),
        getSessionInfo: async (id: string) => ({ sessionId: id, cwd: repo }),
        verifyWorktree: verify,
        prompt: async function* (id, text, cwd) {
          calls.push({ id, text, cwd });
          yield { type: "assistant", blocks: [{ type: "text", text: "ok" }] };
        },
      });
    });

    it("creates, lists and switches without changing native identity or dirty files", async () => {
      await send("/wt new physics");
      const target = join(tempDir, "demo repo-worktrees", "physics");
      expect(verify).toHaveBeenCalledWith(sid, target);
      expect(await readFile(join(target, "base"), "utf8")).toBe("committed");
      expect(await readFile(join(repo, "base"), "utf8")).toBe("dirty");
      expect(git("branch", "--show-current")).toBe("trunk");
      await send("/wt list");
      expect(platform.sendText).toHaveBeenCalledWith("wt-chat", expect.stringContaining("physics"));
      resetBindingState();
      await send("continue");
      expect(calls[0]).toMatchObject({ id: sid, cwd: target });
      expect(calls[0].text).toContain(target);
      await send("/wt main");
      await send("back");
      expect(calls[1]).toMatchObject({ id: sid, cwd: repo });
      await send("/wt use phys");
      await send("forward");
      expect(calls[2]).toMatchObject({ id: sid, cwd: target });
      expect(platform.createGroup).not.toHaveBeenCalled();
    }, 30000);

    it("rejects traversal, invalid refs and busy sessions before creating a branch", async () => {
      await send("/wt new ../escape");
      await send("/wt new --force");
      activePrompts.set(sid, { controller: new AbortController(), stopped: false, startTime: Date.now() });
      try { await send("/wt new busy"); } finally { activePrompts.delete(sid); }
      expect(git("branch", "--format=%(refname:short)")).toBe("trunk");
      expect(calls).toHaveLength(0);
      expect(platform.sendText).toHaveBeenCalledWith("wt-chat", expect.stringContaining("空闲"));
    });

    it("keeps old binding when resume fails and refuses ambiguous names", async () => {
      verify.mockRejectedValueOnce(new Error("resume refused"));
      await send("/wt new photo");
      expect(platform.sendText).toHaveBeenCalledWith("wt-chat", expect.stringContaining("resume refused"));
      await send("check");
      expect(calls[0].cwd).toBe(repo);
      git("worktree", "add", "-q", "-b", "phone", join(tempDir, "phone"));
      await send("/wt use pho");
      expect(platform.sendText).toHaveBeenCalledWith("wt-chat", expect.stringContaining("多个"));
      expect(verify).toHaveBeenCalledTimes(1);
    });

    it("queues one authorized RPC handoff and continues in the same session after turn completion", async () => {
      const { handleWorktreeRequest } = await import("../worktree-rpc.ts");
      const { issueAgentCapabilityGrant } = await import("../agent-capability-grants.ts");
      const { Readable } = await import("node:stream");
      const grant = issueAgentCapabilityGrant(sid);
      const request = async (secret = grant) => {
        const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
          session_id: sid, grant: secret, name: "rpc", prompt: "continue here",
        }))]), { url: "/api/agent/worktree/create", method: "POST", headers: {} });
        let code = 0;
        await handleWorktreeRequest(req as any, { writeHead(n: number) { code = n; }, end() {} } as any);
        return code;
      };
      const codes: number[] = [];
      _setAdapterForToolForTest("codex", {
        ...mockAdapter(sid), verifyWorktree: verify,
        getSessionInfo: async id => ({ sessionId: id, cwd: repo }),
        prompt: async function* (id, text, cwd) {
          calls.push({ id, text, cwd });
          if (calls.length === 1) codes.push(await request());
          if (calls.length === 2) {
            codes.push(await request("bad"), await request(), await request(), verify.mock.calls.length);
          }
          if (calls.length === 3) codes.push(await request());
          yield { type: "assistant", blocks: [{ type: "text", text: "ok" }] };
        },
      });
      await send("/ask check");
      await send("move and continue");
      expect(codes).toEqual([403, 403, 202, 409, 0, 409]);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toMatchObject({ id: sid, cwd: join(tempDir, "demo repo-worktrees", "rpc") });
      expect(calls[2].text).toContain("continue here");
      expect(await request()).toBe(403);
    }, 30000);

    it("requires direct confirmation to share an occupied worktree", async () => {
      const other = join(tempDir, "second");
      git("worktree", "add", "-q", "-b", "side", other);
      await recordSessionRegistry({ chatId: "peer", tool: "codex", sessionId: "other", lastCwd: other });
      await send("/wt use side");
      expect(verify).not.toHaveBeenCalled();
      expect(platform.sendText).toHaveBeenCalledWith("wt-chat", expect.stringContaining("--share"));
      await send("/wt use side --share");
      expect(verify).toHaveBeenCalledWith(sid, other);
    }, 30000);

    it("does not create anything when verification is unavailable", async () => {
      _setAdapterForToolForTest("codex", mockAdapter(sid));
      await send("/wt new nope");
      expect(platform.sendText).toHaveBeenCalledWith("wt-chat", expect.stringContaining("无法验证"));
      expect(git("branch", "--format=%(refname:short)")).toBe("trunk");
    });

    it("delegates a new group and keeps the originating workspace", async () => {
      await send("/new codex --wt render");
      expect(platform.createGroup).toHaveBeenCalledWith(expect.any(String), ["owner"]);
      expect((await loadSessionRegistryForBinding())["feishu-group"].sessionId).toBe("new-sid");
      expect(git("worktree", "list", "--porcelain")).toContain("refs/heads/render");
      await send("still here");
      expect(calls[0]).toMatchObject({ id: sid, cwd: repo });
    });
  });

  describe("person command", () => {
    it("creates a project assistant by default without replacing the private chat", async () => {
      const enabled = config.claude.enabled;
      config.claude.enabled = true;
      try {
        const platform = mockPlatform("feishu");
        const adapter = mockAdapter("employee");
        _setAdapterForToolForTest("claude", adapter);
        await recordSessionRegistry({ chatId: "dm", sessionId: "private", tool: "claude" });
        await handleCommand(platform, "/new person", "dm", "owner", Date.now(), "p2p");
        expect(platform.createGroup).toHaveBeenCalledWith(expect.stringContaining("项目助理-"), ["owner"]);
        const reg = await loadSessionRegistryForBinding();
        expect(reg.dm.sessionId).toBe("private");
        expect(reg["feishu-group"]).toMatchObject({
          namePolicy: "fixed", sessionId: "employee", tool: "claude", turnCount: 0,
          person: { role: "项目助理", ownerId: "owner" },
        });
      } finally {
        config.claude.enabled = enabled;
      }
    });

    it("keeps role and duties across turns and /forget but never in another group", async () => {
      const platform = mockPlatform("feishu");
      let sid = "research";
      const prompts: string[] = [];
      const createSession = vi.fn(async () => ({ sessionId: sid }))
        .mockResolvedValueOnce({ sessionId: "research" }).mockResolvedValueOnce({ sessionId: "fresh" });
      _setAdapterForToolForTest("codex", {
        ...mockAdapter(), createSession,
        prompt: async function* (_id, text) {
          prompts.push(text);
          yield { type: "assistant", blocks: [{ type: "text", text: "ok" }] };
        },
      });
      const send = (text: string, chat = "feishu-group", who = "owner") =>
        handleCommand(platform, text, chat, who, Date.now(), "group");
      await send("/new person --agent codex 用研 分析用户流失", "origin");
      expect(createSession).toHaveBeenCalledOnce();
      expect(prompts).toHaveLength(0);
      platform.getChatInfo = vi.fn(async () => ({ name: "用研-repo", description: "Codex Session: " + sid }));
      platform.extractSessionInfo = vi.fn(() => ({ sessionId: sid, tool: "codex" }));
      resetBindingState();
      await send("分析首圈");
      await send("/person set 测试", "feishu-group", "other");
      await send("/person");
      expect(platform.sendText).toHaveBeenCalledWith("feishu-group", expect.stringContaining("分析用户流失"));
      await send("/forget");
      sid = "fresh";
      expect((await loadSessionRegistryForBinding())["feishu-group"].sessionId).toBe(sid);
      expect(createSession).toHaveBeenCalledTimes(2);
      await send("继续");
      expect(prompts).toHaveLength(2);
      for (const text of prompts) {
        expect(text).toContain("用研");
        expect(text).toContain("分析用户流失");
      }
      expect(prompts[0]).toContain("[User message]\n分析首圈\n[/User message]");
      await send("/person set 测试 负责回归");
      await send("复核");
      expect(prompts[2]).toContain("负责回归");
      expect(prompts[2]).not.toContain("分析用户流失");
      sid = "other";
      await send("正常消息", "another");
      expect(prompts[3]).not.toContain("负责回归");
      expect(prompts[3]).not.toContain("ChatCCC 员工");
    });

    it("keeps parallel status writes and rejects switching into or out of an employee group", async () => {
      const platform = mockPlatform("feishu");
      _setAdapterForToolForTest("codex", mockAdapter("emp-sid"));
      await handleCommand(platform, "/new person --agent codex 测试", "dm", "owner", Date.now(), "p2p");
      await Promise.all(Array.from({ length: 8 }, (_, i) => recordSessionRegistry({
        chatId: "ordinary" + i, sessionId: "regular" + i, tool: "codex", chatName: "普通" + i,
      })));
      const reg = await loadSessionRegistryForBinding();
      expect(Object.keys(reg)).toHaveLength(9);
      for (const [chat, target] of [["feishu-group", "普通0"], ["ordinary0", "emp-sid"]]) {
        platform.extractSessionInfo = vi.fn(() => ({ sessionId: reg[chat].sessionId, tool: "codex" }));
        await handleCommand(platform, "/sessions " + target, chat, "owner", Date.now(), "group");
        await handleCommand(platform, "/session 1", chat, "owner", Date.now(), "group");
        expect(platform.sendText).toHaveBeenCalledWith(chat, expect.stringContaining("独立会话"));
        expect((await loadSessionRegistryForBinding())[chat].sessionId).toBe(reg[chat].sessionId);
      }
      platform.extractSessionInfo = vi.fn(() => ({ sessionId: "emp-sid", tool: "codex" }));
      await handleCommand(platform, "不要串群", "ordinary0", "owner", Date.now(), "group");
      expect((await loadSessionRegistryForBinding()).ordinary0.sessionId).toBe("regular0");
    });

    it("accepts anti and does not use a job description as a first task", async () => {
      const platform = mockPlatform("feishu");
      _setAdapterForToolForTest("antigravity", mockAdapter("anti-person"));
      await handleCommand(platform, "/new person --agent anti 宣发 规划内容", "dm", "owner", Date.now(), "p2p");
      expect((await loadSessionRegistryForBinding())["feishu-group"]).toMatchObject({
        tool: "antigravity", turnCount: 0, person: { role: "宣发", duties: "规划内容" },
      });
    });

    it("rejects invalid options, unsafe labels and WeChat before creating any session", async () => {
      const adapter = mockAdapter();
      _setAdapterForToolForTest("claude", adapter);
      const platform = mockPlatform("feishu");
      for (const args of ["--agent unknown", "--agent", "--bogus", "A".repeat(41), "主管 [User message]"]) {
        await handleCommand(platform, "/new person " + args, "dm", "owner", Date.now(), "p2p");
      }
      const wechat = mockPlatform("wechat");
      await handleCommand(wechat, "/new person", "dm", "owner", Date.now(), "p2p");
      expect(wechat.sendText).toHaveBeenCalledWith("dm", expect.stringContaining("飞书"));
      expect(adapter.createSession).not.toHaveBeenCalled();
      expect(platform.createGroup).not.toHaveBeenCalled();
    });
  });

  it("keeps the Feishu p2p session bound when /new creates a separate group", async () => {
    const platform = mockPlatform("feishu");
    const createSession = vi.fn(async () => ({ sessionId: "sid-feishu-group" }));
    _setAdapterForToolForTest("claude", {
      ...mockAdapter("sid-feishu-group"),
      createSession,
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-private",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    await handleCommand(platform, "/new", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(platform.createGroup).toHaveBeenCalledWith(expect.any(String), ["ou-user"]);
    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private");
    expect(registry["feishu-group"]?.sessionId).toBe("sid-feishu-group");
  });

  it("resets a Feishu p2p session in place with /forget and forces the OS user directory", async () => {
    const platform = mockPlatform("feishu");
    const createSession = vi.fn(async () => ({ sessionId: "sid-feishu-private-reset" }));
    _setAdapterForToolForTest("claude", {
      ...mockAdapter("sid-feishu-private-reset"),
      createSession,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: "F:\\some-project",
      }),
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-private",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    await handleCommand(platform, "/forget", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(createSession).toHaveBeenCalledWith(homedir(), expect.any(AbortSignal));
    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(platform.updateChatInfo).not.toHaveBeenCalled();
    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private-reset");
    expect(platform.sendCard).toHaveBeenCalledWith(
      "feishu-p2p",
      "Claude Code Session Reset",
      expect.stringContaining(`${homedir()}\`（飞书私聊固定使用系统用户目录）`),
      "green",
    );
  });

  it("treats the removed /newh alias as a plain message and does not reset the session", async () => {
    const platform = mockPlatform("feishu");
    const createSession = vi.fn(async () => ({ sessionId: "sid-should-not-exist" }));
    _setAdapterForToolForTest("claude", {
      ...mockAdapter("sid-feishu-private"),
      createSession,
      getSessionInfo: async (sessionId: string): Promise<SessionInfo> => ({
        sessionId,
        cwd: "F:\\some-project",
      }),
    });
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-private",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    await handleCommand(platform, "/newh", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(createSession).not.toHaveBeenCalled();
    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private");
  });

  it("does not allow /session to replace the dedicated Feishu p2p session", async () => {
    const platform = mockPlatform("feishu");
    await recordSessionRegistry({
      chatId: "feishu-p2p",
      sessionId: "sid-feishu-private",
      tool: "claude",
      chatType: "p2p",
      chatName: "飞书私聊",
      running: false,
    });

    await handleCommand(platform, "/session 1", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(platform.sendCard).toHaveBeenCalledWith(
      "feishu-p2p",
      "/session",
      expect.stringContaining("下一条普通消息时跟随默认 Agent"),
      "yellow",
    );
    expect(platform.updateChatInfo).not.toHaveBeenCalled();
    const registry = await loadSessionRegistryForBinding();
    expect(registry["feishu-p2p"]?.sessionId).toBe("sid-feishu-private");
  });

  it("shows Claude effort switch card in an active Feishu session", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockResolvedValue({ name: "claude-session", description: "Claude Session: sid-claude-effort" });
    vi.mocked(platform.extractSessionInfo).mockReturnValue({ sessionId: "sid-claude-effort", tool: "claude" });
    await recordSessionRegistry({
      chatId: "feishu-chat",
      sessionId: "sid-claude-effort",
      tool: "claude",
      chatName: "claude-session",
      running: false,
    });
    sessionInfoMap.set("feishu-chat", {
      sessionId: "sid-claude-effort",
      tool: "claude",
      turnCount: 0,
      lastContextTokens: 0,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/effort", "feishu-chat", "ou-user", Date.now(), "group");

    expect(platform.sendRawCard).toHaveBeenCalled();
    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    const raw = JSON.stringify(card);
    expect(raw).toContain("/effort low");
    expect(raw).toContain("/effort xhigh");
    expect(raw).toContain("/effort max");
  });

  it("switches Codex effort for the current session and reflects it in /state", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockResolvedValue({ name: "codex-session", description: "Codex Session: sid-codex-effort" });
    vi.mocked(platform.extractSessionInfo).mockReturnValue({ sessionId: "sid-codex-effort", tool: "codex" });
    _setAdapterForToolForTest("codex", mockAdapter("sid-codex-effort"));
    await recordSessionRegistry({
      chatId: "codex-chat",
      sessionId: "sid-codex-effort",
      tool: "codex",
      chatName: "codex-session",
      running: false,
    });
    sessionInfoMap.set("codex-chat", {
      sessionId: "sid-codex-effort",
      tool: "codex",
      turnCount: 0,
      lastContextTokens: 0,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/effort xhigh", "codex-chat", "ou-user", Date.now(), "group");
    expect(platform.sendCard).toHaveBeenCalledWith(
      "codex-chat",
      "Effort 切换",
      expect.stringContaining("xhigh"),
      "green",
    );

    vi.mocked(platform.sendCard).mockClear();
    vi.mocked(platform.sendRawCard).mockClear();
    await handleCommand(platform, "/state", "codex-chat", "ou-user", Date.now() + 1, "group");

    expect(platform.sendRawCard).toHaveBeenCalled();
    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    expect(JSON.stringify(card)).toContain("xhigh");
    expect(getChatsForSession("sid-codex-effort")).toContain("codex-chat");
  });

  it("rejects /effort in Cursor sessions", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockResolvedValue({ name: "cursor-session", description: "Cursor Session: sid-cursor-effort" });
    vi.mocked(platform.extractSessionInfo).mockReturnValue({ sessionId: "sid-cursor-effort", tool: "cursor" });
    _setAdapterForToolForTest("cursor", mockAdapter("sid-cursor-effort"));
    await recordSessionRegistry({
      chatId: "cursor-chat",
      sessionId: "sid-cursor-effort",
      tool: "cursor",
      chatName: "cursor-session",
      running: false,
    });
    sessionInfoMap.set("cursor-chat", {
      sessionId: "sid-cursor-effort",
      tool: "cursor",
      turnCount: 0,
      lastContextTokens: 0,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/effort high", "cursor-chat", "ou-user", Date.now(), "group");

    expect(platform.sendCard).toHaveBeenCalledWith(
      "cursor-chat",
      "Effort 切换",
      expect.stringContaining("不支持 effort"),
      "red",
    );
  });

  it("switches CCC effort for the current session", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockResolvedValue({ name: "ccc-session", description: "CCC Session: sid-ccc-effort" });
    vi.mocked(platform.extractSessionInfo).mockReturnValue({ sessionId: "sid-ccc-effort", tool: "ccc" });
    _setAdapterForToolForTest("ccc", mockAdapter("sid-ccc-effort"));
    await recordSessionRegistry({
      chatId: "ccc-chat",
      sessionId: "sid-ccc-effort",
      tool: "ccc",
      chatName: "ccc-session",
      running: false,
    });
    sessionInfoMap.set("ccc-chat", {
      sessionId: "sid-ccc-effort",
      tool: "ccc",
      turnCount: 0,
      lastContextTokens: 0,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/effort max", "ccc-chat", "ou-user", Date.now(), "group");

    expect(platform.sendCard).toHaveBeenCalledWith(
      "ccc-chat",
      "Effort 切换",
      expect.stringContaining("max"),
      "green",
    );

    expect(getEffectiveEffortForTool("ccc", "sid-ccc-effort")).toBe("max");
  });

  it.each(["group", "explicit"])("routes Antigravity usage without Codex fallback or group creation (%s)", async kind => {
    const platform = mockPlatform("feishu");
    mockGetAntigravityUsageSummary.mockResolvedValue({ groups: [{ name: "Gemini Models", buckets: [{ name: "weekly", window: "weekly", remainingFraction: 0.98 }] }], queriedAt: Date.now() });
    if (kind === "group") await recordSessionRegistry({ chatId: "agy-chat", sessionId: "agy-id", tool: "antigravity", chatName: "agy", running: false });
    await handleCommand(platform, kind === "group" ? "/usage" : "/usage antigravity", "agy-chat", "ou-user", Date.now(), kind === "group" ? "group" : "p2p");
    expect(mockGetAntigravityUsageSummary).toHaveBeenCalled();
    expect(platform.sendCard).toHaveBeenCalledWith("agy-chat", "Antigravity Usage", expect.stringContaining("98%"), "blue");
    expect(mockGetCodexUsageSummary).not.toHaveBeenCalled();
    expect(platform.createGroup).not.toHaveBeenCalled();
    if (kind === "group") {
      await vi.waitFor(() => expect(platform.setChatAvatar).toHaveBeenCalledWith("agy-chat", "antigravity", "idle", expect.objectContaining({ antigravityUsage: expect.objectContaining({ groups: expect.any(Array) }) })));
    }
  });

  it("handles /usage without creating a new Feishu group", async () => {
    const platform = mockPlatform("feishu");
    const usage = {
      fiveHour: { usedPercent: 37, remainingPercent: 63, resetAtEpochSeconds: 1781528212, resetAfterSeconds: 10349 },
      weekly: { usedPercent: 12, remainingPercent: 88, resetAtEpochSeconds: 1781842926, resetAfterSeconds: 325063 },
      rateLimitResetCreditsAvailable: 2,
      rateLimitResetCredits: [
        { grantedAt: "2026-06-12T04:01:47.770016Z", expiresAt: "2026-07-12T04:01:47.770016Z" },
        { grantedAt: "2026-06-18T00:44:23.904386Z", expiresAt: "2026-07-18T00:44:23.904386Z" },
      ],
    };
    mockGetCodexUsageSummary.mockResolvedValue(usage);

    await handleCommand(platform, "/usage", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(platform.sendCard).not.toHaveBeenCalled();
    expect(platform.sendRawCard).toHaveBeenCalledTimes(1);
    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    expect(card.header.title.content).toBe("Codex Usage");
    expect(card.elements[0].text.content).toContain("2026-07-12");
    expect(card.elements[0].text.content).toContain("2026-07-18");
    expect(card.elements[0].text.content).toContain("**主动重置:** 剩余 2 次");
    expect(card.elements[0].text.content).not.toContain("ChatGPT 订阅");
    expect(card.elements[0].text.content).toContain("**5h:** 已用 37%，剩余 63%，重置:");
    expect(card.elements[0].text.content).toContain("约 2小时52分钟后");
    expect(card.elements[0].text.content).toContain("[███████░░░░░░░░░░░░░]");
    expect(card.elements[0].text.content).toContain("**7天:** 已用 12%，剩余 88%，重置:");
    expect(card.elements[0].text.content).toContain("约 3天18小时17分钟后");
    expect(card.elements[0].text.content).toContain("[██░░░░░░░░░░░░░░░░░░]");
    expect(card.elements[2].actions[0].text.content).toBe("发起重置");
    expect(card.elements[2].actions[0].value).toEqual({ action: "codex_reset_request", availableCount: 2 });
    expect(platform.setChatAvatar).toHaveBeenCalledWith("feishu-p2p", "codex", "idle", { codexUsage: usage });
  });

  it("shows only the 7-day window when the 5h window is absent", async () => {
    const platform = mockPlatform("feishu");
    const usage = {
      fiveHour: null,
      weekly: {
        usedPercent: 23,
        remainingPercent: 77,
        resetAtEpochSeconds: 1784510226,
        resetAfterSeconds: 500000,
        limitWindowSeconds: 604800,
      },
      rateLimitResetCreditsAvailable: 0,
      rateLimitResetCredits: [],
    };
    mockGetCodexUsageSummary.mockResolvedValue(usage);

    await handleCommand(platform, "/usage", "feishu-p2p", "ou-user", Date.now(), "p2p");

    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    const content = card.elements[0].text.content as string;
    expect(content).not.toContain("**5h:**");
    expect(content).toContain("**7天:** 已用 23%，剩余 77%，重置:");
    expect(platform.setChatAvatar).toHaveBeenCalledWith("feishu-p2p", "codex", "idle", { codexUsage: usage });
  });

  it("labels cached reset-credit data and hides the reset action when the live lookup fails", async () => {
    const platform = mockPlatform("feishu");
    mockGetCodexUsageSummary.mockResolvedValue({
      fiveHour: { usedPercent: 37, remainingPercent: 63, resetAtEpochSeconds: null, resetAfterSeconds: null },
      weekly: { usedPercent: 12, remainingPercent: 88, resetAtEpochSeconds: null, resetAfterSeconds: null },
      rateLimitResetCreditsAvailable: 2,
      rateLimitResetCredits: [{ grantedAt: null, expiresAt: "2026-10-01T00:00:00Z" }],
      rateLimitResetCreditsSource: "cache",
      rateLimitResetCreditsQueriedAt: "2026-09-04T00:30:00Z",
      rateLimitResetCreditsLocallyAdjusted: true,
      rateLimitResetCreditsError: "HTTP 429: Connector rate limit exceeded",
    });

    await handleCommand(platform, "/usage", "feishu-p2p", "ou-user", Date.now(), "p2p");

    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    const content = card.elements[0].text.content as string;
    expect(content).toContain("本次查询失败");
    expect(content).toContain("上次缓存结果");
    expect(content).toContain("2026-09-04 08:30:00");
    expect(content).toContain("本地推算，待下次查询确认");
    expect(card.elements.some((element: { tag?: string }) => element.tag === "action")).toBe(false);
  });

  it("shows the live failure when no reset-credit snapshot exists", async () => {
    const platform = mockPlatform("feishu");
    mockGetCodexUsageSummary.mockResolvedValue({
      fiveHour: { usedPercent: 37, remainingPercent: 63, resetAtEpochSeconds: null, resetAfterSeconds: null },
      weekly: { usedPercent: 12, remainingPercent: 88, resetAtEpochSeconds: null, resetAfterSeconds: null },
      rateLimitResetCreditsAvailable: null,
      rateLimitResetCredits: null,
      rateLimitResetCreditsSource: "unavailable",
      rateLimitResetCreditsQueriedAt: null,
      rateLimitResetCreditsLocallyAdjusted: false,
      rateLimitResetCreditsError: "HTTP 404: not found",
    });

    await handleCommand(platform, "/usage", "feishu-p2p", "ou-user", Date.now(), "p2p");

    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    const content = card.elements[0].text.content as string;
    expect(content).toContain("本次查询失败");
    expect(content).toContain("没有可用的历史缓存结果");
    expect(card.elements.some((element: { tag?: string }) => element.tag === "action")).toBe(false);
  });

  it("adds ChatGPT subscription expiry to Codex /usage when CDP lookup succeeds", async () => {
    const platform = mockPlatform("feishu");
    mockGetCodexUsageSummary.mockResolvedValue({
      fiveHour: { usedPercent: 37, remainingPercent: 63, resetAtEpochSeconds: 1781528212, resetAfterSeconds: 10349 },
      weekly: { usedPercent: 12, remainingPercent: 88, resetAtEpochSeconds: 1781842926, resetAfterSeconds: 325063 },
      rateLimitResetCreditsAvailable: 0,
      rateLimitResetCredits: [],
    });
    mockGetChatGptSubscriptionStatus.mockResolvedValue({
      ok: true,
      code: "ok",
      chromeCdp: { enabled: true, port: 15166, status: "healthy" },
      chatgpt: { sessionOk: true, maskedEmail: "gg***@gmail.com", sessionExpiresAt: "2026-09-20T09:30:07.340Z" },
      subscription: {
        active: true,
        plan: "chatgptprolite",
        expiresAt: "2026-07-12T10:20:11+00:00",
        willRenew: false,
        purchaseOriginPlatform: "chatgpt_web",
        remainingDays: 20,
      },
    });

    await handleCommand(platform, "/usage", "feishu-p2p", "ou-user", Date.now(), "p2p");

    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    expect(card.elements[0].text.content).toContain("**ChatGPT 订阅:**");
    expect(card.elements[0].text.content).toContain("- 套餐: chatgptprolite");
    expect(card.elements[0].text.content).toContain("剩余 20 天");
    expect(card.elements[0].text.content).toContain("- 自动续费: 否");
  });

  it("shows an actionable ChatGPT subscription failure reason when Chrome CDP is enabled", async () => {
    const platform = mockPlatform("feishu");
    mockGetChatGptSubscriptionStatus.mockResolvedValue({
      ok: false,
      code: "chatgpt_session_missing",
      reason: "ChatGPT browser session has no access token.",
      chromeCdp: { enabled: true, port: 15166, status: "healthy" },
      chatgpt: { sessionOk: true },
    });

    await handleCommand(platform, "/usage", "feishu-p2p", "ou-user", Date.now(), "p2p");

    const card = JSON.parse(vi.mocked(platform.sendRawCard).mock.calls[0][1]);
    expect(card.elements[0].text.content).toContain("**ChatGPT 订阅查询失败:**");
    expect(card.elements[0].text.content).toContain("请在 15166 端口对应的 Chrome 浏览器中登录 ChatGPT");
    expect(card.elements[0].text.content).toContain("ChatGPT browser session has no access token.");
  });

  it("handles /usage as Cursor usage in Cursor chats", async () => {
    const platform = mockPlatform("feishu");
    await recordSessionRegistry({
      chatId: "cursor-chat",
      sessionId: "sid-cursor",
      tool: "cursor",
      chatName: "cursor-session",
      running: false,
    });

    await handleCommand(platform, "/usage", "cursor-chat", "ou-user", Date.now(), "group");

    expect(platform.createGroup).not.toHaveBeenCalled();
    expect(mockGetCodexUsageSummary).not.toHaveBeenCalled();
    expect(mockGetCursorUsageSummary).toHaveBeenCalled();
    expect(platform.sendCard).toHaveBeenCalledWith(
      "cursor-chat",
      "Cursor Usage",
      expect.stringContaining("Individual used: $1012.52"),
      "blue",
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "cursor-chat",
      "Cursor Usage",
      expect.stringContaining("Pool remaining: $171417.76"),
      "blue",
    );
    expect(platform.setChatAvatar).toHaveBeenCalledWith(
      "cursor-chat",
      "cursor",
      "idle",
      { cursorUsage: expect.objectContaining({ displayMessage: "You've hit your usage limit" }) },
    );
  });

  it("shows weekly included and monthly team usage for a team Cursor account", async () => {
    const platform = mockPlatform("feishu");
    await recordSessionRegistry({
      chatId: "cursor-chat",
      sessionId: "sid-cursor",
      tool: "cursor",
      chatName: "cursor-session",
      running: false,
    });
    mockGetCursorUsageSummary.mockResolvedValue({
      accountKind: "team",
      current: {
        billingCycleStart: "1795257317802",
        billingCycleEnd: "1795862117802",
        planUsage: { totalPercentUsed: 1.17, autoPercentUsed: 1.17 },
        displayMessage: "You've used 1% of your included usage",
      },
      team: {
        billingCycleStart: "1793491200000",
        billingCycleEnd: "1796083200000",
        planUsage: { totalSpend: 12, limit: 4615, apiPercentUsed: 0, totalPercentUsed: 0.26 },
        spendLimitUsage: { individualUsed: 14, individualLimit: 3000, pooledUsed: "14", pooledLimit: "45050000", limitType: "team" },
      },
      onDemandChargedCents: 50066.45,
    });
    config.cursor.onDemandMonthlyBudget = 500;

    await handleCommand(platform, "/usage", "cursor-chat", "ou-user", Date.now(), "group");

    expect(platform.sendCard).toHaveBeenCalledWith(
      "cursor-chat",
      "Cursor Usage",
      expect.stringContaining("**本周 Included:**"),
      "blue",
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "cursor-chat",
      "Cursor Usage",
      expect.stringContaining("已用: 1.17%"),
      "blue",
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "cursor-chat",
      "Cursor Usage",
      expect.stringContaining("On demand used: $500.66 / $500.00"),
      "blue",
    );
  });

  it("keeps the busy avatar status when /usage runs for an active Cursor session", async () => {
    const platform = mockPlatform("feishu");
    await recordSessionRegistry({
      chatId: "cursor-chat",
      sessionId: "sid-cursor",
      tool: "cursor",
      chatName: "cursor-session",
      running: true,
    });
    activePrompts.set("sid-cursor", {
      controller: new AbortController(),
      stopped: false,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/usage", "cursor-chat", "ou-user", Date.now(), "group");

    expect(platform.setChatAvatar).toHaveBeenCalledWith(
      "cursor-chat",
      "cursor",
      "busy",
      { cursorUsage: expect.objectContaining({ displayMessage: "You've hit your usage limit" }) },
    );
  });

  it.each(["/new anti","/new antigravity"])("creates the same canonical Antigravity session with %s",async command=>{
    const platform=mockPlatform("feishu");
    _setAdapterForToolForTest("antigravity",mockAdapter("agy-alias-session"));
    await handleCommand(platform,command,"anti-alias-source","ou-user",Date.now(),"p2p");
    expect(platform.sendCard).toHaveBeenCalledWith("feishu-group","Antigravity CLI Session Ready",expect.any(String),"green");
    expect((await loadSessionRegistryForBinding())["feishu-group"]?.tool).toBe("antigravity");
  });

  it("advertises /usage in new Codex and Cursor session ready messages", async () => {
    const codexPlatform = mockPlatform("feishu");
    _setAdapterForToolForTest("codex", mockAdapter("sid-codex"));

    await handleCommand(codexPlatform, "/new codex", "feishu-p2p", "ou-user", Date.now(), "p2p");

    expect(codexPlatform.sendCard).toHaveBeenCalledWith(
      "feishu-group",
      "Codex Session Ready",
      expect.stringContaining("发送 **/usage** 查看 Codex 实际存在的 5h/7天用量窗口，以及查询/使用主动重置卡。"),
      "green",
    );

    const codexReadyCall = vi.mocked(codexPlatform.sendCard).mock.calls.find(
      ([chatId, title]) => chatId === "feishu-group" && title === "Codex Session Ready",
    );
    const modelHelpIndex = codexReadyCall?.[2].indexOf("/model") ?? -1;
    const fastHelpIndex = codexReadyCall?.[2].indexOf("/fast") ?? -1;
    expect(modelHelpIndex).toBeGreaterThanOrEqual(0);
    expect(fastHelpIndex).toBeGreaterThan(modelHelpIndex);

    const cursorPlatform = mockPlatform("feishu");
    _setAdapterForToolForTest("cursor", mockAdapter("sid-cursor"));

    await handleCommand(cursorPlatform, "/new cursor", "feishu-p2p-cursor", "ou-user", Date.now(), "p2p");

    const cursorReadyCall = vi.mocked(cursorPlatform.sendCard).mock.calls.find(
      ([chatId, title]) => chatId === "feishu-group" && title === "Cursor Session Ready",
    );
    expect(cursorReadyCall?.[2]).toContain("/usage");

    const claudePlatform = mockPlatform("feishu");
    await handleCommand(claudePlatform, "/new claude", "feishu-p2p-2", "ou-user", Date.now(), "p2p");

    const claudeReadyCall = vi.mocked(claudePlatform.sendCard).mock.calls.find(
      ([chatId, title]) => chatId === "feishu-group" && title === "Claude Code Session Ready",
    );
    expect(claudeReadyCall?.[2]).not.toContain("/usage");
  });

  it("handles /usage as DeepSeek balance in CCC Agent chats", async () => {
    const platform = mockPlatform("feishu");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      is_available: true,
      balance_infos: [{
        currency: "CNY",
        total_balance: "12.34",
        topped_up_balance: "10.00",
        granted_balance: "2.34",
      }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await recordSessionRegistry({
      chatId: "ccc-chat",
      sessionId: "sid-ccc",
      tool: "ccc",
      chatName: "ccc-session",
      running: false,
    });

    await handleCommand(platform, "/usage", "ccc-chat", "ou-user", Date.now(), "group");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.deepseek.com/user/balance",
      expect.objectContaining({ headers: { Authorization: "Bearer sk-test-ccc" } }),
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "ccc-chat",
      "CCC Usage",
      expect.stringContaining("总余额: 12.34"),
      "blue",
    );
  });

  it("does not query balance for a non-official CCC API endpoint", async () => {
    const platform = mockPlatform("feishu");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    config.ccc.DEEPSEEK_BASE_URL = "https://deepseek-proxy.example.com/v1";
    await recordSessionRegistry({
      chatId: "ccc-proxy-chat",
      sessionId: "sid-ccc-proxy",
      tool: "ccc",
      chatName: "ccc-proxy-session",
      running: false,
    });

    await handleCommand(platform, "/usage", "ccc-proxy-chat", "ou-user", Date.now(), "group");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(platform.sendCard).toHaveBeenCalledWith(
      "ccc-proxy-chat",
      "CCC Usage",
      expect.stringContaining("仅支持官方 DeepSeek API"),
      "blue",
    );
  });

  it("handles /usage as DeepSeek balance in DSH chats", async () => {
    const platform = mockPlatform("feishu");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      is_available: true,
      balance_infos: [{ currency: "CNY", total_balance: "8.88", topped_up_balance: "8.88", granted_balance: "0.00" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await recordSessionRegistry({
      chatId: "dsh-chat",
      sessionId: "dsh-session-1",
      tool: "dsh",
      chatName: "dsh-session",
      running: false,
    });

    await handleCommand(platform, "/usage", "dsh-chat", "ou-user", Date.now(), "group");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.deepseek.com/user/balance",
      expect.objectContaining({ headers: { Authorization: "Bearer sk-test-dsh" } }),
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "dsh-chat",
      "DeepSeek Harness Usage",
      expect.stringContaining("8.88"),
      "blue",
    );
    expect(mockGetCodexUsageSummary).not.toHaveBeenCalled();
  });

  it("renames only the display title and never changes the Feishu group name", async () => {
    const platform = mockPlatform("feishu");
    vi.mocked(platform.getChatInfo).mockResolvedValue({ name: "original-group-name", description: "Claude Session: sid-rename" });
    vi.mocked(platform.extractSessionInfo).mockReturnValue({ sessionId: "sid-rename", tool: "claude" });
    await recordSessionRegistry({
      chatId: "rename-chat",
      sessionId: "sid-rename",
      tool: "claude",
      chatType: "group",
      chatName: "original-group-name",
    });
    sessionInfoMap.set("rename-chat", {
      sessionId: "sid-rename",
      tool: "claude",
      turnCount: 0,
      lastContextTokens: 0,
      startTime: Date.now(),
    });

    await handleCommand(platform, "/rename Release checklist", "rename-chat", "ou-user", Date.now(), "group");

    expect(platform.updateChatInfo).not.toHaveBeenCalled();
    expect(platform.sendText).toHaveBeenCalledWith(
      "rename-chat",
      expect.stringContaining("Release checklist"),
    );
    const record = (await loadSessionRegistryForBinding())["rename-chat"];
    expect(record?.displayTitle).toBe("Release checklist");
    expect(record?.chatName).toBe("original-group-name");
  });

  it("does not query balance for a non-official DSH API endpoint", async () => {
    const platform = mockPlatform("feishu");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    config.dsh.baseUrl = "https://deepseek-proxy.example.com/v1";
    await recordSessionRegistry({
      chatId: "dsh-proxy-chat",
      sessionId: "dsh-session-proxy",
      tool: "dsh",
      chatName: "dsh-proxy-session",
      running: false,
    });

    await handleCommand(platform, "/usage", "dsh-proxy-chat", "ou-user", Date.now(), "group");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(platform.sendCard).toHaveBeenCalledWith(
      "dsh-proxy-chat",
      "DeepSeek Harness Usage",
      expect.stringContaining("api.deepseek.com"),
      "blue",
    );
  });

  it("reloads runtime config for the exact /reload command", async () => {
    const platform = mockPlatform("feishu");

    await handleCommand(platform, "/reload", "feishu-chat", "open-1", Date.now(), "group");

    expect(mockReloadRuntimeConfig).toHaveBeenCalledWith("chat-command");
    expect(platform.sendText).toHaveBeenCalledWith(
      "feishu-chat",
      expect.stringContaining("配置已重新加载"),
    );
    expect(platform.sendText).toHaveBeenCalledWith(
      "feishu-chat",
      expect.stringContaining("默认 Agent: Codex"),
    );
  });

  it("allows and advertises the /new ccc entry", async () => {
    const platform = mockPlatform("feishu");
    _setAdapterForToolForTest("ccc", mockAdapter("session-20260702-121530-a1b2c3"));

    await handleCommand(platform, "/new ccc", "feishu-p2p-ccc", "ou-user", Date.now(), "p2p");

    expect(platform.updateChatInfo).toHaveBeenCalledWith(
      "feishu-group",
      expect.any(String),
      "CCC Session: session-20260702-121530-a1b2c3",
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "feishu-group",
      "CCC Agent Session Ready",
      expect.stringContaining("CCC Agent"),
      "green",
    );

    const helpPlatform = mockPlatform("feishu");
    await handleCommand(helpPlatform, "hello", "feishu-group-help", "ou-user", Date.now(), "group");
    const helpCard = vi.mocked(helpPlatform.sendRawCard).mock.calls.at(-1)?.[1] as string;
    expect(helpCard).toContain("/new ccc");
    expect(helpCard).toContain("CCC Agent");
  });

  it("routes Antigravity /goal into one native goal turn rather than the managed loop", async () => {
    const platform = mockPlatform("feishu");
    platform.getChatInfo = vi.fn(async () => ({ name: "Anti", description: "Antigravity Session: 11111111-1111-4111-8111-111111111111" }));
    platform.extractSessionInfo = vi.fn(() => ({ sessionId: "11111111-1111-4111-8111-111111111111", tool: "antigravity" }));
    const prompt = vi.fn(async function* () { yield {type:"assistant" as const, blocks:[{type:"text" as const,text:"native done"}]}; });
    _setAdapterForToolForTest("antigravity", {...mockAdapter("11111111-1111-4111-8111-111111111111"), prompt});
    await recordSessionRegistry({chatId:"native-goal-chat",sessionId:"11111111-1111-4111-8111-111111111111",tool:"antigravity",chatName:"Anti",running:false});
    await handleCommand(platform,"/goal verify the release","native-goal-chat","ou-user",Date.now(),"group");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111",expect.stringContaining("/goal verify the release"),expect.any(String),expect.any(AbortSignal),expect.objectContaining({nativeGoal:{action:"start",objective:"verify the release"}}));
  });

  it.each(["/goal", "/goal pause", "/goal resume"])("does not invoke a model for Anti status or unimplemented control %s", async command => {
    const platform=mockPlatform("feishu"), sid="22222222-2222-4222-8222-222222222222";
    platform.extractSessionInfo=vi.fn(()=>({sessionId:sid,tool:"antigravity"}));
    const prompt=vi.fn(async function*(){yield {type:"assistant" as const,blocks:[]};});
    _setAdapterForToolForTest("antigravity",{...mockAdapter(sid),prompt});
    mockNativeGoals.read.mockReturnValue({id:"goal",objective:"ship tests",status:"complete",updatedAt:"2026-12-11T00:00:00Z"});
    await handleCommand(platform,command,"anti-control","ou-user",Date.now(),"group");
    expect(prompt).not.toHaveBeenCalled();
    expect(platform.sendText).toHaveBeenCalledWith("anti-control",expect.stringContaining(command==="/goal"?"complete":"尚未映射"));
  });
  it.each([false,true])("routes Anti cancel through the native turn or the live injection queue (busy=%s)",async busy=>{
    const platform=mockPlatform("feishu"),sid="33333333-3333-4333-8333-333333333333";
    platform.extractSessionInfo=vi.fn(()=>({sessionId:sid,tool:"antigravity"}));
    const prompt=vi.fn(async function*(){yield {type:"assistant" as const,blocks:[]};});
    _setAdapterForToolForTest("antigravity",{...mockAdapter(sid),prompt});
    mockNativeGoals.read.mockReturnValue({id:"goal",objective:"ship tests",status:"active",updatedAt:"2026-12-11T00:00:00Z"});
    if(busy)activePrompts.set(sid,{controller:new AbortController(),stopped:false,startTime:Date.now()});
    await handleCommand(platform,"/goal clear","anti-control","ou-user",Date.now(),"group");
    if(busy){
      expect(prompt).not.toHaveBeenCalled();expect(shiftInjection(sid)?.text).toMatch(/^Stop and cancel/);
      expect(mockNativeGoals.requestCancel).toHaveBeenCalledWith(sid);
      expect(platform.sendText).toHaveBeenCalledWith("anti-control",expect.stringContaining("收到原生取消标记"));
    }else expect(prompt).toHaveBeenCalledWith(sid,expect.any(String),expect.any(String),expect.any(AbortSignal),expect.objectContaining({nativeGoal:{action:"cancel"}}));
  });
  it("does not mark Anti cancelled when its injection queue is full",async()=>{
    const platform=mockPlatform("feishu"),sid="44444444-4444-4444-8444-444444444444";
    platform.extractSessionInfo=vi.fn(()=>({sessionId:sid,tool:"antigravity"}));
    mockNativeGoals.read.mockReturnValue({id:"goal",objective:"task",status:"active",updatedAt:"2026-12-11T00:00:00Z"});
    activePrompts.set(sid,{controller:new AbortController(),stopped:false,startTime:Date.now()});
    for(let n=0;n<100;n++)pushInjection(sid,{text:"pending",chatId:"anti-control",openId:"ou-user",msgTimestamp:Date.now(),chatType:"group"});
    await handleCommand(platform,"/goal clear","anti-control","ou-user",Date.now(),"group");
    expect(mockNativeGoals.requestCancel).not.toHaveBeenCalled();
    expect(platform.sendText).toHaveBeenCalledWith("anti-control",expect.stringContaining("队列已满"));
  });
  it("clears only acknowledged ended local records without a provider call",async()=>{
    const platform=mockPlatform("feishu"),sid="55555555-5555-4555-8555-555555555555";
    platform.extractSessionInfo=vi.fn(()=>({sessionId:sid,tool:"antigravity"}));
    mockNativeGoals.read.mockReturnValue({id:"goal",objective:"task",status:"cancelled",updatedAt:"2026-12-11T00:00:00Z"});
    await handleCommand(platform,"/goal clear","anti-control","ou-user",Date.now(),"group");
    expect(mockNativeGoals.clearEnded).toHaveBeenCalledWith(sid);
    expect(platform.sendText).toHaveBeenCalledWith("anti-control",expect.stringContaining("本地已结束"));
  });

  it.each(["claude", "cursor", "codex", "ccc", "dsh", "antigravity"])(
    "runs idle /then as one fresh %s turn without leaking the prefix",
    async (tool) => {
      const platform = mockPlatform("feishu"),
        sid = "then-" + tool;
      platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
      const prompt = vi.fn(async function* () {
        yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "done" }] };
      });
      _setAdapterForToolForTest(tool, { ...mockAdapter(sid), prompt });
      await handleCommand(platform, "/then Check CASE\nsecond line", "then-chat", "user", Date.now(), "group");
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1), { timeout: 10000 });
      await vi.waitFor(() => expect(thenQueue.pendingSessions()).toHaveLength(0), { timeout: 10000 });
      expect(prompt).toHaveBeenCalledWith(
        sid,
        expect.stringContaining("[User message]\nCheck CASE\nsecond line\n[/User message]"),
        expect.any(String),
        expect.any(AbortSignal),
        expect.any(Object),
      );
    },
  );

  it.each(["claude", "cursor", "codex", "ccc", "dsh", "antigravity"])(
    "keeps busy /then out of steering and normal queue for %s",
    async (tool) => {
      const platform = mockPlatform("feishu"),
        sid = "busy-then-" + tool;
      platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
      activePrompts.set(sid, { controller: new AbortController(), stopped: false, startTime: Date.now() });
      await handleCommand(platform, "/then follow up", "then-chat", "user", Date.now(), "group");
      expect(shiftInjection(sid)).toBeUndefined();
      expect(dequeueMessage(sid)).toBeUndefined();
      await handleCommand(platform, "/then", "then-chat", "user", Date.now(), "group");
      expect(platform.sendText).toHaveBeenCalledWith("then-chat", expect.stringContaining("1. follow up"));
    },
  );

  it.each(["feishu", "wechat"] as const)(
    "runs /then in an unbound %s private chat without creating a group",
    async (kind) => {
      const platform = mockPlatform(kind),
        sid = "private-" + kind;
      const prompt = vi.fn(async function* () {
        yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "done" }] };
      });
      _setAdapterForToolForTest("claude", { ...mockAdapter(sid), prompt });
      await handleCommand(platform, "/then hello", "private-" + kind, "user", Date.now(), "p2p");
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce(), { timeout: 10000 });
      expect(platform.createGroup).not.toHaveBeenCalled();
      expect(prompt.mock.calls[0][1]).toContain("[User message]\nhello\n[/User message]");
      await vi.waitFor(() => expect(thenQueue.pendingSessions()).toHaveLength(0), { timeout: 10000 });
    },
  );

  it.each(["claude", "cursor", "codex", "ccc", "dsh", "antigravity"])(
    "waits for a real %s turn to settle then runs three tasks in order",
    async (tool) => {
      const platform = mockPlatform("feishu"),
        sid = "fifo-" + tool,
        chat = "fifo-chat-" + tool;
      platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
      const messages: string[] = [];
      let finish!: () => void,
        active = 0,
        peak = 0;
      const prompt = async function* (_sid: string, text: string) {
        active++;
        peak = Math.max(peak, active);
        messages.push(text.split("[User message]\n").at(-1)!.split("\n[/User message]")[0]);
        if (messages.length === 1) await new Promise<void>((resolve) => (finish = resolve));
        yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "ok" }] };
        active--;
      };
      _setAdapterForToolForTest(tool, { ...mockAdapter(sid), prompt });
      const original = handleCommand(platform, "initial", chat, "user", Date.now(), "group");
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { timeout: 10000 });
      await Promise.all(
        ["one", "two", "three"].map((x) =>
          handleCommand(platform, "/then " + x, chat, "user", Date.now(), "group"),
        ),
      );
      expect(messages).toEqual(["initial"]);
      expect(shiftInjection(sid)).toBeUndefined();
      finish();
      await original;
      await vi.waitFor(() => expect(thenQueue.pendingSessions()).toHaveLength(0), { timeout: 10000 });
      expect(messages).toEqual(["initial", "one", "two", "three"]);
      expect(peak).toBe(1);
    },
  );

  it.each(["codex", "antigravity"])(
    "does not mistake a blocked native %s Goal for successful task completion",
    async (tool) => {
      const platform = mockPlatform("feishu"),
        sid = "goal-wait-" + tool,
        chat = "goal-wait-chat";
      platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
      let finish!: () => void;
      const calls: string[] = [];
      const prompt: ToolAdapter["prompt"] = async function* (_sid, text, _cwd, _signal, options) {
        calls.push(text);
        if (calls.length === 1) {
          await new Promise<void>((resolve) => (finish = resolve));
          options?.onGoalStatus?.("blocked");
        } else if (calls.length === 2) options?.onGoalStatus?.("complete");
        yield { type: "assistant", blocks: [{ type: "text", text: "done" }] };
      };
      _setAdapterForToolForTest(tool, { ...mockAdapter(sid), prompt });
      const original = handleCommand(platform, "/goal ship", chat, "user", Date.now(), "group");
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { timeout: 10000 });
      await handleCommand(platform, "/then report", chat, "user", Date.now(), "group");
      finish();
      await original;
      expect(calls).toHaveLength(1);
      await handleCommand(platform, "/then resume", chat, "user", Date.now(), "group");
      expect(calls).toHaveLength(1);
      await handleCommand(platform, "/goal finish", chat, "user", Date.now(), "group");
      await vi.waitFor(() => expect(calls).toHaveLength(3), { timeout: 10000 });
      expect(calls[2]).toContain("[User message]\nreport\n[/User message]");
      await vi.waitFor(() => expect(thenQueue.pendingSessions()).toHaveLength(0), { timeout: 10000 });
    },
  );

  it("never releases a follow-up between managed Goal rounds", async () => {
    const platform = mockPlatform("feishu"),
      sid = "managed-s",
      chat = "managed-chat",
      tool = "ccc";
    platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
    let release!: () => void;
    const calls: string[] = [];
    _setAdapterForToolForTest(tool, {
      ...mockAdapter(sid),
      prompt: async function* (_id, text) {
        calls.push(text);
        if (calls.length === 1) await new Promise<void>((resolve) => (release = resolve));
        const answer =
          calls.length === 1
            ? "evidence1\n[[GOAL:continue]]"
            : calls.length === 2
              ? "evidence2\n[[GOAL:complete]]"
              : "ok";
        yield { type: "assistant", blocks: [{ type: "text", text: answer }] };
      },
    });
    const work = handleCommand(platform, "/goal objective", chat, "user", Date.now(), "group");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"), { timeout: 10000 });
    await handleCommand(platform, "/then follow up", chat, "user", Date.now(), "group");
    release();
    await work;
    expect(managedGoals.read(sid, tool)?.status).toBe("complete");
    await vi.waitFor(() => expect(thenQueue.pendingSessions()).toHaveLength(0), { timeout: 10000 });
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("objective");
    expect(calls[2]).toContain("[User message]\nfollow up\n[/User message]");
  });

  it("pauses /then on /stop and leaves it intact when /cancel clears ordinary input", async () => {
    const platform = mockPlatform("feishu"),
      sid = "stop-s",
      chat = "stop-chat";
    platform.extractSessionInfo = vi.fn(() => ({ sessionId: sid, tool: "antigravity" }));
    activePrompts.set(sid, { controller: new AbortController(), stopped: false, startTime: Date.now() });
    for (const input of ["/then hold this", "/cancel", "/stop", "/then"])
      await handleCommand(platform, input, chat, "user", Date.now(), "group");
    const text = vi.mocked(platform.sendText).mock.calls.at(-1)?.[1];
    expect(text).toContain("暂停");
    expect(text).toContain("hold this");
  });

  it("pauses after an ordinary turn fails and does not replay a follow-up as a bot command", async () => {
    const platform = mockPlatform("feishu"),
      sid = "failed-s",
      chat = "failed-chat",
      tool = "claude";
    platform.extractSessionInfo = vi.fn(() => ({ sessionId: sid, tool }));
    let release!: () => void;
    const calls: string[] = [];
    _setAdapterForToolForTest(tool, {
      ...mockAdapter(sid),
      prompt: async function* (_sid, text) {
        calls.push(text);
        if (calls.length === 1) {
          await new Promise<void>((resolve) => (release = resolve));
          throw new Error("expected provider failure");
        }
        yield { type: "assistant", blocks: [{ type: "text", text: "ok" }] };
      },
    });
    const send = (text: string) => handleCommand(platform, text, chat, "user", Date.now(), "group");
    const original = send("initial");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"), { timeout: 10000 });
    await send("/then /new codex");
    release();
    await original;
    expect(calls).toHaveLength(1);
    await send("/then");
    expect(vi.mocked(platform.sendText).mock.calls.at(-1)?.[1]).toContain("暂停");
    await send("/then resume");
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 10000 });
    expect(calls[1]).toContain("[User message]\n/new codex\n[/User message]");
    expect(platform.createGroup).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(thenQueue.pendingSessions()).toHaveLength(0), { timeout: 10000 });
  });

  it("shows Antigravity configuration instead of Claude for an unbound /model query", async () => {
    const previous = { ...config.antigravity };
    try {
      config.claude.defaultAgent = config.cursor.defaultAgent = config.codex.defaultAgent = config.ccc.defaultAgent = config.dsh.defaultAgent = false;
      config.antigravity.enabled = true;
      config.antigravity.defaultAgent = true;
      config.antigravity.model = "gemini-4-neon";
      const platform = mockPlatform("wechat");
      await handleCommand(platform, "/model", "anti-unbound", "ou-user", Date.now(), "p2p");
      expect(platform.sendText).toHaveBeenCalledWith("anti-unbound", expect.stringContaining("当前模型 (antigravity): gemini-4-neon"));
    } finally {
      Object.assign(config.antigravity, previous);
    }
  });

  it("shows the CCC model list when CCC Agent is the unbound default", async () => {
    const platform = mockPlatform("feishu");
    config.claude.defaultAgent = false;
    config.cursor.defaultAgent = false;
    config.codex.defaultAgent = false;
    config.ccc.defaultAgent = true;

    await handleCommand(platform, "/model", "feishu-p2p-ccc-model", "ou-user", Date.now(), "p2p");

    const card = vi.mocked(platform.sendRawCard).mock.calls.at(-1)?.[1] as string;
    expect(card).toContain("deepseek-v4-pro");
    expect(card).toContain("deepseek-v4-flash");
  });

  describe("/compact command", () => {
    it("asks to create a session when the chat is unbound", async () => {
      const platform = mockPlatform("feishu");
      await handleCommand(platform, "/compact", "unbound-compact", "user", Date.now(), "group");
      expect(platform.sendText).toHaveBeenCalledWith(
        "unbound-compact",
        expect.stringContaining("当前没有绑定会话"),
      );
    });

    it("refuses /compact while the bound session is busy instead of injecting or queuing", async () => {
      const platform = mockPlatform("feishu");
      const sid = "busy-compact-sid";
      platform.extractSessionInfo = vi.fn(() => ({ tool: "antigravity", sessionId: sid }));
      activePrompts.set(sid, { controller: new AbortController(), stopped: false, startTime: Date.now() });

      await handleCommand(platform, "/compact", "busy-compact-chat", "user", Date.now(), "group");
      expect(shiftInjection(sid)).toBeUndefined();
      expect(dequeueMessage(sid)).toBeUndefined();
      expect(platform.sendText).toHaveBeenCalledWith(
        "busy-compact-chat",
        expect.stringContaining("正在执行"),
      );
    });

    it.each([
      ["antigravity", "/compact 保留排查结论", "保留排查结论"],
      ["claude", "/compact 保留 API 变更", "保留 API 变更"],
      ["ccc", "/compact 保留上下文", "保留上下文"],
      ["codex", "/compact", ""],
    ])("dispatches manual /compact for %s without IM skill wrapper", async (tool, input, expectedInstructions) => {
      const platform = mockPlatform("feishu");
      const sid = "compact-" + tool;
      platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
      const prompt = vi.fn(async function* (
        _sessionId: string,
        _userText: string,
        _cwd: string,
        _signal?: AbortSignal,
        _options?: Record<string, unknown>,
      ) {
        yield { type: "system" as const, blocks: [{ type: "compact_boundary" as const, trigger: "manual" as const, pre_tokens: 1000, post_tokens: 300 }] };
        yield { type: "assistant" as const, blocks: [{ type: "text" as const, text: "已完成手动上下文压缩。" }], isFinalResponse: true };
      });
      _setAdapterForToolForTest(tool, { ...mockAdapter(sid), prompt });

      await handleCommand(platform, input, "compact-chat-" + tool, "user", Date.now(), "group");
      expect(prompt).toHaveBeenCalledTimes(1);
      const [, wireText, , , promptOpts] = prompt.mock.calls[0]!;
      expect(wireText).not.toContain("[ChatCCC IM skill:");
      expect(wireText).not.toContain("[User message]");
      expect(wireText).toBe(expectedInstructions ? `/compact ${expectedInstructions}` : "/compact");
      expect(promptOpts).toEqual(expect.objectContaining({
        manualCompact: { instructions: expectedInstructions },
        drainInput: undefined,
      }));
    });

    it("rejects /compact with custom instructions on Codex before calling adapter", async () => {
      const platform = mockPlatform("feishu");
      const sid = "compact-codex-args";
      platform.extractSessionInfo = vi.fn(() => ({ tool: "codex", sessionId: sid }));
      const prompt = vi.fn();
      _setAdapterForToolForTest("codex", { ...mockAdapter(sid), prompt });

      await handleCommand(platform, "/compact 只保留测试", "compact-codex-chat", "user", Date.now(), "group");
      expect(prompt).not.toHaveBeenCalled();
      expect(platform.sendText).toHaveBeenCalledWith(
        "compact-codex-chat",
        expect.stringContaining("不支持附带自定义压缩说明"),
      );
    });

    it.each(["cursor", "dsh"])("returns explicit unsupported notice for %s", async (tool) => {
      const platform = mockPlatform("feishu");
      const sid = "compact-unsupported-" + tool;
      platform.extractSessionInfo = vi.fn(() => ({ tool, sessionId: sid }));
      const prompt = vi.fn();
      _setAdapterForToolForTest(tool, { ...mockAdapter(sid), prompt });

      await handleCommand(platform, "/compact", "compact-unsupported-chat", "user", Date.now(), "group");
      expect(prompt).not.toHaveBeenCalled();
      expect(platform.sendText).toHaveBeenCalledWith(
        "compact-unsupported-chat",
        expect.stringContaining("暂不支持手动 /compact"),
      );
    });
  });
});
