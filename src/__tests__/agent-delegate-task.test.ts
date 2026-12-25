import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformAdapter } from "../platform-adapter.ts";

const mocks = vi.hoisted(() => ({
  setDefaultCwd: vi.fn(async () => {}),
  bindChatToSession: vi.fn(),
  initClaudeSession: vi.fn(),
  resumeAndPrompt: vi.fn(),
  recordSessionRegistry: vi.fn(async () => {}),
  saveSessionTool: vi.fn(async () => {}),
  saveSessionPresentation: vi.fn(async () => {}),
  getEffectiveFastModeForTool: vi.fn(() => false),
  clearSessionModelOverride: vi.fn(),
  clearSessionEffortOverride: vi.fn(),
}));

vi.mock("../config.ts", async () => {
  const actual = await vi.importActual<typeof import("../config.ts")>("../config.ts");
  return {
    ...actual,
    setDefaultCwd: mocks.setDefaultCwd,
  };
});

vi.mock("../session-chat-binding.ts", () => ({
  bindChatToSession: mocks.bindChatToSession,
}));

vi.mock("../session.ts", () => ({
  initClaudeSession: mocks.initClaudeSession,
  resumeAndPrompt: mocks.resumeAndPrompt,
  recordSessionRegistry: mocks.recordSessionRegistry,
  saveSessionTool: mocks.saveSessionTool,
  saveSessionPresentation: mocks.saveSessionPresentation,
  getEffectiveFastModeForTool: mocks.getEffectiveFastModeForTool,
  clearSessionModelOverride: mocks.clearSessionModelOverride,
  clearSessionEffortOverride: mocks.clearSessionEffortOverride,
}));

import { delegateAgentTask } from "../agent-delegate-task.ts";

function createPlatform(): PlatformAdapter {
  return {
    kind: "feishu",
    sendText: vi.fn(async () => true),
    sendCard: vi.fn(async () => true),
    sendRawCard: vi.fn(async () => true),
    createGroup: vi.fn(async () => "oc_new_group"),
    updateChatInfo: vi.fn(async () => {}),
    getChatInfo: vi.fn(async () => ({ name: "chat", description: "" })),
    disbandChat: vi.fn(async () => {}),
    setChatAvatar: vi.fn(async () => {}),
    extractSessionInfo: vi.fn(() => null),
    cardCreate: vi.fn(async () => "card-id"),
    cardSend: vi.fn(async () => "msg-id"),
    cardUpdate: vi.fn(async () => {}),
  };
}

describe("delegateAgentTask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initClaudeSession.mockResolvedValue({
      sessionId: "sid-opus",
      cwd: "F:\\repo",
    });
    mocks.resumeAndPrompt.mockResolvedValue("done");
  });

  it("initializes session with requested model and effort and immediately starts the prompt", async () => {
    const platform = createPlatform();

    const result = await delegateAgentTask({
      platform,
      tool: "antigravity",
      cwd: "F:\\repo",
      model: " claude-opus-5-5 ",
      effort: "HIGH",
      promptText: "从头创建模型",
      openIds: ["ou-user"],
    });

    expect(mocks.initClaudeSession).toHaveBeenCalledWith(
      "antigravity",
      expect.stringContaining("repo"),
      undefined,
      { model: "claude-opus-5-5", effort: "high" },
    );
    expect(platform.sendCard).toHaveBeenCalledWith(
      "oc_new_group",
      expect.stringContaining("Session Ready"),
      expect.stringMatching(/\*\*模型:\*\* `claude-opus-5-5`[\s\S]*\*\*Effort:\*\* `high`/),
      "green",
    );
    expect(mocks.resumeAndPrompt).toHaveBeenCalledWith(
      "sid-opus",
      "从头创建模型",
      platform,
      "oc_new_group",
      expect.any(Number),
      "antigravity",
      undefined,
      "ou-user",
    );
    expect(result).toMatchObject({
      chatId: "oc_new_group",
      sessionId: "sid-opus",
      tool: "antigravity",
      model: "claude-opus-5-5",
      effort: "high",
    });
  });

  it("clears session overrides if group creation fails", async () => {
    const platform = createPlatform();
    vi.mocked(platform.createGroup).mockRejectedValueOnce(new Error("feishu createGroup failed"));

    await expect(delegateAgentTask({
      platform,
      tool: "antigravity",
      cwd: "F:\\repo",
      model: "claude-opus-5-5",
      effort: "high",
      promptText: "从头创建模型",
      openIds: ["ou-user"],
    })).rejects.toThrow("feishu createGroup failed");

    expect(mocks.clearSessionModelOverride).toHaveBeenCalledWith("sid-opus");
    expect(mocks.clearSessionEffortOverride).toHaveBeenCalledWith("sid-opus");
    expect(mocks.resumeAndPrompt).not.toHaveBeenCalled();
  });
});
