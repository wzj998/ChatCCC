import { resolve } from "node:path";

import { sessionPrefixForTool, toolDisplayName, ts } from "./config.ts";
import { setDefaultCwd } from "./config.ts";
import type { PlatformAdapter } from "./platform-adapter.ts";
import {
  clearSessionEffortOverride,
  clearSessionModelOverride,
  getEffectiveFastModeForTool,
  initClaudeSession,
  recordSessionRegistry,
  resumeAndPrompt,
  saveSessionTool,
  saveSessionPresentation,
} from "./session.ts";
import { bindChatToSession } from "./session-chat-binding.ts";
import { sessionChatName, sessionDisplayTitleFromPrompt } from "./session-name.ts";

export interface DelegateAgentTaskInput {
  platform: PlatformAdapter;
  tool: string;
  cwd: string;
  promptText: string;
  model?: string;
  effort?: string;
  backgroundPrompt?: boolean;
  openIds: string[];
  chatNamePrefix?: string;
  msgTimestamp?: number;
  traceId?: string;
}

export interface DelegateAgentTaskResult {
  chatId: string;
  sessionId: string;
  tool: string;
  cwd: string;
  model?: string;
  effort?: string;
}

export async function delegateAgentTask(input: DelegateAgentTaskInput): Promise<DelegateAgentTaskResult> {
  const cwd = resolve(input.cwd);
  const toolLabel = toolDisplayName(input.tool);
  const hasPrompt = input.promptText.trim().length > 0;
  const model = input.model?.trim() || undefined;
  const effort = input.effort?.trim().toLowerCase() || undefined;
  const init = await initClaudeSession(
    input.tool,
    cwd,
    undefined,
    model || effort ? { model, effort } : undefined,
  );
  const sessionId = init.sessionId;
  const chatNamePrefix = input.chatNamePrefix?.trim() || (hasPrompt ? input.promptText.slice(0, 10) : "新会话");
  const chatName = sessionChatName(chatNamePrefix, cwd);
  const displayTitle = hasPrompt ? sessionDisplayTitleFromPrompt(input.promptText) : "新会话";

  let chatId: string;
  try {
    chatId = await input.platform.createGroup(chatName, input.openIds);
    await input.platform.updateChatInfo(chatId, chatName, `${sessionPrefixForTool(input.tool)} ${sessionId}`);
    await setDefaultCwd(cwd, chatId);
    bindChatToSession(sessionId, chatId);
    await recordSessionRegistry({
      chatId,
      sessionId,
      tool: input.tool,
      chatType: "group",
      lastCwd: cwd,
      chatName,
      displayTitle,
      turnCount: 0,
      startTime: Date.now(),
      running: false,
    });
    await saveSessionTool(sessionId, input.tool, chatName);
    await saveSessionPresentation(sessionId, { displayTitle });
  } catch (err) {
    if (model) clearSessionModelOverride(sessionId);
    if (effort) clearSessionEffortOverride(sessionId);
    console.error(`[${ts()}] [AGENT-DELEGATE-TASK] create group failed: ${(err as Error).message}`);
    throw err;
  }

  const detailLines = [
    `**Session ID:** ${sessionId}`,
    `**工作目录:** \`${cwd}\``,
    ...(model ? [`**模型:** \`${model}\``] : []),
    ...(effort ? [`**Effort:** \`${effort}\``] : []),
  ];

  await input.platform.sendCard(
    chatId,
    `${toolLabel} Session Ready`,
    `已创建 **${toolLabel}** 会话群。\n\n` +
      `${detailLines.join("\n")}\n\n` +
      (hasPrompt
        ? `下面会自动把任务作为第一句话发送给 ${toolLabel}。`
        : `直接在这里发消息即可与 ${toolLabel} 对话。`),
    "green",
  ).catch(() => {});
  const fastMode = getEffectiveFastModeForTool(input.tool, sessionId);
  const avatarUpdate = fastMode
    ? input.platform.setChatAvatar(chatId, input.tool, "new", { fastMode: true })
    : input.platform.setChatAvatar(chatId, input.tool, "new");
  avatarUpdate.catch(() => {});

  if (hasPrompt) {
    const turn = resumeAndPrompt(
      sessionId,
      input.promptText,
      input.platform,
      chatId,
      input.msgTimestamp ?? Date.now(),
      input.tool,
      input.traceId,
      input.openIds?.[0],
    );
    if (input.backgroundPrompt) {
      void turn.catch(() => input.platform.sendText(chatId, "首条任务启动失败，请在此群重试。").catch(() => {}));
    } else {
      await turn;
    }
  }

  const overrideSummary = [
    ...(model ? [`model=${model}`] : []),
    ...(effort ? [`effort=${effort}`] : []),
  ].join(" ");
  console.log(
    `[${ts()}] [AGENT-DELEGATE-TASK] created ${toolLabel} session=${sessionId} chat=${chatId} cwd=${cwd}${overrideSummary ? ` ${overrideSummary}` : ""}`,
  );
  return {
    chatId,
    sessionId,
    tool: input.tool,
    cwd,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}
