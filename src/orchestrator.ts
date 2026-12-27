/**
 * orchestrator.ts — 平台无关的消息命令处理
 *
 * Phase 1: 从 index.ts 抽出 handleCommand 及辅助函数。
 * 所有 IM 平台操作通过 PlatformAdapter 接口注入，不直接依赖 feishu-platform.ts。
 */

import { execSync, spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { config as deepCccConfig } from "../deepccc-agent/src/config.ts";
import { withGitCoAuthor } from "../deepccc-agent/src/file-tools.ts";
import { parseCompactCommand } from "./adapters/adapter-interface.ts";
import { createCodexAdapter, parseCodexGoalCommand } from "./adapters/codex-adapter.ts";
import { antigravityGoals, ANTIGRAVITY_CANCEL_GOAL, describeAntigravityGoal } from "./antigravity-goal.ts";
import { parseThen } from "./then-queue.ts";
import { isManagedGoalTool } from "./managed-goal.ts";
import { getAntigravityUsageSummary, formatAntigravityUsage } from "./antigravity-usage.ts";
import { readStreamState } from "./stream-state.ts";

import { executeWorktree, parseWorktree, sessionDirectory, switchingWorktree } from "./worktree-service.ts";
import { AGENT_TOOLS, isAgentTool } from "./agent-tool.ts";
import { describePerson, parseNewPerson, parsePosition, type Position } from "./agent-team/person.ts";
import { makeTraceId, logTrace } from "./trace.ts";
import { appendStartupTrace, exitWithStartupTrace } from "./shared.ts";
import {
  CLAUDE_EFFORT,
  CLAUDE_MODEL,
  CLAUDE_SUBAGENT_MODEL,
  CONFIG_FILE,
  GIT_TIMEOUT_MS,
  PROJECT_ROOT,
  anthropicConfigDisplay,
  config,
  fileLog,
  getAllEffortsForTool,
  getAllModelsForTool,
  getDefaultEffortForTool,
  getDefaultCwd,
  LOG_DIR,
  USER_DATA_DIR,
  setDefaultCwd,
  getRecentDirs,
  addRecentDir,
  resolveDefaultAgentTool,
  sessionPrefixForTool,
  toolDisplayName,
  ts,
  type AgentTool,
} from "./config.ts";
import {
  buildHelpCard,
  buildEffortCard,
  buildFastModeCard,
  buildModelCard,
  buildStatusCard,
  buildCdContent,
  buildCdCard,
  buildSessionsCard,
  buildQueuedCard,
  buildQueueFullCard,
  buildInjectionQueuedCard,
  buildInjectionQueueFullCard,
  buildCodexUsageCard,
} from "./cards.ts";
import {
  formatGitResult,
  gitResultHeaderTemplate,
  runGitCommand,
} from "./git-command.ts";
import {
  clearSessionModelOverride,
  clearSessionEffortOverride,
  thenQueue, managedGoals, pauseThen, settleThenGoal,
  getSessionStatus,
  getAllSessionsStatus,
  initClaudeSession,
  lastMsgTimestamps,
  resumeAndPrompt,
  runAgentSession,
  sessionInfoMap,
  setSessionModelOverride,
  setSessionEffortOverride,
  switchChatBinding,
  recordSessionRegistry,
  getAdapterForTool,
  getEffectiveModelForTool,
  getEffectiveEffortForTool,
  getEffectiveFastModeForTool,
  createSessionAvatarGuard,
  setSessionFastModeOverride,
  stopSession,
  loadSessionRegistryForBinding,
  removeSessionRegistryRecord,
  saveSessionTool,
  saveSessionPresentation,
  recordChatPlatform,
  type SessionsListEntry,
} from "./session.ts";
import {
  bindChatToSession,
  unbindChatFromSession,
  isSessionRunning,
  displayCards,
  recordLastActiveChat,
  enqueueMessage,
  cancelQueuedMessage,
  pushInjection,
  clearInjections,
  getSessionDrainSnapshot,
} from "./session-chat-binding.ts";
import { getCodexUsageSummary, getTenantAccessToken, sendPostMessage } from "./feishu-platform.ts";
import { asCursorUsageReport, getCursorUsageSummary, type CursorUsageReport, type CursorUsageSummary } from "./cursor-usage.ts";
import { getChatGptSubscriptionStatus, type ChatGptSubscriptionResult } from "./chatgpt-subscription.ts";
import { applySharedPrefix } from "./shared-prefix.ts";
import {
  cwdDisplayName,
  normalizeSessionDisplayTitle,
  sessionChatName,
  sessionDisplayTitleFromPrompt,
} from "./session-name.ts";
import { reloadRuntimeConfig } from "./runtime-reload.ts";
import { acquireUpdateCommandGuard } from "./update-command-guard.ts";
import {
  createInternalRestartEnv,
  INTERNAL_RESTART_ENV_VAR,
  INTERNAL_RESTART_READY_MESSAGE,
} from "./startup-lifecycle.ts";
import { resolveChatCccRuntimeSpawnSpec } from "./runtime-entry.ts";
import {
  SELF_UPDATE_ERROR_ENV_VAR,
  SELF_UPDATE_RESULT_ENV_VAR,
  spawnSelfUpdateHelper,
  waitForSelfUpdateHelperReady,
} from "./self-update.ts";
import { CRASH_RECOVERY_ENV_VAR } from "./crash-guardian.ts";
import { engineManager } from "./engines/engine-specs.ts";
import {
  beginSafeMaintenanceTrackedWork,
  isSafeMaintenanceAdmissionClosed,
  safeMaintenanceCoordinator,
  type SafeMaintenanceRequester,
} from "./safe-maintenance.ts";
export { type PlatformAdapter } from "./platform-adapter.ts";
import type { ChatAvatarUsageHints, PlatformAdapter } from "./platform-adapter.ts";
import type { CodexUsageSummary } from "./feishu-api.ts";
import {
  feishuP2pContactStore,
  isValidFeishuOpenId,
} from "./agent-team/repositories/feishu-p2p-contact-store.ts";

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

/** 模型模糊匹配：精确匹配优先，否则找子串匹配（模型名越短越优先） */
function findModelMatch(input: string, models: string[]): string | null {
  if (models.length === 0) return null;
  const inputLower = input.toLowerCase();
  // 1) 精确匹配（忽略大小写）
  for (const m of models) {
    if (m.toLowerCase() === inputLower) return m;
  }
  // 2) 子串匹配：模型全名包含输入，按模型名长度升序（越短越优先）
  const candidates = models
    .filter(m => m.toLowerCase().includes(inputLower))
    .sort((a, b) => a.length - b.length);
  return candidates[0] ?? null;
}

function formatCodexUsageSummary(usage: CodexUsageSummary, chatGptSubscription: ChatGptSubscriptionResult | null = null): string {
  const progressBar = (usedPercent: number) => {
    const width = 20;
    const usedBlocks = Math.max(0, Math.min(width, Math.round((usedPercent / 100) * width)));
    return `[${"█".repeat(usedBlocks)}${"░".repeat(width - usedBlocks)}]`;
  };

  const formatDuration = (seconds: number | null) => {
    if (seconds === null) return "";
    if (seconds <= 0) return "（已到重置时间）";
    const totalMinutes = Math.max(1, Math.floor(seconds / 60));
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    const parts: string[] = [];
    if (days > 0) parts.push(`${days}天`);
    if (hours > 0) parts.push(`${hours}小时`);
    if (minutes > 0 || parts.length === 0) parts.push(`${minutes}分钟`);
    return `（约 ${parts.join("")}后）`;
  };

  const formatResetTime = (balance: NonNullable<CodexUsageSummary["fiveHour"]>) => {
    if (balance.resetAtEpochSeconds === null) return "暂无数据";
    const date = new Date(balance.resetAtEpochSeconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    const absolute = [
      date.getFullYear(),
      "-",
      pad(date.getMonth() + 1),
      "-",
      pad(date.getDate()),
      " ",
      pad(date.getHours()),
      ":",
      pad(date.getMinutes()),
    ].join("");
    return `${absolute}${formatDuration(balance.resetAfterSeconds)}`;
  };

  const formatWindow = (label: string, balance: CodexUsageSummary["fiveHour"] | null) => {
    if (!balance) return `**${label}:** 暂无数据`;
    return [
      `**${label}:** 已用 ${balance.usedPercent}%，剩余 ${balance.remainingPercent}%，重置: ${formatResetTime(balance)}`,
      progressBar(balance.usedPercent),
    ].join("\n");
  };

  const formatResetCredits = () => {
    const formatDateTime = (value: string) => {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) return value;
      const pad = (part: number) => String(part).padStart(2, "0");
      return [
        date.getFullYear(),
        "-",
        pad(date.getMonth() + 1),
        "-",
        pad(date.getDate()),
        " ",
        pad(date.getHours()),
        ":",
        pad(date.getMinutes()),
        ":",
        pad(date.getSeconds()),
      ].join("");
    };
    const failureReason = () => {
      const raw = usage.rateLimitResetCreditsError?.replace(/\s+/g, " ").trim();
      if (!raw) return "OpenAI 未返回主动重置数据";
      if (/HTTP 429/i.test(raw)) return "OpenAI 返回 HTTP 429（请求受限）";
      if (/HTTP 404/i.test(raw)) return "OpenAI 返回 HTTP 404（接口暂不可用）";
      return raw.length > 180 ? `${raw.slice(0, 180)}...` : raw;
    };
    const source = usage.rateLimitResetCreditsSource ?? "live";
    if (source === "unavailable") {
      return [
        `**主动重置:** 本次查询失败（${failureReason()}）`,
        "- 没有可用的历史缓存结果",
      ].join("\n");
    }
    if (source === "cache") {
      const lines = [
        `**主动重置:** 本次查询失败（${failureReason()}）`,
        `**上次缓存结果:** 剩余 ${usage.rateLimitResetCreditsAvailable ?? 0} 次`,
      ];
      if (usage.rateLimitResetCreditsQueriedAt) {
        lines.push(`- 查询时间: ${formatDateTime(usage.rateLimitResetCreditsQueriedAt)}`);
      }
      if (usage.rateLimitResetCreditsLocallyAdjusted) {
        lines.push("- 状态: 本地推算，待下次查询确认");
      }
      const credits = usage.rateLimitResetCredits ?? [];
      if (credits.length > 0) {
        lines.push("**缓存中的过期时间:**");
        for (const credit of credits) lines.push(`- ${formatDateTime(credit.expiresAt)}`);
      }
      return lines.join("\n");
    }
    if (usage.rateLimitResetCreditsAvailable === null) return "**主动重置:** 暂无数据";
    const lines = [`**主动重置:** 剩余 ${usage.rateLimitResetCreditsAvailable} 次`];
    const credits = usage.rateLimitResetCredits ?? [];
    if (credits.length > 0) {
      lines.push("**过期时间:**");
      for (const credit of credits) {
        lines.push(`- ${formatDateTime(credit.expiresAt)}`);
      }
    }
    return lines.join("\n");
  };

  const formatSubscriptionFailureReason = (result: ChatGptSubscriptionResult) => {
    const port = result.chromeCdp.port;
    switch (result.code) {
      case "chrome_cdp_unreachable":
        return `Chrome CDP 端口 ${port} 不可访问。请确认常驻 Chrome 已启动，或重启 ChatCCC。`;
      case "chrome_cdp_occupied":
        return `${port} 端口可访问，但不是健康的 Chrome CDP。请释放该端口或修改 chromeDevtools.port。`;
      case "chatgpt_page_missing":
        return `没有可用的 ChatGPT 页面。请在 ${port} 端口对应的 Chrome 浏览器中打开 https://chatgpt.com/ 并登录。`;
      case "chatgpt_session_missing":
        return `请在 ${port} 端口对应的 Chrome 浏览器中登录 ChatGPT。`;
      case "chatgpt_subscription_failed":
        return "ChatGPT 订阅接口探测失败。可能是页面未加载完成、ChatGPT 接口变更或网络异常。";
      case "chrome_cdp_disabled":
        return "";
      case "ok":
        return "";
    }
  };

  const formatChatGptSubscriptionFailure = () => {
    if (!chatGptSubscription || chatGptSubscription.ok || !chatGptSubscription.chromeCdp.enabled) return "";
    const lines = [
      "**ChatGPT 订阅查询失败:**",
      `- 原因: ${formatSubscriptionFailureReason(chatGptSubscription) || "暂无数据"}`,
    ];
    const detail = chatGptSubscription.reason?.replace(/\s+/g, " ").trim();
    if (detail) {
      lines.push(`- 详情: ${detail.length > 240 ? `${detail.slice(0, 240)}...` : detail}`);
    }
    return lines.join("\n");
  };

  const formatChatGptSubscription = () => {
    if (!chatGptSubscription?.ok || !chatGptSubscription.subscription) return "";
    const subscription = chatGptSubscription.subscription;
    const pad = (value: number) => String(value).padStart(2, "0");
    const formatExpiresAt = (value: string | null) => {
      if (!value) return "暂无数据";
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) return value;
      return [
        date.getFullYear(),
        "-",
        pad(date.getMonth() + 1),
        "-",
        pad(date.getDate()),
        " ",
        pad(date.getHours()),
        ":",
        pad(date.getMinutes()),
      ].join("");
    };
    const remaining = typeof subscription.remainingDays === "number"
      ? `（剩余 ${subscription.remainingDays} 天）`
      : "";
    return [
      "**ChatGPT 订阅:**",
      `- 套餐: ${subscription.plan ?? "暂无数据"}`,
      `- 到期: ${formatExpiresAt(subscription.expiresAt)}${remaining}`,
      `- 自动续费: ${subscription.willRenew === null ? "暂无数据" : subscription.willRenew ? "是" : "否"}`,
    ].join("\n");
  };

  return [
    "Codex 用量：",
    "",
    formatChatGptSubscription(),
    formatChatGptSubscriptionFailure(),
    formatResetCredits(),
    "",
    usage.fiveHour ? formatWindow("5h", usage.fiveHour) : "",
    usage.weekly ? formatWindow("7天", usage.weekly) : "",
  ].filter((line, index, arr) => line !== "" || (index > 0 && arr[index - 1] !== "")).join("\n");
}

function formatCursorUsageSummary(usage: CursorUsageSummary | CursorUsageReport): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "shortOffset",
  });
  const formatDate = (value: string | undefined) => {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp)) return "暂无数据";
    return dateFormatter.format(new Date(timestamp));
  };
  const formatMoney = (value: number | string | undefined) => {
    const amount = typeof value === "string" ? Number(value) : value;
    if (typeof amount !== "number" || !Number.isFinite(amount)) return "暂无数据";
    return `$${(amount / 100).toFixed(2)}`;
  };
  const formatPercent = (value: number | undefined) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return "暂无数据";
    return `${value}%`;
  };
  const formatPersonal = (summary: CursorUsageSummary) => {
    const plan = summary.planUsage;
    const spendLimit = summary.spendLimitUsage;
    return [
      "Cursor 用量：",
      "",
      `**计费周期:** ${formatDate(summary.billingCycleStart)} - ${formatDate(summary.billingCycleEnd)}`,
      "",
      "**Included usage:**",
      `- Total: ${formatMoney(plan?.totalSpend)} / ${formatMoney(plan?.limit)} (${formatPercent(plan?.totalPercentUsed)})`,
      `- Included: ${formatMoney(plan?.includedSpend)}`,
      `- Bonus: ${formatMoney(plan?.bonusSpend)}`,
      `- Auto: ${formatPercent(plan?.autoPercentUsed)}`,
      `- API: ${formatPercent(plan?.apiPercentUsed)}`,
      "",
      "**On-Demand / Spend limit:**",
      `- Individual used: ${formatMoney(spendLimit?.individualUsed)}`,
      `- Pool used: ${formatMoney(spendLimit?.pooledUsed)} / ${formatMoney(spendLimit?.pooledLimit)}`,
      `- Pool remaining: ${formatMoney(spendLimit?.pooledRemaining)}`,
      `- Limit type: ${spendLimit?.limitType ?? "暂无数据"}`,
      `- Display threshold: ${formatMoney(summary.displayThreshold)}`,
      "",
      `**Enabled:** ${summary.enabled === undefined ? "暂无数据" : String(summary.enabled)}`,
      summary.displayMessage ? `**Message:** ${summary.displayMessage}` : "",
      summary.autoModelSelectedDisplayMessage ? `**Auto model:** ${summary.autoModelSelectedDisplayMessage}` : "",
      summary.namedModelSelectedDisplayMessage ? `**Named model:** ${summary.namedModelSelectedDisplayMessage}` : "",
      summary.autoBucketModels?.length ? `**Auto bucket models:** ${summary.autoBucketModels.join(", ")}` : "",
    ].filter(Boolean).join("\n");
  };

  const report = asCursorUsageReport(usage);
  if (!report) return "Cursor 用量：\n\n暂无数据";
  if (report.accountKind !== "team") return formatPersonal(report.current);

  const weekly = report.current;
  const monthly = report.team;
  const monthlyPlan = monthly?.planUsage;
  const monthlySpend = monthly?.spendLimitUsage;
  return [
    "Cursor 用量（团队版）：",
    "",
    "**本周 Included:**",
    `- 周期: ${formatDate(weekly.billingCycleStart)} - ${formatDate(weekly.billingCycleEnd)}`,
    `- 已用: ${formatPercent(weekly.planUsage?.totalPercentUsed)}`,
    `- Auto: ${formatPercent(weekly.planUsage?.autoPercentUsed)}`,
    weekly.displayMessage ? `- ${weekly.displayMessage}` : "",
    "",
    "**本月团队额度:**",
    `- 周期: ${formatDate(monthly?.billingCycleStart)} - ${formatDate(monthly?.billingCycleEnd)}`,
    `- Included: ${formatMoney(monthlyPlan?.totalSpend)} / ${formatMoney(monthlyPlan?.limit)} (${formatPercent(monthlyPlan?.totalPercentUsed)})`,
    `- API: ${formatPercent(monthlyPlan?.apiPercentUsed)}`,
    `- On demand used: ${formatMoney(report.onDemandChargedCents)} / $${config.cursor.onDemandMonthlyBudget.toFixed(2)}`,
    `- Pool used: ${formatMoney(monthlySpend?.pooledUsed)} / ${formatMoney(monthlySpend?.pooledLimit)}`,
    `- Pool remaining: ${formatMoney(monthlySpend?.pooledRemaining)}`,
    `- Limit type: ${monthlySpend?.limitType ?? "暂无数据"}`,
    monthly?.displayMessage ? `- ${monthly.displayMessage}` : "",
  ].filter(Boolean).join("\n");
}

function usageHelpLine(tool: string): string {
  if (tool === "codex") return "\n发送 **/usage** 查看 Codex 实际存在的 5h/7天用量窗口，以及查询/使用主动重置卡。";
  if (tool === "cursor") return "\n发送 **/usage** 查看 Cursor 用量。";
  if (tool === "antigravity") return "\n发送 **/usage** 查看 Antigravity 订阅额度。";
  return "";
}

function fastHelpAfterModel(tool: string): string {
  return tool === "codex"
    ? "\n发送 **/fast** 查看或切换当前会话的 Fast 模式。"
    : "";
}

async function setChatAvatarForSession(
  platform: PlatformAdapter,
  chatId: string,
  tool: string,
  status: string,
  sessionId?: string,
  usageHints?: ChatAvatarUsageHints,
): Promise<void> {
  if (tool === "antigravity") {
    const isCurrent = sessionId ? createSessionAvatarGuard(chatId, sessionId, status) : undefined;
    if (isCurrent?.() === false) return;
    let model = getEffectiveModelForTool(tool, sessionId);
    if (sessionId) {
      try { model = (await getAdapterForTool(tool, sessionId).getSessionInfo(sessionId))?.model || model; } catch {}
    }
    if (isCurrent?.() === false) return;
    return platform.setChatAvatar(chatId, tool, status, { ...usageHints, antigravityModel: model, isCurrent });
  }
  const fastMode = getEffectiveFastModeForTool(tool, sessionId);
  if (!usageHints && !fastMode) return platform.setChatAvatar(chatId, tool, status);
  return platform.setChatAvatar(chatId, tool, status, {
    ...usageHints,
    ...(fastMode ? { fastMode: true } : {}),
  });
}

async function sendFastModeStatus(
  platform: PlatformAdapter,
  chatId: string,
  enabled: boolean,
): Promise<void> {
  if (platform.kind === "wechat") {
    const mode = enabled ? "ON (Fast)" : "OFF (Standard)";
    await platform.sendText(
      chatId,
      `Codex Fast 模式: ${mode}\n输入 /fast on 或 /fast off 切换。切换将在下一条消息生效，当前生成不中断。`,
    );
    return;
  }
  await platform.sendRawCard(chatId, buildFastModeCard(enabled));
}

type UsageTool = "codex" | "cursor" | "ccc" | "dsh" | "antigravity";

async function resolveUsageTarget(chatId: string): Promise<{ tool: UsageTool; sessionId?: string }> {
  try {
    const registry = await loadSessionRegistryForBinding();
    const record = registry[chatId];
    const tool = record?.tool;
    if (tool === "antigravity") return { tool: "antigravity", sessionId: record?.sessionId };
    if (tool === "cursor") return { tool: "cursor", sessionId: record?.sessionId };
    if (tool === "ccc") return { tool: "ccc", sessionId: record?.sessionId };
    if (tool === "dsh") return { tool: "dsh", sessionId: record?.sessionId };
    return { tool: "codex", sessionId: record?.sessionId };
  } catch {
    return { tool: "codex" };
  }
}

function isOfficialDeepSeek(baseURL: string): boolean {
  try {
    return new URL(baseURL).host === "api.deepseek.com";
  } catch {
    return false;
  }
}

interface DeepSeekBalance {
  is_available: boolean;
  balance_infos?: Array<{
    currency: string;
    total_balance: string;
    topped_up_balance: string;
    granted_balance: string;
  }>;
}

async function fetchDeepSeekBalance(apiKey: string, baseURL: string): Promise<DeepSeekBalance> {
  const apiOrigin = new URL(baseURL).origin;
  const resp = await fetch(`${apiOrigin}/user/balance`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!resp.ok) {
    throw new Error(`DeepSeek 余额查询失败: HTTP ${resp.status}`);
  }
  return (await resp.json()) as DeepSeekBalance;
}

function formatDeepSeekBalance(balance: DeepSeekBalance): string {
  if (!balance.is_available) return "**DeepSeek 余额:** 暂无数据";
  const infos = balance.balance_infos ?? [];
  if (infos.length === 0) return "**DeepSeek 余额:** 暂无数据";
  const lines = infos.map((info) => {
    const parts = [`**${info.currency}:**`];
    parts.push(`- 总余额: ${info.total_balance}`);
    if (info.topped_up_balance) parts.push(`- 充值余额: ${info.topped_up_balance}`);
    if (info.granted_balance) parts.push(`- 赠送余额: ${info.granted_balance}`);
    return parts.join("\n");
  });
  return `**DeepSeek 余额:**\n${lines.join("\n")}`;
}

function refreshUsageAvatar(
  platform: PlatformAdapter,
  chatId: string,
  tool: "codex" | "cursor" | "antigravity",
  status: "busy" | "idle",
  usageHints: ChatAvatarUsageHints,
  sessionId?: string,
): void {
  setChatAvatarForSession(platform, chatId, tool, status, sessionId, usageHints).catch((err) => {
    console.warn(`[${ts()}] [AVATAR] usage refresh failed: chatId=${chatId} tool=${tool} ${(err as Error).message}`);
  });
}

async function sendUsageSummary(
  platform: PlatformAdapter,
  chatId: string,
  tool: UsageTool,
  avatarStatus: "busy" | "idle" = "idle",
  sessionId?: string,
): Promise<void> {
  if (tool === "antigravity") {
    const usage = await getAntigravityUsageSummary(config.antigravity?.path || "agy");
    const content = formatAntigravityUsage(usage);
    if (platform.kind === "wechat") await platform.sendText(chatId, content);
    else await platform.sendCard(chatId, "Antigravity Usage", content, "blue");
    if (sessionId) refreshUsageAvatar(platform, chatId, tool, avatarStatus, { antigravityUsage: usage }, sessionId);
    return;
  }
  if (tool === "ccc" || tool === "dsh") {
    const isDsh = tool === "dsh";
    const baseURL = isDsh ? config.dsh.baseUrl : config.ccc.DEEPSEEK_BASE_URL;
    const apiKey = isDsh ? config.dsh.apiKey : config.ccc.DEEPSEEK_API_KEY;
    const toolLabel = isDsh ? "DeepSeek Harness" : "CCC";
    if (!isOfficialDeepSeek(baseURL)) {
      const msg = `${toolLabel} 用量查询仅支持官方 DeepSeek API (api.deepseek.com)，当前使用的非官方接口不支持余额查询。`;
      if (platform.kind === "wechat") {
        await platform.sendText(chatId, msg).catch(() => {});
      } else {
        await platform.sendCard(chatId, `${toolLabel} Usage`, msg, "blue");
      }
      return;
    }
    const balance = await fetchDeepSeekBalance(apiKey, baseURL);
    const content = formatDeepSeekBalance(balance);
    if (platform.kind === "wechat") {
      await platform.sendText(chatId, content).catch(() => {});
    } else {
      await platform.sendCard(chatId, `${toolLabel} Usage`, content, "blue");
    }
    return;
  }

  if (tool === "cursor") {
    const usage = await getCursorUsageSummary();
    const content = formatCursorUsageSummary(usage);
    if (platform.kind === "wechat") {
      await platform.sendText(chatId, content).catch(() => {});
    } else {
      await platform.sendCard(chatId, "Cursor Usage", content, "blue");
    }
    refreshUsageAvatar(platform, chatId, tool, avatarStatus, { cursorUsage: usage }, sessionId);
    return;
  }

  const [usage, chatGptSubscription] = await Promise.all([
    getCodexUsageSummary(),
    getChatGptSubscriptionStatus().catch(() => null),
  ]);
  const content = formatCodexUsageSummary(usage, chatGptSubscription);
  if (platform.kind === "wechat") {
    await platform.sendText(chatId, content).catch(() => {});
  } else if (platform.kind === "feishu") {
    const liveResetCredits = usage.rateLimitResetCreditsSource === undefined
      || usage.rateLimitResetCreditsSource === "live"
      ? usage.rateLimitResetCreditsAvailable
      : null;
    await platform.sendRawCard(chatId, buildCodexUsageCard(content, liveResetCredits));
  } else {
    await platform.sendCard(chatId, "Codex Usage", content, "blue");
  }
  refreshUsageAvatar(platform, chatId, tool, avatarStatus, { codexUsage: usage }, sessionId);
}

async function sendUsageError(platform: PlatformAdapter, chatId: string, tool: UsageTool, err: unknown): Promise<void> {
  const toolLabel = tool === "antigravity" ? "Antigravity" : tool === "cursor" ? "Cursor" : tool === "ccc" ? "CCC" : tool === "dsh" ? "DeepSeek Harness" : "Codex";
  const message = `${toolLabel} 用量获取失败：${(err as Error).message}`;
  if (platform.kind === "wechat") {
    await platform.sendText(chatId, message).catch(() => {});
  } else {
    await platform.sendCard(chatId, `${toolLabel} Usage`, message, "red");
  }
}

function isUntitledSessionChatName(name: string): boolean {
  return name === "新会话" || name.startsWith("新会话-");
}

const sessionListViews = new Map<string, string[]>();


function orderSessionsForCard(sessions: SessionsListEntry[]): SessionsListEntry[] {
  return AGENT_TOOLS.flatMap((tool) => sessions.filter((session) => session.tool === tool));
}

function parseSessionsCommand(text: string): { query?: string; includeArchived?: boolean; archivedOnly?: boolean } {
  const raw = text.trim().slice("/sessions".length).trim();
  if (!raw) return {};
  if (raw === "--archived") return { includeArchived: true, archivedOnly: true };
  if (raw.startsWith("--all")) return { includeArchived: true, query: raw.slice("--all".length).trim() || undefined };
  return { query: raw };
}

async function fixedSessionChatName(chatId: string): Promise<string | null> {
  const registry = await loadSessionRegistryForBinding();
  const record = registry[chatId];
  return record?.namePolicy === "fixed" && record.chatName ? record.chatName : null;
}

function shouldSendWechatProcessingAck(
  platform: PlatformAdapter,
  isCommandText: boolean,
  chatType: string,
): boolean {
  return platform.kind === "wechat" && chatType === "p2p" && !isCommandText;
}

/** 飞书私聊是专属会话容器；显式 /new 才创建独立群聊。 */
function isFeishuP2p(platform: PlatformAdapter, chatType: string): boolean {
  return chatType === "p2p" && platform.kind === "feishu";
}

async function sendStateCard(
  platform: PlatformAdapter,
  chatId: string,
  sessionId: string | null,
  toolLabel: string,
  traceId: string,
): Promise<void> {
  const status = sessionId ? await getSessionStatus(chatId) : null;
  const isActive = sessionId ? isSessionRunning(sessionId) : false;
  const stateLabel = sessionId
    ? (isActive ? "🟢 运行中" : "⚪ 空闲")
    : "⚪ 未建立会话";
  const statusText = [
    `**群名:** ${status?.chatName || "—"}`,
    `**Session ID:** ${sessionId ? `\`${status?.sessionId ?? sessionId}\`` : "—"}`,
    `**工具:** ${toolLabel}`,
    `**状态:** ${stateLabel}`,
    `**已对话轮数:** ${status?.turnCount ?? 0}`,
    `**模型:** ${sessionId ? (status?.model ?? anthropicConfigDisplay(CLAUDE_MODEL)) : "—"}`,
  ];
  if (status?.effort != null) {
    statusText.push(`**Effort:** ${status.effort}`);
  }
  if (isActive && status) {
    const elapsed = Math.floor((Date.now() - status.startTime) / 1000);
    const mins = Math.floor(elapsed / 60);
    const secs = elapsed % 60;
    statusText.push(`**本轮已运行:** ${mins}分${secs}秒`);
    statusText.push(`**已产出总字符:** ${status.accumulatedLength.toLocaleString()}`);
  }
  if (status?.lastContextTokens) {
    statusText.push(`**上下文 Token 数:** ~${status.lastContextTokens.toLocaleString()}`);
  }
  const card = buildStatusCard(statusText.join("\n"), isActive ? "blue" : "green");
  const ok = await platform.sendRawCard(chatId, card);
  console.log(`[${ts()}] [STATUS] card sent, ok=${ok}`);
  logTrace(traceId, "DONE", {
    outcome: sessionId ? "status" : "status_no_session",
    ok,
  });
}

interface FeishuP2pRegistryRecord {
  sessionId: string;
  tool: string;
  chatType?: string;
  chatName?: string;
}

type FeishuP2pAgentResolution =
  | { kind: "ready"; sessionId: string; tool: string }
  | { kind: "waiting"; sessionId: string; tool: string; desiredTool: AgentTool }
  | { kind: "error"; previousTool: string; desiredTool: AgentTool; error: Error };

// 同一个飞书私聊可能短时间收到多条消息。切换期间共享同一个 Promise，避免
// 为同一次默认 Agent 变化创建多个空会话。
const feishuP2pAgentSwitches = new Map<string, Promise<FeishuP2pAgentResolution>>();

async function resolveFeishuP2pAgent(
  platform: PlatformAdapter,
  chatId: string,
  text: string,
  record: FeishuP2pRegistryRecord,
  traceId: string,
): Promise<FeishuP2pAgentResolution> {
  const desiredTool = resolveDefaultAgentTool();
  if (record.tool === desiredTool) {
    return { kind: "ready", sessionId: record.sessionId, tool: record.tool };
  }

  if (isSessionRunning(record.sessionId)) {
    return {
      kind: "waiting",
      sessionId: record.sessionId,
      tool: record.tool,
      desiredTool,
    };
  }

  const existingSwitch = feishuP2pAgentSwitches.get(chatId);
  if (existingSwitch) return existingSwitch;

  const switchOperation = (async (): Promise<FeishuP2pAgentResolution> => {
    try {
      // 异步创建开始前重新读取一次，防止另一个请求刚完成了绑定切换。
      const latestRecord = (await loadSessionRegistryForBinding())[chatId];
      if (!latestRecord?.sessionId || !latestRecord.tool || latestRecord.chatType !== "p2p") {
        return {
          kind: "error",
          previousTool: record.tool,
          desiredTool,
          error: new Error("飞书私聊绑定在切换前已发生变化"),
        };
      }
      if (latestRecord.tool === desiredTool) {
        return { kind: "ready", sessionId: latestRecord.sessionId, tool: latestRecord.tool };
      }
      if (isSessionRunning(latestRecord.sessionId)) {
        return {
          kind: "waiting",
          sessionId: latestRecord.sessionId,
          tool: latestRecord.tool,
          desiredTool,
        };
      }

      const cwd = homedir();
      const init = await initClaudeSession(desiredTool, cwd);
      const chatName = sessionChatName(text.slice(0, 10) || "私聊会话", cwd);
      const switchResult = await switchChatBinding({
        chatId,
        chatType: "p2p",
        oldSessionId: latestRecord.sessionId,
        newSessionId: init.sessionId,
        tool: desiredTool,
        chatName,
        newDescription: `${sessionPrefixForTool(desiredTool)} ${init.sessionId}`,
        updateChatInfoFn: (id, name, desc) => platform.updateChatInfo(id, name, desc),
      });
      if (!switchResult.ok) {
        return {
          kind: "error",
          previousTool: latestRecord.tool,
          desiredTool,
          error: switchResult.error ?? new Error("更新飞书私聊绑定失败"),
        };
      }

      const previousLabel = toolDisplayName(latestRecord.tool);
      const desiredLabel = toolDisplayName(desiredTool);
      logTrace(traceId, "BRANCH", {
        reason: "switch_feishu_p2p_default_agent",
        chatId,
        oldSessionId: latestRecord.sessionId,
        newSessionId: init.sessionId,
        oldTool: latestRecord.tool,
        newTool: desiredTool,
      });
      await platform.sendCard(
        chatId,
        "默认 Agent 已切换",
        `检测到默认 Agent 已变化：**${previousLabel} → ${desiredLabel}**。\n\n已创建新的空白 ${desiredLabel} 私聊会话，并从本条消息开始使用。`,
        "green",
      ).catch(() => {});
      setChatAvatarForSession(platform, chatId, desiredTool, "new", init.sessionId).catch(() => {});
      return { kind: "ready", sessionId: init.sessionId, tool: desiredTool };
    } catch (err) {
      return {
        kind: "error",
        previousTool: record.tool,
        desiredTool,
        error: err as Error,
      };
    }
  })();

  feishuP2pAgentSwitches.set(chatId, switchOperation);
  try {
    return await switchOperation;
  } finally {
    if (feishuP2pAgentSwitches.get(chatId) === switchOperation) {
      feishuP2pAgentSwitches.delete(chatId);
    }
  }
}

/** 检测当前进程是否从 npm 全局安装启动 */
function isRunningFromGlobalNpm(): boolean {
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8", timeout: 5000, windowsHide: true }).trim();
    return resolve(PROJECT_ROOT).startsWith(resolve(globalRoot));
  } catch {
    return false;
  }
}

/**
 * 将真正的 npm 更新交给安装目录外的独立进程。父进程只在更新器确认读入任务后
 * 退出；更新器随后等待本进程和 npm bin 包装器释放目录，再安装并启动新版。
 */
async function exitForExternalSelfUpdate(): Promise<boolean> {
  let child: ChildProcess;
  try {
    child = spawnSelfUpdateHelper();
  } catch (error) {
    appendStartupTrace("update: external helper spawn failed", {
      error: (error as Error).message,
    });
    return false;
  }
  const ready = await waitForSelfUpdateHelperReady(child);
  if (!ready) return false;
  child.unref();
  fileLog.flush();
  appendStartupTrace("update: parent exit for external helper", { childPid: child.pid });
  exitWithStartupTrace(0, "update_handoff");
}

// ---------------------------------------------------------------------------
// /restart — 自重启子进程（不经过 npx/npm，避免 PATH 注入秒退；防空窗兜底）
// ---------------------------------------------------------------------------

/** 父进程等待替代进程通过 IPC 完成启动预检的最长时间（毫秒）。 */
export const RESTART_CHILD_READY_MS = 15_000;

/**
 * 构建自重启的 spawn 参数：发布包直接运行编译后的 JavaScript；只有尚未
 * build 的开发工作区才使用本地 tsx CLI。两种情况都不经过 npx/npm。
 */
export function buildRestartSpawnSpec(
  projectRoot: string = PROJECT_ROOT,
): { command: string; args: string[] } {
  return resolveChatCccRuntimeSpawnSpec(projectRoot);
}

export interface RestartSpawnDeps {
  projectRoot?: string;
  spawnImpl?: typeof spawn;
  trace?: typeof appendStartupTrace;
  /** restart 子进程 stderr 的落盘目录；默认 ~/.chatccc/logs */
  restartLogDir?: string;
  /** 终端检测（默认按 process.stdout/stderr.isTTY）；测试注入 */
  isTty?: () => boolean;
}

type RestartChildHandle = Pick<ChildProcess, "pid" | "exitCode" | "signalCode">
  & Partial<Pick<ChildProcess, "on" | "off" | "disconnect" | "connected" | "kill">>;

type RestartHandoffOutcome =
  | { kind: "ready" }
  | { kind: "exit" }
  | { kind: "error"; error: Error }
  | { kind: "no_ipc" };

interface RestartHandoffMonitor {
  promise: Promise<RestartHandoffOutcome>;
  cancel(): void;
}

const restartHandoffMonitors = new WeakMap<object, RestartHandoffMonitor>();

function getOrCreateRestartHandoffMonitor(child: RestartChildHandle): RestartHandoffMonitor {
  const existing = restartHandoffMonitors.get(child);
  if (existing) return existing;
  if (typeof child.on !== "function") {
    const unavailable = { promise: Promise.resolve({ kind: "no_ipc" } as const), cancel() {} };
    restartHandoffMonitors.set(child, unavailable);
    return unavailable;
  }

  const addListener = child.on.bind(child) as (event: string, listener: (...args: any[]) => void) => unknown;
  const removeListener = typeof child.off === "function"
    ? child.off.bind(child) as (event: string, listener: (...args: any[]) => void) => unknown
    : undefined;
  let resolveOutcome: (outcome: RestartHandoffOutcome) => void = () => {};
  let settled = false;
  const cleanup = () => {
    removeListener?.("message", onMessage);
    removeListener?.("exit", onExit);
    removeListener?.("error", onError);
  };
  const settle = (outcome: RestartHandoffOutcome) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveOutcome(outcome);
  };
  const onMessage = (message: unknown) => {
    const ready = message as { type?: unknown; pid?: unknown; parentPid?: unknown } | null;
    if (!ready || ready.type !== INTERNAL_RESTART_READY_MESSAGE) return;
    if (typeof ready.pid === "number" && child.pid !== undefined && ready.pid !== child.pid) return;
    if (ready.parentPid !== process.pid) return;
    settle({ kind: "ready" });
  };
  const onExit = () => settle({ kind: "exit" });
  const onError = (error: Error) => settle({ kind: "error", error });
  const promise = new Promise<RestartHandoffOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  const monitor = { promise, cancel: cleanup };
  restartHandoffMonitors.set(child, monitor);
  addListener("message", onMessage);
  addListener("exit", onExit);
  addListener("error", onError);
  if (child.exitCode !== null || child.signalCode !== null) settle({ kind: "exit" });
  return monitor;
}

/**
 * spawn 自重启子进程。
 *
 * stdout/stderr 按启动方式分流：
 * - **终端（TTY）场景**（用户从 cmd/PowerShell/node.exe 窗口启动）：stdio 用
 *   前三个 stdio 直接继承终端句柄，第四个通道保留给 IPC 握手；restart 后窗口日志不中断。
 *   终端句柄的生命周期不随父进程退出而关闭，因此不存在 EPIPE 风险。
 * - **非终端场景**（守护进程/黑匣子等管道或文件启动）：stderr 重定向到磁盘日志
 *   文件（restart-*.log），子进程继承文件句柄，父进程退出不影响写入。
 *   不能用 pipe 收集：pipe 读端随父进程退出关闭后，子进程
 *   再写 stderr（如飞书 SDK 内部 console.warn）会 EPIPE → uncaughtException
 *   → 整个服务崩溃。若日志文件打开失败，退回 pipe 收集（旧行为），并记录 trace。
 */
export function spawnRestartChild(deps: RestartSpawnDeps = {}): ChildProcess {
  const projectRoot = deps.projectRoot ?? PROJECT_ROOT;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const trace = deps.trace ?? appendStartupTrace;
  const restartLogDir = deps.restartLogDir ?? LOG_DIR;
  const isTty = deps.isTty ?? (() => process.stdout.isTTY === true || process.stderr.isTTY === true);
  const { command, args } = buildRestartSpawnSpec(projectRoot);

  let stderrFd: number | undefined;
  const stdio: StdioOptions = ["ignore", "ignore", "pipe", "ipc"];
  const tty = isTty();
  if (tty) {
    // 终端场景：全部 inherit（含 stdin）。注意 stdin 不能是 "ignore"：
    // Windows 上 detached + stdio[0]=ignore 的组合（DETACHED_PROCESS）会让
    // 子进程丢失控制台关联，或在部分 Node/libuv 组合下触发 CREATE_NEW_CONSOLE
    // 弹出新窗口——日志全跑到新窗口，用户当前窗口反而看不到。
    // 全 inherit 让子进程直接复用当前终端句柄，父进程退出后窗口日志不中断，
    // 且终端句柄不随父进程退出关闭，天然无 EPIPE 风险。
    stdio[0] = "inherit";
    stdio[1] = "inherit";
    stdio[2] = "inherit";
  } else {
    try {
      mkdirSync(restartLogDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const restartLogPath = join(restartLogDir, `restart-${timestamp}.log`);
      stderrFd = openSync(restartLogPath, "a");
      stdio[2] = stderrFd;
    } catch (err) {
      trace("restart: stderr log open failed, falling back to pipe", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 运行时自检：记录本次 restart 子进程的启动方式，便于确认日志走向。
  trace("restart: spawn child", {
    isTty: tty,
    stdio: JSON.stringify(stdio),
  });

  const child = spawnImpl(command, args, {
    cwd: projectRoot,
    detached: true,
    stdio,
    shell: false,
    env: createInternalRestartEnv(process.env, process.pid),
  });
  // Attach before returning so an extremely fast replacement cannot emit its
  // IPC readiness message between spawnRestartChild() and the caller's wait.
  getOrCreateRestartHandoffMonitor(child);
  // 子进程已继承 stderr 文件句柄；父进程关闭自己的副本，避免"子进程早退、
  // 父进程留下继续服务"时 fd 泄漏。
  if (stderrFd !== undefined) {
    try { closeSync(stderrFd); } catch { /* ignore */ }
  }

  child.on("error", (err) => {
    trace("restart: spawn error", { error: err.message });
  });
  child.on("exit", (code, signal) => {
    trace("restart: child exit", {
      childPid: child.pid,
      code,
      signal,
    });
  });
  return child;
}

/**
 * 决定父进程是否应退出（防空窗兜底）：
 * - 替代进程通过 IPC 明确完成预检 → 返回 true，父进程退出并交出端口；
 * - 替代进程退出、报错或握手超时 → 返回 false，父进程继续服务。
 */
export async function decideRestartParentExit(
  child: RestartChildHandle,
  timeoutMs: number,
  _pollMs = 500,
  trace: typeof appendStartupTrace = appendStartupTrace,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    trace("restart: child died during window, keeping parent", {
      childPid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    });
    return false;
  }
  const monitor = getOrCreateRestartHandoffMonitor(child);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutOutcome = new Promise<RestartHandoffOutcome>((resolve) => {
    timeout = setTimeout(() => resolve({ kind: "no_ipc" }), timeoutMs);
    timeout.unref?.();
  });
  const outcome = await Promise.race([monitor.promise, timeoutOutcome]);
  if (timeout) clearTimeout(timeout);
  monitor.cancel();

  if (outcome.kind === "ready") {
    if (child.connected && typeof child.disconnect === "function") {
      try { child.disconnect(); } catch { /* child may disconnect first */ }
    }
    trace("restart: child handoff ready, parent exiting", { childPid: child.pid });
    return true;
  }
  if (outcome.kind === "exit") {
    trace("restart: child died during window, keeping parent", {
      childPid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    });
    return false;
  }
  if (outcome.kind === "error") {
    trace("restart: child handoff error, keeping parent", {
      childPid: child.pid,
      error: outcome.error.message,
    });
    return false;
  }
  if (typeof child.kill === "function") {
    try { child.kill(); } catch { /* best effort */ }
  }
  trace("restart: child handoff timeout, keeping parent", { childPid: child.pid });
  return false;
}

const safeMaintenancePlatforms = new Map<string, PlatformAdapter>();

export function configureSafeMaintenanceRuntime(platforms: PlatformAdapter[]): void {
  safeMaintenancePlatforms.clear();
  for (const platform of platforms) {
    if (platform.kind) safeMaintenancePlatforms.set(platform.kind, platform);
  }
  safeMaintenanceCoordinator.configure({
    getSnapshot() {
      const sessions = getSessionDrainSnapshot();
      return {
        ...sessions,
        queuedSessionIds: [...new Set([...sessions.queuedSessionIds,...thenQueue.pendingSessions()])],
        activeEngineIds: engineManager.getActiveInstallIds(),
        activeWorkLabels: [],
      };
    },
    execute(kind) {
      return kind === "update" ? executeSafeUpdate() : executeSafeRestart();
    },
    async notify(requester, message) {
      const platform = safeMaintenancePlatforms.get(requester.platform);
      if (!platform) throw new Error(`Unavailable platform: ${requester.platform}`);
      await platform.sendText(requester.chatId, message);
    },
  });
}

export function recoverSafeMaintenanceAfterStartup(): Promise<void> {
  const updateResult = process.env[SELF_UPDATE_RESULT_ENV_VAR];
  const isPlannedInternalRestart =
    process.env[INTERNAL_RESTART_ENV_VAR] === "1"
    && process.env[CRASH_RECOVERY_ENV_VAR] !== "1";
  return safeMaintenanceCoordinator.recoverAfterStartup(
    isPlannedInternalRestart,
    updateResult === "failed"
      ? {
          succeeded: false,
          error: process.env[SELF_UPDATE_ERROR_ENV_VAR]
            || "ChatCCC 更新失败，已恢复更新前版本。",
        }
      : undefined,
  );
}

async function executeSafeRestart(): Promise<boolean> {
  fileLog.flush();
  appendStartupTrace("safe-maintenance: restart spawn begin", { fromPid: process.pid });
  const child = spawnRestartChild();
  child.unref();
  const shouldExit = await decideRestartParentExit(child, RESTART_CHILD_READY_MS);
  if (!shouldExit) return false;
  appendStartupTrace("safe-maintenance: restart parent exit", { childPid: child.pid });
  exitWithStartupTrace(0, "safe_restart_handoff");
}

async function executeSafeUpdate(): Promise<boolean> {
  fileLog.flush();
  appendStartupTrace("safe-maintenance: update begin", { fromPid: process.pid });
  return exitForExternalSelfUpdate();
}

function safeMaintenanceRequester(platform: PlatformAdapter, chatId: string, openId: string): SafeMaintenanceRequester {
  return { platform: platform.kind ?? "feishu", chatId, openId };
}

function safeMaintenancePhaseLabel(phase: string): string {
  const labels: Record<string, string> = {
    draining: "等待现有任务结束",
    executing: "正在执行维护",
    completed: "已完成",
    failed: "执行失败",
  };
  return labels[phase] ?? phase;
}

async function safeMaintenanceStatusText(): Promise<string> {
  const status = await safeMaintenanceCoordinator.status();
  if (!status.job) return "当前没有安全维护预约。";
  const snapshot = status.snapshot;
  return [
    `安全维护：${status.job.kind === "update" ? "更新并重启" : "重启"}`,
    `状态：${safeMaintenancePhaseLabel(status.job.phase)}`,
    `执行中/收尾会话：${snapshot.activeSessionIds.length}`,
    `已接受的缓存消息：${snapshot.queuedSessionIds.length}`,
    `依赖安装任务：${snapshot.activeEngineIds.length}`,
    `其他处理中入口：${Math.max(0, snapshot.activeWorkLabels.length - 1)}`,
    ...(status.job.lastError ? [`错误：${status.job.lastError}`] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// handleCommand — 平台无关的命令分发
// ---------------------------------------------------------------------------

// Preserve arrival order through asynchronous registry/chat lookups. The lock
// covers admission only, never the execution of queued tasks.
const thenAdmissions = new Map<string,Promise<void>>();
export async function handleCommand(
  platform: PlatformAdapter,
  text: string,
  chatId: string,
  openId: string,
  msgTimestamp: number,
  chatType = "group",
  traceId?: string,
  commandId?: string,
  acceptedBeforeSafeMaintenance = false,
): Promise<void> {
  const release = beginSafeMaintenanceTrackedWork(
    acceptedBeforeSafeMaintenance ? "accepted-queued-message" : "chat-command",
  );
  const admissionKey = /^\/then(?:\s|$)/i.test(text.trim()) ? JSON.stringify([platform.kind,chatId]) : undefined;
  let unlock: (()=>void)|undefined;
  let turn:Promise<void>|undefined;
  if(admissionKey){
    const previous=thenAdmissions.get(admissionKey);
    turn=new Promise<void>(resolve=>{unlock=resolve;});
    thenAdmissions.set(admissionKey,turn);
    if(previous)await previous;
  }
  try {
    await handleCommandInternal(
      platform,
      text,
      chatId,
      openId,
      msgTimestamp,
      chatType,
      traceId,
      commandId,
      acceptedBeforeSafeMaintenance,
    );
  } finally {
    unlock?.();
    if(admissionKey && thenAdmissions.get(admissionKey)===turn)thenAdmissions.delete(admissionKey);
    release();
  }
}

async function handleCommandInternal(
  platform: PlatformAdapter,
  text: string,
  chatId: string,
  openId: string,
  msgTimestamp: number,
  chatType = "group",
  traceId?: string,
  commandId?: string,
  acceptedBeforeSafeMaintenance = false,
): Promise<void> {
  const tid = traceId ?? makeTraceId();
  const sharedPrefix = applySharedPrefix(text);
  const promptText = sharedPrefix.text;
  text = sharedPrefix.body;
  const textLower = text.toLowerCase();
  const normalizedCommandText = textLower.trim().replace(/\s+/g, " ");
  const isCommandText = !sharedPrefix.matched && textLower.startsWith("/");
  const codexGoalCommand = isCommandText ? parseCodexGoalCommand(text) : null;
  const compactCommand = isCommandText ? parseCompactCommand(text) : null;
  const thenCommand = isCommandText ? parseThen(text) : null;
  recordChatPlatform(chatId, platform);
  if (platform.kind === "feishu" && chatType === "p2p" && isValidFeishuOpenId(openId)) {
    const receivedAt = Number.isFinite(msgTimestamp) ? new Date(msgTimestamp).toISOString() : new Date().toISOString();
    await feishuP2pContactStore.record({ openId, chatId, receivedAt }).catch((err) => {
      console.error(`[${ts()}] [AGENT-TEAM] Failed to remember Feishu private contact: ${(err as Error).message}`);
    });
  }

  if (isCommandText && normalizedCommandText === "/safestatus") {
    logTrace(tid, "BRANCH", { cmd: "/safestatus" });
    await platform.sendText(chatId, await safeMaintenanceStatusText()).catch(() => {});
    logTrace(tid, "DONE", { outcome: "safe_maintenance_status" });
    return;
  }

  if (isCommandText && normalizedCommandText === "/cancelsf") {
    logTrace(tid, "BRANCH", { cmd: "/cancelsf" });
    const canceled = await safeMaintenanceCoordinator.cancel();
    if (!canceled) {
      await platform.sendText(chatId, "当前没有可取消的安全维护预约；已经开始执行的维护也不能取消。").catch(() => {});
    }
    logTrace(tid, "DONE", { outcome: canceled ? "safe_maintenance_canceled" : "safe_maintenance_cancel_unavailable" });
    return;
  }

  if (isCommandText && ["/restart safe", "/restartsf"].includes(normalizedCommandText)) {
    logTrace(tid, "BRANCH", { cmd: "/restart safe", alias: normalizedCommandText });
    try {
      const job = await safeMaintenanceCoordinator.schedule(
        "restart",
        safeMaintenanceRequester(platform, chatId, openId),
      );
      await platform.sendText(
        chatId,
        job.phase === "executing"
          ? "安全维护已经开始执行，无法重复预约。"
          : job.kind === "update"
            ? "已经存在优先级更高的安全更新预约，将继续等待现有任务完成。发送 /safestatus 查看状态，/cancelsf 取消预约。"
            : "已预约安全重启。现有会话、缓存消息和依赖安装会先自然完成；现在起不再接受新的普通任务。发送 /safestatus 查看状态，/cancelsf 取消预约。",
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "safe_restart_scheduled", jobId: job.jobId });
    } catch (error) {
      await platform.sendText(chatId, `安全重启预约失败：${(error as Error).message}`).catch(() => {});
      logTrace(tid, "DONE", { outcome: "safe_restart_schedule_failed", error: (error as Error).message });
    }
    return;
  }

  if (isCommandText && ["/update safe", "/updatesf"].includes(normalizedCommandText)) {
    logTrace(tid, "BRANCH", { cmd: "/update safe", alias: normalizedCommandText });
    const isGlobal = isRunningFromGlobalNpm();
    if (!isGlobal) {
      await platform.sendText(chatId, "当前进程非 npm 全局安装，无法使用 /update safe。请通过 npm install -g chatccc 安装后使用。").catch(() => {});
      logTrace(tid, "DONE", { outcome: "safe_update_not_global" });
      return;
    }
    const updateGuard = acquireUpdateCommandGuard({ commandId });
    if (!updateGuard.allowed) {
      if (updateGuard.reason !== "duplicate_id") {
        await platform.sendText(chatId, "无法写入更新保护状态。为避免连续更新和重启，本次 /update safe 未预约。").catch(() => {});
      }
      logTrace(tid, "DONE", { outcome: updateGuard.reason === "duplicate_id" ? "safe_update_duplicate_id" : "safe_update_guard_failed" });
      return;
    }
    try {
      const job = await safeMaintenanceCoordinator.schedule(
        "update",
        safeMaintenanceRequester(platform, chatId, openId),
      );
      await platform.sendText(
        chatId,
        job.phase === "executing"
          ? "安全维护已经开始执行，无法重复预约。"
          : "已预约安全更新。现有会话、缓存消息和依赖安装会先自然完成；现在起不再接受新的普通任务。发送 /safestatus 查看状态，/cancelsf 取消预约。",
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "safe_update_scheduled", jobId: job.jobId });
    } catch (error) {
      await platform.sendText(chatId, `安全更新预约失败：${(error as Error).message}`).catch(() => {});
      logTrace(tid, "DONE", { outcome: "safe_update_schedule_failed", error: (error as Error).message });
    }
    return;
  }

  const maintenanceAllowedCommands = new Set([
    "/then", "/then pause", "/then clear", "/stop", "/cancel", "/state", "/sessions", "/usage", "/safestatus", "/cancelsf", "/restart", "/restartsf", "/update", "/updatesf", "/reload", "/help",
    "/pin", "/unpin", "/archive", "/unarchive", "/goal", "/goal pause", "/goal clear",
  ]);
  const maintenancePresentationCommand = normalizedCommandText.startsWith("/rename ")
    || normalizedCommandText.startsWith("/sessions ");
  if (
    isSafeMaintenanceAdmissionClosed()
    && !acceptedBeforeSafeMaintenance
    && (!isCommandText || (!maintenanceAllowedCommands.has(normalizedCommandText) && !maintenancePresentationCommand))
  ) {
    await platform.sendText(
      chatId,
      "ChatCCC 正在等待安全重启或更新，当前不接受新的任务。请在维护完成后重新发送；可用 /safestatus 查看状态。",
    ).catch(() => {});
    logTrace(tid, "DONE", { outcome: "safe_maintenance_admission_closed" });
    return;
  }

  if (isCommandText && textLower === "/reload") {
    logTrace(tid, "BRANCH", { cmd: "/reload" });
    try {
      const result = await reloadRuntimeConfig("chat-command");
      await platform.sendText(
        chatId,
        [
          "配置已重新加载。",
          `默认 Agent: ${toolDisplayName(result.defaultAgent)}`,
          `配置文件: ${result.configPath}`,
          "后续新会话会使用最新配置；飞书私聊会在下一条普通消息时跟随默认 Agent，正在生成的会话不会被中断。",
        ].join("\n"),
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "reload", defaultAgent: result.defaultAgent });
    } catch (err) {
      await platform.sendText(chatId, `配置重载失败：${(err as Error).message}`).catch(() => {});
      logTrace(tid, "DONE", { outcome: "reload_fail", error: (err as Error).message });
    }
    return;
  }

  if (isCommandText && textLower === "/restart") {
    logTrace(tid, "BRANCH", { cmd: "/restart" });
    const safeStatus = await safeMaintenanceCoordinator.status();
    if (safeStatus.job?.phase === "executing") {
      await platform.sendText(chatId, "安全维护已经开始执行，请勿重复重启。").catch(() => {});
      logTrace(tid, "DONE", { outcome: "restart_blocked_by_executing_safe_maintenance" });
      return;
    }
    if (safeStatus.job?.phase === "draining") await safeMaintenanceCoordinator.cancel(false);
    await platform.sendText(chatId, "重启中...请几秒后发消息唤醒我").catch(() => {});
    logTrace(tid, "DONE", { outcome: "restart" });

    appendStartupTrace("restart: spawn begin", { fromPid: process.pid });
    const child = spawnRestartChild();
    child.unref();

    // 只有替代进程通过 IPC 明确完成预检才退出父进程；超时或早退时父进程
    // 继续服务，并保留替代进程 stderr 日志供排查。
    void decideRestartParentExit(child, RESTART_CHILD_READY_MS).then((shouldExit) => {
      if (!shouldExit) return;
      appendStartupTrace("restart: parent exit", { childPid: child.pid });
      exitWithStartupTrace(0, "restart_handoff");
    });
    return;
  }

  if (isCommandText && textLower === "/update") {
    logTrace(tid, "BRANCH", { cmd: "/update" });
    const safeStatus = await safeMaintenanceCoordinator.status();
    if (safeStatus.job?.phase === "executing") {
      await platform.sendText(chatId, "安全维护已经开始执行，请勿重复更新。").catch(() => {});
      logTrace(tid, "DONE", { outcome: "update_blocked_by_executing_safe_maintenance" });
      return;
    }
    const isGlobal = isRunningFromGlobalNpm();
    appendStartupTrace("update: command received", { isGlobal, chatId });
    if (!isGlobal) {
      await platform.sendText(chatId, "当前进程非 npm 全局安装，无法使用 /update 更新。请通过 npm install -g chatccc 安装后使用。").catch(() => {});
      logTrace(tid, "DONE", { outcome: "update_not_global" });
      return;
    }

    // `/update` 会主动重启进程，内存 processedMessages 随之丢失。必须在发送
    // “正在更新”以及执行 npm 命令之前同步落盘，才能挡住新进程收到的飞书重投。
    // 该护栏只位于此分支，不改变普通消息和 `/restart` 的现有去重行为。
    const updateGuard = acquireUpdateCommandGuard({ commandId });
    appendStartupTrace("update: command guard checked", {
      allowed: updateGuard.allowed,
      reason: updateGuard.reason,
      hasCommandId: Boolean(commandId),
    });
    if (!updateGuard.allowed) {
      if (updateGuard.reason === "duplicate_id") {
        // 同一条飞书消息的重投静默丢弃，避免用户再次看到重复提示。
        logTrace(tid, "DONE", { outcome: "update_duplicate_id" });
        return;
      }
      await platform.sendText(
        chatId,
        "无法写入更新保护状态。为避免连续更新和重启，本次 /update 未执行。",
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "update_guard_write_failed" });
      return;
    }

    if (safeStatus.job?.phase === "draining") await safeMaintenanceCoordinator.cancel(false);

    await platform.sendText(chatId, "正在更新并重启，请稍候...").catch(() => {});
    logTrace(tid, "DONE", { outcome: "update" });
    appendStartupTrace("update: external helper begin", { fromPid: process.pid });
    const started = await exitForExternalSelfUpdate();
    if (!started) {
      appendStartupTrace("update: external helper unavailable, parent stays alive", {});
      await platform.sendText(
        chatId,
        "更新器启动失败，ChatCCC 将继续运行。请查看 ~/.chatccc/logs/update-watcher.log。",
      ).catch(() => {});
    }
    return;
  }

  if (isCommandText && (textLower === "/usage" || textLower === "/usage antigravity")) {
    const usageTarget = textLower === "/usage antigravity" ? { tool: "antigravity" as const, sessionId: undefined } : await resolveUsageTarget(chatId);
    const usageTool = usageTarget.tool;
    const avatarStatus = usageTarget.sessionId && isSessionRunning(usageTarget.sessionId) ? "busy" : "idle";
    logTrace(tid, "BRANCH", { cmd: "/usage", tool: usageTool });
    try {
      await sendUsageSummary(platform, chatId, usageTool, avatarStatus, usageTarget.sessionId);
      logTrace(tid, "DONE", { outcome: "usage", tool: usageTool });
    } catch (err) {
      await sendUsageError(platform, chatId, usageTool, err);
      logTrace(tid, "DONE", { outcome: "usage_fail", tool: usageTool, error: (err as Error).message });
    }
    return;
  }

  if (isCommandText && (textLower === "/cd" || textLower.startsWith("/cd "))) {
    logTrace(tid, "BRANCH", {
      cmd: "/cd",
      arg: text.slice(3).trim() || "(none)",
    });
    const currentDir = await getDefaultCwd(chatId);

    // 获取当前会话的实际工作路径（若在会话群内）
    let sessionCwd: string | undefined;
    try {
      const chatInfo = await platform.getChatInfo(chatId);
      const sessionInfoResult = platform.extractSessionInfo(
        chatInfo.description,
      );
      if (sessionInfoResult) {
        const adapter = getAdapterForTool(sessionInfoResult.tool, sessionInfoResult.sessionId);
        const info = await adapter.getSessionInfo(sessionInfoResult.sessionId);
        sessionCwd = await sessionDirectory(sessionInfoResult.tool, sessionInfoResult.sessionId, info?.cwd);
      }
    } catch {
      /* 非会话群或获取失败，不显示 */
    }

    const arg = text.slice(3).trim();

    // Resolve target directory
    let targetDir: string;
    if (!arg) {
      targetDir = currentDir;
    } else if (arg === "..") {
      targetDir = dirname(currentDir);
    } else {
      targetDir = resolve(currentDir, arg);
    }

    // Verify the target exists and is a directory
    try {
      const s = await stat(targetDir);
      if (!s.isDirectory()) {
        logTrace(tid, "DONE", { outcome: "cd_not_dir", targetDir });
        await platform.sendCard(
          chatId,
          "新会话工作路径",
          `路径存在但不是目录:\n\`${targetDir}\``,
          "red",
        );
        return;
      }
    } catch {
      logTrace(tid, "DONE", { outcome: "cd_not_found", targetDir });
      await platform.sendCard(
        chatId,
        "新会话工作路径",
        `路径不存在:\n\`${targetDir}\``,
        "red",
      );
      return;
    }

    // Change working dir if user provided a path
    const isUpdate = !!arg && targetDir !== currentDir;
    if (isUpdate) {
      await setDefaultCwd(targetDir, chatId);
      await addRecentDir(targetDir);
    }

    // Read directory entries
    let entries: string[];
    try {
      entries = await readdir(targetDir);
    } catch (err) {
      logTrace(tid, "DONE", {
        outcome: "cd_readdir_fail",
        error: (err as Error).message,
      });
      await platform.sendCard(
        chatId,
        "新会话工作路径",
        `无法读取目录:\n\`${targetDir}\`\n\n${(err as Error).message}`,
        "red",
      );
      return;
    }

    // Sort: directories first, then files, alphabetically within each group
    const withStats: { name: string; isDir: boolean }[] = [];
    for (const name of entries) {
      try {
        const s = await stat(resolve(targetDir, name));
        withStats.push({ name, isDir: s.isDirectory() });
      } catch {
        withStats.push({ name, isDir: false });
      }
    }
    withStats.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    if (!arg) {
      // /cd 无参数：展示卡片（含最近使用路径按钮）
      const recentDirs = await getRecentDirs();
      const card = buildCdCard(targetDir, withStats, recentDirs, sessionCwd);
      const ok = await platform.sendRawCard(chatId, card);
      console.log(
        `[${ts()}] [CD] card sent, ok=${ok}, recentDirs=${recentDirs.length}`,
      );
      logTrace(tid, "DONE", { outcome: "cd_card", ok });
    } else {
      // /cd <path>：切换目录，发送文本卡片
      const content = buildCdContent(targetDir, withStats, isUpdate, sessionCwd);
      await platform.sendCard(chatId, "新会话工作路径", content, "blue");
      logTrace(tid, "DONE", { outcome: "cd_path", targetDir, isUpdate });

      // 微信模式下，若用户没有活跃会话，自动创建新会话
      if (platform.kind === "wechat" && !sessionInfoMap.has(chatId)) {
        logTrace(tid, "BRANCH", { cmd: "/new", trigger: "auto_after_cd" });
        await handleCommand(platform, "/new", chatId, openId, msgTimestamp, chatType, traceId);
      }
    }
    return;
  }

  let wt: ReturnType<typeof parseWorktree>;
  try {
    wt = isCommandText ? parseWorktree(text) : undefined;
  } catch (err) {
    await platform.sendText(chatId, (err as Error).message);
    return;
  }
  if (!wt && isCommandText && /^\/new(?:\s|$)/i.test(text)) {
    const args = text.slice(4).trim();
    let toolArg = args.toLowerCase();
    let position: Position | undefined;
    if (/^person(?:\s|$)/i.test(args)) {
      if (platform.kind !== "feishu") {
        await platform.sendText(chatId, "员工需要独立群聊，目前仅支持飞书。");
        return;
      }
      try {
        const parsed = parseNewPerson(args.slice("person".length));
        position = parsed.position;
        toolArg = parsed.tool ?? "";
      } catch (err) {
        await platform.sendText(chatId, (err as Error).message + "\n用法：/new person [--agent codex] [岗位] [职责]");
        return;
      }
    }
    const tool = toolArg === "anti" ? "antigravity" : toolArg || resolveDefaultAgentTool();
    logTrace(tid, "BRANCH", { cmd: "/new", tool });
    if (!isAgentTool(tool)) {
      logTrace(tid, "DONE", { outcome: "new_invalid_tool", tool });
      await platform.sendCard(
        chatId,
        "Error",
        `未知的工具类型: "${toolArg}"。支持: claude (Claude Code), cursor (Cursor), codex (Codex), ccc (CCC Agent), dsh (DeepSeek Harness), antigravity / anti (Antigravity CLI)。`,
        "red",
      );
      return;
    }
    const toolLabel = toolDisplayName(tool);

    if (!openId) {
      logTrace(tid, "DONE", { outcome: "new_no_openid" });
      console.log(`[${ts()}] [WARN] Cannot get sender open_id`);
      await platform.sendCard(
        chatId,
        "Error",
        "Cannot identify sender.",
        "red",
      );
      return;
    }

    let sessionId: string;
    let sessionCwd: string;
    try {
      const init = await initClaudeSession(tool, undefined, chatId);
      sessionId = init.sessionId;
      sessionCwd = init.cwd;
      console.log(
        `[${ts()}] [STEP 1/4] ${toolLabel} session created: ${sessionId} → OK`,
      );
    } catch (err) {
      console.error(`[${ts()}] [STEP 1/4] FAIL: ${(err as Error).message}`);
      logTrace(tid, "DONE", {
        outcome: "new_session_fail",
        error: (err as Error).message,
      });
      await platform.sendCard(
        chatId,
        "Error",
        `Failed to initialize ${toolLabel} session:\n${(err as Error).message}`,
        "red",
      );
      return;
    }

    const cwd = sessionCwd;
    const initialName = sessionChatName(position?.role ?? "新会话", cwd);

    // /new 的平台语义保持不同：微信在当前私聊新建 session；飞书显式
    // /new 始终创建独立群聊。飞书私聊自己的常驻 session 不在这里切换。
    if (chatType === "p2p" && platform.kind === "wechat") {
      // 先解绑旧 session（如果存在），避免旧 session 的 display loop
      // 继续往同一个 chat 推送内容（/forget 走 switchChatBinding 已有此逻辑，
      // 但 /new p2p 之前遗漏了解绑）。
      const oldRegistry = await loadSessionRegistryForBinding();
      const oldRecord = oldRegistry[chatId];
      if (oldRecord?.sessionId && oldRecord.sessionId !== sessionId) {
        unbindChatFromSession(oldRecord.sessionId, chatId);
        displayCards.delete(chatId);
        cancelQueuedMessage(oldRecord.sessionId);
      }
      bindChatToSession(sessionId, chatId);
      sessionInfoMap.set(chatId, {
        sessionId,
        turnCount: 0,
        lastContextTokens: 0,
        startTime: Date.now(),
        tool,
      });
      await setDefaultCwd(cwd, chatId);
      await recordSessionRegistry({
        chatId,
        sessionId,
        tool,
        chatType,
        chatName: initialName,
        turnCount: 0,
        startTime: Date.now(),
        running: false,
      });
      await saveSessionTool(sessionId, tool, initialName);
      await platform.sendCard(
        chatId,
        `${toolLabel} Session Ready`,
        `这是你的 **${toolLabel}** 私聊会话。\n\n` +
          `**Session ID:** ${sessionId}\n` +
          `**工作目录:** \`${cwd}\`\n\n` +
          `直接在这里发消息即可与 ${toolLabel} 对话。\n\n` +
          `发送 **/cd** 切换新建会话的默认目录。\n` +
          `发送 **/model** 查看或切换当前会话的模型。${fastHelpAfterModel(tool)}\n` +
          `发送 **/new** 创建新会话，**/forget** 重置当前会话（沿用工作目录）。\n` +
          `发送 **/sessions** 查看所有会话状态。\n` +
          `发送 \`/git <子命令>\` 在本会话工作目录执行 git，例如 \`/git status\`、\`/git log --oneline -n 5\`。` +
          usageHelpLine(tool),
        "green",
      );
      console.log(
        `[${ts()}] [NEW] P2P session created: ${sessionId} (${toolLabel})`,
      );
      logTrace(tid, "DONE", {
        outcome: "session_ready_p2p",
        chatId,
        sessionId,
        tool,
      });
      return;
    }

    let newChatId: string;
    try {
      newChatId = await platform.createGroup(initialName, [openId]);
      console.log(
        `[${ts()}] [STEP 2/4] Created Feishu group: ${newChatId}  → OK`,
      );
    } catch (err) {
      console.error(`[${ts()}] [STEP 2/4] FAIL: ${(err as Error).message}`);
      logTrace(tid, "DONE", {
        outcome: "new_group_fail",
        error: (err as Error).message,
      });
      await platform.sendCard(
        chatId,
        "Error",
        `Failed to create group:\n${(err as Error).message}`,
        "red",
      );
      return;
    }

    try {
      const descPrefix = sessionPrefixForTool(tool);
      await platform.updateChatInfo(
        newChatId,
        initialName,
        `${descPrefix} ${sessionId}`,
      );
      console.log(
        `[${ts()}] [STEP 3/4] Renamed group → name="${initialName}" (${toolLabel}) → OK`,
      );
    } catch (err) {
      console.error(`[${ts()}] [STEP 3/4] FAIL: ${(err as Error).message}`);
      logTrace(tid, "DONE", {
        outcome: "new_rename_fail",
        error: (err as Error).message,
      });
      await platform.sendCard(
        chatId,
        "Error",
        `Group created but rename failed:\n${(err as Error).message}`,
        "yellow",
      );
      return;
    }

    // 让新群的默认工作目录继承当前会话的 cwd
    await setDefaultCwd(cwd, newChatId);
    bindChatToSession(sessionId, newChatId);
    try {
      await recordSessionRegistry({
        chatId: newChatId,
        sessionId,
        tool,
        chatType: "group",
        chatName: initialName,
        lastCwd: cwd,
        ...(position ? {
          namePolicy: "fixed",
          person: { ...position, workspace: cwd, ownerId: openId },
        } : {}),
        turnCount: 0,
        startTime: Date.now(),
        running: false,
      });
    } catch (err) {
      if (!position) throw err;
      await platform.sendText(chatId, "已建群但员工档案保存失败。请检查本地会话存储，暂勿向新群派发任务。");
      return;
    }
    await saveSessionTool(sessionId, tool, initialName);

    await platform.sendCard(
      newChatId,
      `${toolLabel} Session Ready`,
      (position ? "员工已创建。\n" + describePerson(position) +
        "\n发送 /person 查看档案，创建者可用 /person set 岗位 [职责] 调整。\n\n" : "") +
        `群聊已创建，这是你的 **${toolLabel}** 会话群。\n\n` +
        `**Session ID:** ${sessionId}\n` +
        `**工作目录:** \`${cwd}\`\n\n` +
        `直接在这里发消息即可与 ${toolLabel} 对话。\n\n` +
        `发送 **/cd** 切换新建会话的默认目录。\n` +
        `发送 **/model** 查看或切换当前会话的模型。${fastHelpAfterModel(tool)}\n` +
        `发送 **/new** 创建新会话，**/forget** 重置当前会话（沿用工作目录）。\n` +
        `发送 **/sessions** 查看所有会话状态。\n` +
        `发送 \`/git <子命令>\` 在本会话工作目录执行 git，例如 \`/git status\`、\`/git log --oneline -n 5\`。` +
        usageHelpLine(tool),
      "green",
    );

    console.log(`[${ts()}] [STEP 4/4] Replied to new group → OK`);
    logTrace(tid, "DONE", {
      outcome: "session_ready",
      newChatId,
      sessionId,
      tool,
    });
    setChatAvatarForSession(platform, newChatId, tool, "new", sessionId).catch(() => {});
    console.log(`${"=".repeat(60)}`);
    return;
  }

  // 检测会话上下文：群聊从 description 获取，飞书/微信私聊都从
  // session-registry 获取。私聊 chatId 是稳定容器，进程重启后仍恢复绑定。
  let sessionId: string | null = null;
  let descriptionTool: string | null = null;
  let toolLabel: string | null = null;
  let pendingFeishuP2pDefaultTool: AgentTool | null = null;
  let chatInfo: Awaited<ReturnType<PlatformAdapter["getChatInfo"]>> | undefined;
  let description: string | undefined;

  if (chatType !== "p2p") {
    try {
      chatInfo = await platform.getChatInfo(chatId);
      description = chatInfo.description;
      const sessionInfo = platform.extractSessionInfo(description);
      if (sessionInfo) {
        sessionId = sessionInfo.sessionId;
        descriptionTool = sessionInfo.tool;
        toolLabel = toolDisplayName(descriptionTool);

        // 群描述是群聊会话路由的权威来源。历史群可能早于 registry 创建，
        // 或在冷启动时没有被重建进内存映射；若只解析 sessionId 而不补绑定，
        // prompt 虽能启动，却找不到生成卡片目标，收尾也无法清除 running。
        const registry = await loadSessionRegistryForBinding();
        const record = registry[chatId];
        // A copied group description must not turn an unrelated chat into a
        // second entrance to a private employee session (or vice versa).
        if ((record?.person && (record.sessionId !== sessionId || record.tool !== descriptionTool)) ||
            Object.values(registry).some(r => r.person && r.sessionId === sessionId && r.chatId !== chatId)) {
          await platform.sendText(chatId, "员工会话与群描述不匹配，请恢复原群描述后重试。").catch(() => {});
          return;
        }
        if (record?.sessionId && record.sessionId !== sessionId) {
          unbindChatFromSession(record.sessionId, chatId);
        }
        bindChatToSession(sessionId, chatId);

        const memoryInfo = sessionInfoMap.get(chatId);
        if (!memoryInfo || memoryInfo.sessionId !== sessionId) {
          sessionInfoMap.set(chatId, {
            sessionId,
            tool: descriptionTool,
            turnCount: record?.sessionId === sessionId ? record.turnCount : 0,
            lastContextTokens:
              record?.sessionId === sessionId ? record.lastContextTokens : 0,
            startTime:
              record?.sessionId === sessionId
                ? record.startTime
                : Date.now(),
          });
        }

        // 同步自愈持久化记录，使下一次重启可以直接重建绑定。running 取实际
        // 内存状态，顺便修复旧故障遗留的 stale running=true。
        await recordSessionRegistry({
          chatId,
          sessionId,
          tool: descriptionTool,
          chatType,
          chatName: chatInfo.name,
          running: isSessionRunning(sessionId),
        });
      }
    } catch (err) {
      logTrace(tid, "BRANCH", {
        reason: "get_chat_info_failed",
        error: (err as Error).message,
      });
      console.log(
        `[${ts()}] [INFO] Cannot get chat info for ${chatId}: ${(err as Error).message}`,
      );

      // 群信息接口偶尔会返回 HTML 错误页，不能因此把已有会话误判为新群并
      // 发送欢迎卡片。群描述仍是正常路径的权威来源；仅在读取失败时，使用
      // 本地 registry 中最后一次成功确认的群绑定作为降级路由。
      const registry = await loadSessionRegistryForBinding();
      const record = registry[chatId];
      if (record?.sessionId && record.tool && record.chatType !== "p2p") {
        sessionId = record.sessionId;
        descriptionTool = record.tool;
        toolLabel = toolDisplayName(descriptionTool);
        bindChatToSession(sessionId, chatId);

        const memoryInfo = sessionInfoMap.get(chatId);
        if (!memoryInfo || memoryInfo.sessionId !== sessionId) {
          sessionInfoMap.set(chatId, {
            sessionId,
            tool: descriptionTool,
            turnCount: record.turnCount ?? 0,
            lastContextTokens: record.lastContextTokens ?? 0,
            startTime: record.startTime ?? Date.now(),
          });
        }
        logTrace(tid, "BRANCH", {
          reason: "group_registry_fallback",
          sessionId,
          tool: descriptionTool,
        });
      } else {
        logTrace(tid, "SEND", {
          method: "group_route_error",
          chatId,
        });
        await platform.sendCard(
          chatId,
          "会话识别失败",
          "暂时无法读取群信息，请稍后重试。本条消息未发送给 Agent。",
          "yellow",
        ).catch(() => {});
        logTrace(tid, "DONE", {
          outcome: "group_route_error",
        });
        return;
      }
    }
  } else if (platform.kind === "wechat" || platform.kind === "feishu") {
    // 私聊没有可写的群描述，因此会话绑定只持久化在 session-registry.json。
    try {
      const registry = await loadSessionRegistryForBinding();
      const record = registry[chatId];
      // 旧版飞书曾把私聊视为建群入口，并会清理私聊 registry。没有 p2p
      // 标记的残留记录不能证明它是在固定用户目录创建的，因此只迁移一次：
      // 先解除旧绑定；若本条是普通消息，随后在用户目录创建新的私聊 session。
      if (platform.kind === "feishu" && record?.sessionId && record.chatType !== "p2p") {
        unbindChatFromSession(record.sessionId, chatId);
        displayCards.delete(chatId);
        cancelQueuedMessage(record.sessionId);
        sessionInfoMap.delete(chatId);
        await removeSessionRegistryRecord(chatId);
        logTrace(tid, "BRANCH", {
          reason: "migrate_legacy_feishu_p2p_binding",
          chatId,
          oldSessionId: record.sessionId,
        });
      } else if (record && record.sessionId && record.tool) {
        let resolvedRecord: { sessionId: string; tool: string } = record;
        if (platform.kind === "feishu" && !isCommandText && record.chatType === "p2p") {
          const resolution = await resolveFeishuP2pAgent(platform, chatId, text, record, tid);
          if (resolution.kind === "error") {
            const previousLabel = toolDisplayName(resolution.previousTool);
            const desiredLabel = toolDisplayName(resolution.desiredTool);
            console.error(
              `[${ts()}] [P2P-SWITCH] ${previousLabel} -> ${desiredLabel} FAIL: ${resolution.error.message}`,
            );
            logTrace(tid, "DONE", {
              outcome: "switch_feishu_p2p_default_agent_fail",
              oldTool: resolution.previousTool,
              newTool: resolution.desiredTool,
              error: resolution.error.message,
            });
            await platform.sendCard(
              chatId,
              "Agent 切换失败",
              `无法从 ${previousLabel} 切换到 ${desiredLabel}：\n${resolution.error.message}`,
              "red",
            ).catch(() => {});
            return;
          }
          resolvedRecord = resolution;
          if (resolution.kind === "waiting") {
            pendingFeishuP2pDefaultTool = resolution.desiredTool;
          }
        }

        sessionId = resolvedRecord.sessionId;
        descriptionTool = resolvedRecord.tool;
        toolLabel = toolDisplayName(descriptionTool);
        // 确保内存状态在冷启动后恢复；bindChatToSession 是幂等的。
        if (!sessionInfoMap.has(chatId)) {
          sessionInfoMap.set(chatId, {
            sessionId,
            turnCount: record.turnCount ?? 0,
            lastContextTokens: record.lastContextTokens ?? 0,
            startTime: record.startTime ?? Date.now(),
            tool: descriptionTool,
          });
        }
        bindChatToSession(sessionId, chatId);
      }
    } catch (err) {
      console.log(
        `[${ts()}] [INFO] Cannot load registry for p2p ${chatId}: ${(err as Error).message}`,
      );
    }
  }

  if (wt) {
    let reply: string;
    try {
      reply = await executeWorktree({
        id: sessionId ?? "", tool: descriptionTool ?? "", chatId, platform, openId,
      }, wt);
    } catch (err) {
      reply = "工作树操作失败：" + (err as Error).message;
    }
    await platform.sendText(chatId, reply);
    return;
  }
  if (sessionId && switchingWorktree(sessionId)) {
    await platform.sendText(chatId, "工作树切换中，请稍后重试。");
    return;
  }
  if (isCommandText && /^\/person(?:\s|$)/i.test(text)) {
    const record = (await loadSessionRegistryForBinding())[chatId];
    const person = record?.person;
    if (platform.kind !== "feishu" || !person || !sessionId || record.sessionId !== sessionId) {
      await platform.sendText(chatId, "这不是员工群。请在飞书发送 /new person 用研 分析用户反馈。");
      return;
    }
    const args = text.slice("/person".length).trim();
    if (!args) {
      await platform.sendText(chatId, describePerson(person) + "\n工作目录：" + person.workspace +
        "\nAgent：" + toolLabel + "\n创建者可用 /person set 岗位 [职责] 调整。");
      return;
    }
    if (!/^set\s+/i.test(args)) {
      await platform.sendText(chatId, "用法：/person 或 /person set 岗位 [职责]");
      return;
    }
    if (!openId || person.ownerId !== openId || isSessionRunning(sessionId)) {
      await platform.sendText(chatId, "仅创建者可在员工空闲时调整岗位。");
      return;
    }
    let next: Position;
    try {
      next = parsePosition(args.slice(3));
    } catch (err) {
      await platform.sendText(chatId, (err as Error).message);
      return;
    }
    const chatName = sessionChatName(next.role, person.workspace);
    try {
      await recordSessionRegistry({
        chatId, sessionId, tool: record.tool, chatName, person: { ...person, ...next },
      });
    } catch {
      await platform.sendText(chatId, "岗位保存失败，原档案未修改。");
      return;
    }
    try {
      await platform.updateChatInfo(chatId, chatName, sessionPrefixForTool(record.tool) + " " + sessionId);
      await saveSessionTool(sessionId, record.tool, chatName);
    } catch {
      await platform.sendText(chatId, "档案已更新，但群名未能同步。");
      return;
    }
    await platform.sendText(chatId, "档案已更新，下轮生效。历史消息仍保留，可用 /forget 重置。\n" + describePerson(next));
    return;
  }

  if (thenCommand) {
    if (!sessionId || !descriptionTool) {
      if (
        chatType === "p2p" &&
        thenCommand.action === "add" &&
        (platform.kind === "wechat" || platform.kind === "feishu")
      ) {
        const tool = resolveDefaultAgentTool();
        try {
          const init = await initClaudeSession(tool, homedir());
          const switched = await switchChatBinding({
            chatId,
            chatType,
            oldSessionId: null,
            newSessionId: init.sessionId,
            tool,
            chatName: "私聊会话",
            newDescription: sessionPrefixForTool(tool) + " " + init.sessionId,
            updateChatInfoFn: (id, name, desc) => platform.updateChatInfo(id, name, desc),
          });
          if (!switched.ok) throw new Error("binding failed");
          sessionId = init.sessionId;
          descriptionTool = tool;
        } catch {
          await platform.sendText(chatId, "无法建立私聊会话，任务未入队。");
          return;
        }
      } else {
        await platform.sendText(chatId, "当前没有绑定会话。请先使用 /new 或在私聊发送 /then <任务>。");
        return;
      }
    }
    let response: string;
    try {
      response = thenQueue.command(
        { sessionId, tool: descriptionTool, chatId, openId, platform: platform.kind ?? "" },
        thenCommand,
      );
    } catch {
      response = "无法读写 /then 队列，未确认调度。请检查本机队列文件，避免重复提交。";
    }
    await platform.sendText(chatId, response).catch(() => {});
    return;
  }

  if (sessionId && descriptionTool && toolLabel) {
    if (compactCommand) {
      logTrace(tid, "BRANCH", { cmd: "/compact", sessionId, tool: descriptionTool });
      if (descriptionTool === "cursor") {
        await platform.sendText(
          chatId,
          "Cursor Agent CLI 无头模式暂不支持手动 /compact；上下文接近上限时底层仍会自动压缩。",
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "compact_unsupported", tool: descriptionTool });
        return;
      }
      if (descriptionTool === "dsh") {
        await platform.sendText(
          chatId,
          "DSH（DeepSeek Harness）当前 SDK 协议暂不支持手动 /compact；上下文达到阈值时底层仍会自动压缩。",
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "compact_unsupported", tool: descriptionTool });
        return;
      }
      if (descriptionTool === "codex" && compactCommand.instructions.trim()) {
        await platform.sendText(
          chatId,
          "Codex 原生手动压缩暂不支持附带自定义压缩说明，请直接发送 /compact。",
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "compact_invalid_args", tool: descriptionTool });
        return;
      }
      if (
        isSessionRunning(sessionId)
        || (isManagedGoalTool(descriptionTool) && managedGoals.isRunning(sessionId, descriptionTool))
      ) {
        await platform.sendText(
          chatId,
          "当前会话正在执行，请等待本轮结束或先发送 /stop 后再执行 /compact。",
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "compact_busy", sessionId, tool: descriptionTool });
        return;
      }
      try {
        const compactOutcome = await runAgentSession(
          sessionId,
          text,
          platform,
          chatId,
          msgTimestamp,
          descriptionTool,
          tid,
          { initiatorOpenId: openId, manualCompact: compactCommand },
        );
        logTrace(tid, "DONE", { outcome: "compact_done", sessionId, tool: descriptionTool, sessionOutcome: compactOutcome });
      } catch (err) {
        logTrace(tid, "DONE", { outcome: "compact_fail", sessionId, tool: descriptionTool, error: (err as Error).message });
        await platform.sendText(chatId, `手动压缩失败：${(err as Error).message}`).catch(() => {});
      }
      return;
    }

    if (codexGoalCommand) {
      if (descriptionTool === "antigravity") {
        const send = (message: string) => platform.sendText(chatId, message).catch(() => {});
        try {
          const action = codexGoalCommand.action;
          if (action === "get") {
            await send(describeAntigravityGoal(antigravityGoals.read(sessionId), isSessionRunning(sessionId)));
          } else if (action === "pause" || action === "resume") {
            await send("ChatCCC 尚未映射 Anti 原生 Goal 的暂停／恢复控制。用 /goal <目标> 明确重新启动；/goal clear 请求取消；/stop 立即中断本轮，但不等于原生目标已取消。");
          } else if (action === "clear") {
            const goal = antigravityGoals.read(sessionId);
            if (!goal) { thenQueue.clearGoal(sessionId,descriptionTool); await send(describeAntigravityGoal(null, isSessionRunning(sessionId))); return; }
            if (goal.status === "complete" || goal.status === "cancelled") {
              antigravityGoals.clearEnded(sessionId); thenQueue.clearGoal(sessionId,descriptionTool); await send("已清除本地已结束的 Antigravity Goal 记录。");
            } else if (isSessionRunning(sessionId)) {
              if (!pushInjection(sessionId, { text: ANTIGRAVITY_CANCEL_GOAL, chatId, openId, msgTimestamp, chatType, traceId: tid })) {
                await send("取消队列已满，未标记已取消。可用 /stop 立即中断本轮。"); return;
              }
              antigravityGoals.requestCancel(sessionId);
              await send("原生 Goal 取消请求已排队；收到原生取消标记后才显示 cancelled。/stop 可立即中断本轮。");
            } else {
              await runAgentSession(sessionId, ANTIGRAVITY_CANCEL_GOAL, platform, chatId, msgTimestamp, descriptionTool, tid, { initiatorOpenId: openId, nativeGoal: { action: "cancel" } });
            }
          } else if (isSessionRunning(sessionId)) {
            await send("当前 Anti 会话正在执行。请先等待本轮结束，或 /stop 后再设置新目标。");
          } else if (codexGoalCommand.action === "set") {
            if (!codexGoalCommand.objective.trim() || Array.from(codexGoalCommand.objective).length > 4000) throw new Error("目标需要 1 至 4000 个字符。");
            await runAgentSession(sessionId, text, platform, chatId, msgTimestamp, descriptionTool, tid, { initiatorOpenId: openId, nativeGoal: { action: "start", objective: codexGoalCommand.objective } });
          }
        } catch { await send("Antigravity 原生 Goal 操作失败；未确认完成或取消，请检查 CLI 与本机状态。"); }
        return;
      }
      if (isManagedGoalTool(descriptionTool)) {
        const id = sessionId;
        const tool = descriptionTool;
        const send = (message: string) => platform.sendText(chatId, message).catch(() => {});
        const action = codexGoalCommand.action;
        try {
          if (action === "get") {
            const goal = managedGoals.read(id, tool);
            await send(goal ? `目标：${goal.objective}\n状态：${goal.status} · 已执行 ${goal.rounds} 轮${goal.reason ? "\n" + goal.reason : ""}` : "当前会话没有目标。");
          } else if (action === "pause" || action === "clear") {
            if (action === "pause") managedGoals.pause(id, tool);
            else {managedGoals.clear(id, tool);thenQueue.clearGoal(id,tool);}
            await send(action === "pause" ? "目标已暂停续跑。正在执行的回合可用 /stop 停止。" : "目标已清除。");
          } else if (isSessionRunning(id) || managedGoals.isRunning(id, tool)) {
            await send("当前会话正在执行。请先暂停或等待本轮结束，再设置或恢复目标。");
          } else {
            const result = await managedGoals.start(id, tool, codexGoalCommand.action === "set"
              ? codexGoalCommand.objective : undefined, async prompt => {
              thenQueue.beginGoal(id,tool);
              if (isSafeMaintenanceAdmissionClosed()) return { outcome: "stopped", reply: "" };
              const before = await readStreamState(id);
              if (managedGoals.read(id, tool)?.status !== "active") return { outcome: "stopped", reply: "" };
              const outcome = await runAgentSession(id, prompt, platform, chatId, Date.now(), tool, tid, {
                initiatorOpenId: openId, managedGoal: true,
              });
              const state = await readStreamState(id);
              const fresh = state?.status === "done" && state.turnCount === (before?.turnCount ?? 0) + 1;
              return { outcome, reply: fresh ? state.finalReply : "" };
            });
            if(result.status==="cleared")thenQueue.clearGoal(id,tool);
            else settleThenGoal(id,tool,result.status==="complete");
            await send(`目标状态：${result.status} · 已执行 ${result.rounds} 轮${result.reason ? "\n" + result.reason : ""}`);
          }
        } catch (error) {
          if(action==="set"||action==="resume")pauseThen(id,tool,"目标启动或执行异常。");
          await send(`目标操作失败：${(error as Error).message}`);
        }
        return;
      }
      if (descriptionTool !== "codex") {
        await platform.sendText(chatId, "/goal 支持 Codex、Antigravity、Cursor、DeepCCC 和 DSH 会话。");
        return;
      }
      const { action } = codexGoalCommand;
      if (action === "get" || action === "pause" || action === "clear") {
        try {
          const goalReply=await createCodexAdapter().controlGoal(sessionId, action);
          if(action==="clear")thenQueue.clearGoal(sessionId,descriptionTool);
          await platform.sendText(chatId,goalReply);
        } catch {
          await platform.sendText(chatId, "Codex 目标操作失败，请检查目标状态和本机 Codex 版本。").catch(() => {});
        }
        return;
      }
      if (isSessionRunning(sessionId)) {
        await platform.sendText(chatId, "当前 Codex 会话正在执行。请等待本轮结束，或先发送 /stop，再设置或恢复目标。");
        return;
      }
    }
    // 有会话上下文 — 路由到命令处理或 prompt
    logTrace(tid, "BRANCH", { sessionId, tool: descriptionTool });
    const routeKind = isCommandText ? "command" : "prompt";
    const chatKind = chatType === "p2p" ? "p2p chat" : "session group";
    console.log(
      `[${ts()}] [ROUTE] ${toolLabel} ${chatKind} ${routeKind} detected, session=${sessionId} tool=${descriptionTool}`,
    );

    if (
      chatType !== "p2p" &&
      chatInfo &&
      isUntitledSessionChatName(chatInfo.name) &&
      (await fixedSessionChatName(chatId)) === null &&
      !isCommandText
    ) {
      const MAX_PREFIX = 10;
      const prefix = text.slice(0, MAX_PREFIX);
      const adapter = getAdapterForTool(descriptionTool, sessionId);
      const info = await adapter
        .getSessionInfo(sessionId)
        .catch(() => undefined);
      const sessionCwd = info?.cwd ?? (await getDefaultCwd(chatId));
      const newName = sessionChatName(prefix, sessionCwd);
      try {
        await platform.updateChatInfo(chatId, newName, description!);
        console.log(
          `[${ts()}] [RENAME] First message → group renamed to "${newName}"`,
        );
        await recordSessionRegistry({
          chatId,
          sessionId,
          tool: descriptionTool,
          chatName: newName,
        }).catch(() => {});
        await saveSessionTool(sessionId, descriptionTool, newName).catch(
          () => {},
        );
      } catch (err) {
        console.error(
          `[${ts()}] [RENAME] Failed: ${(err as Error).message}`,
        );
      }
    }

    // P2P：首条非指令消息只更新 registry 中的展示名，不修改私聊信息。
    if (
      chatType === "p2p" &&
      (platform.kind === "wechat" || platform.kind === "feishu") &&
      !isCommandText
    ) {
      try {
        const reg = await loadSessionRegistryForBinding();
        const rec = reg[chatId];
        if (
          rec &&
          rec.sessionId === sessionId &&
          rec.namePolicy !== "fixed" &&
          isUntitledSessionChatName(rec.chatName ?? "")
        ) {
          const MAX_PREFIX = 10;
          const prefix = text.slice(0, MAX_PREFIX);
          const adapter = getAdapterForTool(descriptionTool!, sessionId);
          const info = await adapter
            .getSessionInfo(sessionId)
            .catch(() => undefined);
          const sessionCwd =
            info?.cwd ?? (await getDefaultCwd(chatId));
          const newName2 = sessionChatName(prefix, sessionCwd);
          await recordSessionRegistry({
            chatId,
            sessionId,
            tool: descriptionTool!,
            chatName: newName2,
          }).catch(() => {});
          await saveSessionTool(sessionId, descriptionTool!, newName2).catch(
            () => {},
          );
          console.log(
            `[${ts()}] [RENAME] ${platform.kind} P2P → "${newName2}"`,
          );
        }
      } catch (err) {
        console.error(
          `[${ts()}] [RENAME] ${platform.kind} P2P failed: ${(err as Error).message}`,
        );
      }
    }

    // Display titles are independent from chatName. Preserve the existing IM
    // group-name behavior while giving session lists a durable user-facing title.
    if (!isCommandText) {
      try {
        const registry = await loadSessionRegistryForBinding();
        const current = registry[chatId];
        if (current && !current.displayTitle && current.namePolicy !== "fixed") {
          const displayTitle = sessionDisplayTitleFromPrompt(text);
          await recordSessionRegistry({
            chatId,
            sessionId,
            tool: descriptionTool,
            displayTitle,
          });
          await saveSessionPresentation(sessionId, { displayTitle });
        }
      } catch (err) {
        console.error(`[${ts()}] [SESSION-TITLE] auto title failed: ${(err as Error).message}`);
      }
    }

    if (isCommandText && textLower === "/stop") {
      logTrace(tid, "BRANCH", { cmd: "/stop" });
      pauseThen(sessionId,descriptionTool,"已收到 /stop。");
      if (isManagedGoalTool(descriptionTool)) {
        try { managedGoals.pause(sessionId, descriptionTool); }
        catch { console.warn("Failed to persist Goal pause"); }
      }
      if (stopSession(sessionId)) {
        console.log(`[${ts()}] [STOP] User sent /stop, session=${sessionId}`);
        logTrace(tid, "DONE", { outcome: "stop_requested" });
      } else {
        await platform
          .sendText(chatId, "当前没有正在进行的会话。")
          .catch(() => {});
        logTrace(tid, "DONE", { outcome: "stop_no_session" });
      }
      return;
    }

    if (isCommandText && textLower === "/cancel") {
      logTrace(tid, "BRANCH", { cmd: "/cancel" });
      const cancelledQueue = cancelQueuedMessage(sessionId);
      const cancelledInjections = clearInjections(sessionId);
      if (cancelledQueue || cancelledInjections) {
        console.log(`[${ts()}] [CANCEL] Queue cancelled for session=${sessionId}`);
        await platform.sendText(chatId, "已取消缓存队列与待注入的消息。").catch(() => {});
        logTrace(tid, "DONE", { outcome: "cancelled" });
      } else {
        await platform.sendText(chatId, "当前缓存队列中没有消息。").catch(() => {});
        logTrace(tid, "DONE", { outcome: "cancel_no_queue" });
      }
      return;
    }

    if (isCommandText && textLower === "/test") {
      logTrace(tid, "BRANCH", { cmd: "/test" });
      const tableHeaders = ["名称", "版本", "状态"];
      const tableRows = [
        ["ChatCCC", "0.2.96", "运行中"],
        ["Claude SDK", "0.50.0", "已连接"],
        ["Feishu API", "v1", "正常"],
      ];
      const mdTable = [
        `| ${tableHeaders.join(" | ")} |`,
        `| ${tableHeaders.map(() => "---").join(" | ")} |`,
        ...tableRows.map((row) => `| ${row.join(" | ")} |`),
      ].join("\n");

      if (platform.kind === "feishu") {
        try {
          const token = await getTenantAccessToken();
          const postContent: unknown[][] = [
            // 先尝试富文本表格
            [{ tag: "table", cells: [tableHeaders, ...tableRows] }],
            // 再用代码块包起来
            [{ tag: "text", text: `\n表格（代码块格式）：\n\`\`\`\n${mdTable}\n\`\`\`` }],
          ];
          await sendPostMessage(token, chatId, "测试表格", postContent);
        } catch (err) {
          console.error(`[${ts()}] [TEST] post message failed: ${(err as Error).message}`);
          // Fallback to markdown card
          await platform.sendText(chatId, `表格（代码块格式）：\n\`\`\`\n${mdTable}\n\`\`\``).catch(() => {});
        }
      } else {
        // WeChat / other platforms: just send code block
        await platform.sendText(chatId, `表格（代码块格式）：\n\`\`\`\n${mdTable}\n\`\`\``).catch(() => {});
      }
      logTrace(tid, "DONE", { outcome: "test" });
      return;
    }

    if (isCommandText && textLower === "/state") {
      logTrace(tid, "BRANCH", { cmd: "/state" });
      await sendStateCard(platform, chatId, sessionId, toolLabel, tid);
      return;
    }

    const renameMatch = isCommandText ? text.trim().match(/^\/rename(?:\s+(.+))?$/i) : null;
    if (renameMatch) {
      logTrace(tid, "BRANCH", { cmd: "/rename" });
      if (!renameMatch[1]) {
        const registry = await loadSessionRegistryForBinding();
        const currentTitle = registry[chatId]?.displayTitle || registry[chatId]?.chatName || "（未命名）";
        await platform.sendText(chatId, `当前会话标题：${currentTitle}\n用法：/rename 新名称`).catch(() => {});
        return;
      }
      try {
        const displayTitle = normalizeSessionDisplayTitle(renameMatch[1]);
        await recordSessionRegistry({ chatId, sessionId, tool: descriptionTool, displayTitle });
        await saveSessionPresentation(sessionId, { displayTitle });
        await platform.sendText(chatId, `会话标题已更新为：${displayTitle}\n群名保持不变。`).catch(() => {});
        logTrace(tid, "DONE", { outcome: "rename_session", displayTitle });
      } catch (err) {
        await platform.sendText(chatId, `会话重命名失败：${(err as Error).message}`).catch(() => {});
      }
      return;
    }

    if (isCommandText && ["/pin", "/unpin", "/archive", "/unarchive"].includes(textLower)) {
      const registry = await loadSessionRegistryForBinding();
      const current = registry[chatId];
      const pinned = textLower === "/pin" ? true : textLower === "/unpin" ? false : current?.pinned;
      const archivedAt = textLower === "/archive" ? Date.now() : textLower === "/unarchive" ? null : current?.archivedAt;
      await recordSessionRegistry({ chatId, sessionId, tool: descriptionTool, pinned, archivedAt });
      await saveSessionPresentation(sessionId, { pinned, archivedAt });
      const message = textLower === "/pin" ? "会话已置顶。"
        : textLower === "/unpin" ? "会话已取消置顶。"
          : textLower === "/archive" ? "会话已归档；可用 /sessions --archived 查看。"
            : "会话已取消归档。";
      await platform.sendText(chatId, message).catch(() => {});
      logTrace(tid, "DONE", { outcome: textLower.slice(1) });
      return;
    }

    if (isCommandText && (textLower === "/sessions" || textLower.startsWith("/sessions "))) {
      const listOptions = parseSessionsCommand(text);
      logTrace(tid, "BRANCH", { cmd: "/sessions", ...listOptions });
      const allSessions = await getAllSessionsStatus(listOptions);
      const orderedSessions = orderSessionsForCard(allSessions);
      sessionListViews.set(chatId, orderedSessions.map((session) => session.sessionId));
      const now = Date.now();
      const cardData = orderedSessions.map((s) => ({
        sessionId: s.sessionId,
        chatName: s.chatName,
        displayTitle: s.displayTitle,
        pinned: s.pinned,
        archivedAt: s.archivedAt,
        chatId: s.chatId,
        chatType: s.chatType,
        active: s.active,
        turnCount: s.turnCount,
        elapsedSeconds: s.active
          ? Math.floor((now - s.startTime) / 1000)
          : null,
        model: s.model,
        tool: s.tool,
      }));
      const card = buildSessionsCard(cardData, {
        defaultToolLabel: toolDisplayName(resolveDefaultAgentTool()),
        fixedPrivateSession: isFeishuP2p(platform, chatType),
      });
      const ok = await platform.sendRawCard(chatId, card);
      console.log(
        `[${ts()}] [SESSIONS] card sent, ok=${ok}, count=${cardData.length}`,
      );
      logTrace(tid, "DONE", { outcome: "sessions", ok, count: cardData.length });
      return;
    }

    if (isCommandText && textLower === "/forget") {
      logTrace(tid, "BRANCH", { cmd: "/forget" });
      let cwd: string;
      if (isFeishuP2p(platform, chatType)) {
        // 飞书私聊不支持切换工作目录。即使 /cd 已为后续 /new 群聊
        // 保存了其他默认目录，/forget 仍必须在运行 ChatCCC 的用户目录重建。
        cwd = homedir();
      } else {
        const adapter = getAdapterForTool(descriptionTool, sessionId);
        try {
          const info = await adapter.getSessionInfo(sessionId);
          cwd = info?.cwd ?? (await getDefaultCwd(chatId));
        } catch {
          cwd = await getDefaultCwd(chatId);
        }
      }

      // 第一步:创建新 session(此时尚未碰任何内存绑定,失败可直接返回,
      // 旧 session 状态完全保留)。
      let newSessionId: string;
      try {
        if (!isFeishuP2p(platform, chatType)) cwd = await sessionDirectory(descriptionTool, sessionId, cwd) ?? cwd;
        const init = await initClaudeSession(descriptionTool, cwd);
        newSessionId = init.sessionId;
      } catch (err) {
        logTrace(tid, "DONE", {
          outcome: "forget_session_fail",
          error: (err as Error).message,
        });
        await platform.sendCard(
          chatId,
          "Error",
          `Failed to create new session:\n${(err as Error).message}`,
          "red",
        );
        return;
      }

      // 第二步:事务式切换 chat 绑定
      const descPrefix = sessionPrefixForTool(descriptionTool);
      const fixedName = await fixedSessionChatName(chatId);
      const newName = fixedName ?? sessionChatName("新会话", cwd);
      const switchResult = await switchChatBinding({
        chatId,
        chatType,
        oldSessionId: sessionId,
        newSessionId,
        tool: descriptionTool,
        chatName: newName,
        namePolicy: fixedName ? "fixed" : "auto",
        newDescription: `${descPrefix} ${newSessionId}`,
        updateChatInfoFn: (cid, name, desc) =>
          platform.updateChatInfo(cid, name, desc),
      });
      if (!switchResult.ok) {
        logTrace(tid, "DONE", {
          outcome: "forget_update_chat_fail",
          error: switchResult.error?.message,
        });
        await platform.sendCard(
          chatId,
          "Error",
          `更新群描述失败,会话未切换(新 session 已创建但未启用):\n${switchResult.error?.message}`,
          "red",
        );
        return;
      }
      if (chatType !== "p2p") {
        console.log(
          `[${ts()}] [FORGET] Group updated: name="${newName}" desc="${descPrefix} ${newSessionId}"`,
        );
      }

      setChatAvatarForSession(platform, chatId, descriptionTool, "new", newSessionId).catch(() => {});

      await platform.sendCard(
        chatId,
        `${toolLabel} Session Reset`,
        `会话已重置为新的 **${toolLabel}** 会话。\n\n` +
          `**Session ID:** ${newSessionId}\n` +
          `**工作目录:** \`${cwd}\`${isFeishuP2p(platform, chatType) ? "（飞书私聊固定使用系统用户目录）" : "（沿用当前会话目录）"}\n\n` +
          `直接在这里发消息即可继续对话。\n` +
          `发送 **/cd** 可切换新建会话的默认目录。\n` +
          `发送 **/model** 查看或切换当前会话的模型。${fastHelpAfterModel(descriptionTool)}`,
        "green",
      );

      console.log(
        `[${ts()}] [FORGET] Session ${sessionId} → ${newSessionId} (same cwd=${cwd})`,
      );
      logTrace(tid, "DONE", { outcome: "forget", newSessionId, cwd });
      return;
    }

    if (isCommandText && textLower === "/deleteg") {
      logTrace(tid, "BRANCH", { cmd: "/deleteg" });
      if (chatType === "p2p") {
        await platform
          .sendText(chatId, "私聊无法使用 /deleteg，该指令仅用于群聊。")
          .catch(() => {});
        logTrace(tid, "DONE", { outcome: "deleteg_p2p" });
        return;
      }
      console.log(
        `[${ts()}] [DELETEG] Disbanding group chat ${chatId}, session=${sessionId}`,
      );

      // 先解绑 session（不删除 Agent 会话）
      unbindChatFromSession(sessionId, chatId);
      displayCards.delete(chatId);
      sessionInfoMap.delete(chatId);
      await removeSessionRegistryRecord(chatId);

      await platform
        .sendText(chatId, "群聊已解散，Agent 会话保留。")
        .catch(() => {});

      // 解散群聊
      try {
        await platform.disbandChat(chatId);
        console.log(`[${ts()}] [DELETEG] Group disbanded: ${chatId}`);
      } catch (err) {
        console.error(
          `[${ts()}] [DELETEG] Disband API failed: ${(err as Error).message}`,
        );
      }

      logTrace(tid, "DONE", { outcome: "deleteg", chatId, sessionId });
      return;
    }

    // /session <number>：切换到 /sessions 列表中的指定会话
    const sessionMatch = isCommandText ? textLower.match(/^\/session\s+(\d+)$/) : null;
    if (sessionMatch) {
      // 飞书私聊有自己唯一的常驻 session；历史群聊 session 只能回到对应群聊
      // 继续，禁止通过 /session 把它们重新绑定进私聊。
      if (isFeishuP2p(platform, chatType)) {
        await platform.sendCard(
          chatId,
          "/session",
          "飞书私聊不能通过 /session 切换到历史群聊会话；它会在下一条普通消息时跟随默认 Agent。请回到对应群聊继续，或发送 /new 新建群聊。",
          "yellow",
        );
        logTrace(tid, "DONE", { outcome: "session_switch_disabled_feishu_p2p" });
        return;
      }

      const index = parseInt(sessionMatch[1], 10) - 1;
      logTrace(tid, "BRANCH", { cmd: "/session", index: index + 1 });
      const viewIds = sessionListViews.get(chatId);
      const allSessions = await getAllSessionsStatus({ includeArchived: true, limit: 100 });
      const byId = new Map(allSessions.map((session) => [session.sessionId, session]));
      const ordered = viewIds !== undefined
        ? viewIds.map((sessionId) => byId.get(sessionId)).filter((session): session is SessionsListEntry => !!session)
        : orderSessionsForCard(allSessions.filter((session) => !session.archivedAt).slice(0, 20));
      if (ordered.length === 0) {
        await platform.sendCard(
          chatId,
          "/session",
          "暂无历史会话。",
          "yellow",
        );
        logTrace(tid, "DONE", { outcome: "session_no_sessions" });
        return;
      }
      if (index < 0 || index >= ordered.length) {
        await platform.sendCard(
          chatId,
          "/session",
          `序号超出范围，当前共 ${ordered.length} 个会话。`,
          "yellow",
        );
        logTrace(tid, "DONE", {
          outcome: "session_out_of_range",
          index: index + 1,
          total: ordered.length,
        });
        return;
      }
      const target = ordered[index];

      // 切换到当前已在使用的会话：no-op，避免解绑再重绑的抖动
      if (target.sessionId === sessionId) {
        await platform.sendCard(
          chatId,
          "/session",
          "已经是当前会话。",
          "green",
        );
        logTrace(tid, "DONE", { outcome: "session_already_current", sessionId });
        return;
      }

      const bindings = await loadSessionRegistryForBinding();
      if (bindings[chatId]?.person || Object.values(bindings).some(r => r.sessionId === target.sessionId && r.person)) {
        await platform.sendText(chatId, "员工有独立会话，请在对应员工群沟通；重置上下文请用 /forget。");
        return;
      }

      const targetAdapter = getAdapterForTool(target.tool, target.sessionId);
      let cwd2: string;
      try {
        const targetInfo = await targetAdapter.getSessionInfo(
          target.sessionId,
        );
        cwd2 = targetInfo?.cwd ?? (await getDefaultCwd(chatId));
      } catch {
        cwd2 = await getDefaultCwd(chatId);
      }

      const descPrefix2 = sessionPrefixForTool(target.tool);
      const fixedName2 = await fixedSessionChatName(chatId);
      const newName2 = fixedName2 ?? (target.chatName || sessionChatName("新会话", cwd2));
      const switchResult = await switchChatBinding({
        chatId,
        chatType,
        oldSessionId: sessionId,
        newSessionId: target.sessionId,
        tool: target.tool,
        chatName: newName2,
        namePolicy: fixedName2 ? "fixed" : "auto",
        displayTitle: target.displayTitle,
        pinned: target.pinned,
        archivedAt: target.archivedAt ?? null,
        newDescription: `${descPrefix2} ${target.sessionId}`,
        initialTurnCount: target.turnCount,
        initialContextTokens: 0,
        updateChatInfoFn: (cid, name, desc) =>
          platform.updateChatInfo(cid, name, desc),
      });
      if (!switchResult.ok) {
        logTrace(tid, "DONE", {
          outcome: "session_update_chat_fail",
          error: switchResult.error?.message,
        });
        await platform.sendCard(
          chatId,
          "Error",
          `更新群描述失败,会话未切换:\n${switchResult.error?.message}`,
          "red",
        );
        return;
      }
      if (chatType !== "p2p") {
        console.log(
          `[${ts()}] [SESSION] Switched to session ${target.sessionId} (#${index + 1}), name="${newName2}"`,
        );
      }

      setChatAvatarForSession(platform, chatId, target.tool, "new", target.sessionId).catch(() => {});

      const targetToolLabel = toolDisplayName(target.tool);
      const busyNote = isSessionRunning(target.sessionId)
        ? "\n\n⚠️ 该会话当前正在生成中，请等待完成后再发送消息。"
        : "";
      await platform.sendCard(
        chatId,
        `${targetToolLabel} Session Switched`,
        `已切换到 **${targetToolLabel}** 会话。\n\n` +
          `**序号:** ${index + 1}\n` +
          `**Session ID:** ${target.sessionId}\n` +
          `**工作目录:** \`${cwd2}\`\n\n` +
          `直接在这里发消息即可继续对话。\n` +
          `发送 **/model** 查看或切换当前会话的模型。${fastHelpAfterModel(descriptionTool)}${busyNote}`,
        "green",
      );

      logTrace(tid, "DONE", {
        outcome: "session_switch",
        sessionId: target.sessionId,
        index: index + 1,
        cwd: cwd2,
      });
      return;
    }

    if (isCommandText && (textLower === "/fast" || textLower.startsWith("/fast "))) {
      const fastArg = text.slice(5).trim().toLowerCase();
      logTrace(tid, "BRANCH", { cmd: "/fast", arg: fastArg, sessionId, tool: descriptionTool });

      if (descriptionTool !== "codex") {
        const msg = `当前 ${toolLabel} 会话不支持 Fast 模式；/fast 仅适用于 Codex。`;
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "Codex Fast 模式", msg, "yellow")
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "fast_unsupported", tool: descriptionTool });
        return;
      }

      if (fastArg && fastArg !== "on" && fastArg !== "off") {
        const msg = "用法: /fast、/fast on 或 /fast off";
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "Codex Fast 模式", msg, "yellow")
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "fast_invalid", arg: fastArg });
        return;
      }

      if (fastArg) {
        setSessionFastModeOverride(sessionId, fastArg === "on");
      }
      const enabled = getEffectiveFastModeForTool("codex", sessionId);
      await sendFastModeStatus(platform, chatId, enabled).catch(() => {});
      if (fastArg) {
        const avatarStatus = isSessionRunning(sessionId) ? "busy" : "idle";
        await platform.setChatAvatar(chatId, "codex", avatarStatus, { fastMode: enabled }).catch((err) => {
          console.warn(`[${ts()}] [AVATAR] Fast mode refresh failed: chatId=${chatId} ${(err as Error).message}`);
        });
      }
      logTrace(tid, "DONE", {
        outcome: fastArg ? "fast_switched" : "fast_query",
        enabled,
        sessionId,
      });
      return;
    }

    // /model clear — 清除当前 session 的模型覆盖
    if (isCommandText && textLower === "/model clear") {
      logTrace(tid, "BRANCH", { cmd: "/model clear", sessionId });
      clearSessionModelOverride(sessionId);
      const defaultModel = getEffectiveModelForTool(descriptionTool);
      const toolLabel = toolDisplayName(descriptionTool);
      const msg = `已清除当前 ${toolLabel} 会话的模型覆盖，恢复使用: \`${defaultModel || "(未指定)"}\``;
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "模型切换", msg, "green")
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "model_cleared", sessionId, tool: descriptionTool });
      return;
    }

    // /model <name> — 切换当前 session 的模型（支持所有 agent，模糊匹配）
    if (isCommandText && textLower.startsWith("/model ")) {
      const modelArg = text.slice(7).trim();
      if (!modelArg) return; // 纯 "/model " 不处理，交给上面的 /model 分支
      logTrace(tid, "BRANCH", { cmd: "/model", arg: modelArg, sessionId, tool: descriptionTool });

      const models = getAllModelsForTool(descriptionTool as AgentTool);
      const toolLabel = toolDisplayName(descriptionTool);

      // 查找目标模型：精确匹配优先，否则子串匹配（模型名越短越优先）
      const target = findModelMatch(modelArg, models);

      if (!target) {
        const msg = models.length > 0
          ? `未找到匹配 "${modelArg}" 的模型。当前 ${toolLabel} 可选模型:\n${models.map(m => `  \`${m}\``).join("\n")}`
          : `当前 ${toolLabel} 没有可切换的模型。请在 config.json 中配置模型字段。`;
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "模型切换", msg, "red")
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "model_not_found", arg: modelArg, tool: descriptionTool });
        return;
      }

      setSessionModelOverride(sessionId, target);
      const msg = `已切换当前 ${toolLabel} 会话模型为: \`${target}\``;
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "模型切换", msg, "green")
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "model_switched", arg: modelArg, target, sessionId, tool: descriptionTool });
      return;
    }

    // /model — 查看当前会话的可用模型（根据会话 Agent 类型）
    if (isCommandText && textLower === "/model") {
      logTrace(tid, "BRANCH", { cmd: "/model", sessionId, tool: descriptionTool });
      const models = getAllModelsForTool(descriptionTool as AgentTool);
      const currentModel = getEffectiveModelForTool(descriptionTool, sessionId);

      if (platform.kind === "wechat") {
        const lines = [currentModel ? `当前模型 (${toolLabel}): ${currentModel}` : `当前模型 (${toolLabel}): 未指定`];
        if (models.length > 0) {
          lines.push("", "可切换模型:");
          for (const m of models) lines.push(`  ${m}`);
          lines.push("", "输入 /model <模型名> 切换模型");
        } else {
          lines.push("", "没有可切换的模型。请在 config.json 中配置模型字段。");
        }
        if (descriptionTool === "codex") {
          lines.push("输入 /fast 查看或切换当前会话的 Fast 模式");
        }
        await platform.sendText(chatId, lines.join("\n")).catch(() => {});
      } else {
        const card = buildModelCard(currentModel, models, descriptionTool);
        await platform.sendRawCard(chatId, card);
      }
      logTrace(tid, "DONE", { outcome: "model_query", tool: descriptionTool });
      return;
    }

    // /git <args>：在「当前会话工作目录」执行 git 命令
    if (isCommandText && textLower === "/effort clear") {
      logTrace(tid, "BRANCH", { cmd: "/effort clear", sessionId, tool: descriptionTool });
      const efforts = getAllEffortsForTool(descriptionTool as AgentTool);
      const toolLabel = toolDisplayName(descriptionTool);
      if (efforts.length === 0) {
        const msg = `当前 ${toolLabel} 不支持 effort 切换。`;
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "Effort 切换", msg, "red")
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "effort_unsupported", tool: descriptionTool });
        return;
      }

      clearSessionEffortOverride(sessionId);
      const defaultEffort = getDefaultEffortForTool(descriptionTool as AgentTool);
      const msg = `已清除当前 ${toolLabel} 会话的 effort 覆盖，恢复使用: \`${defaultEffort || "(未指定)"}\``;
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "Effort 切换", msg, "green")
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "effort_cleared", sessionId, tool: descriptionTool });
      return;
    }

    if (isCommandText && textLower.startsWith("/effort ")) {
      const effortArg = text.slice(8).trim();
      if (!effortArg) return;
      logTrace(tid, "BRANCH", { cmd: "/effort", arg: effortArg, sessionId, tool: descriptionTool });

      const efforts = getAllEffortsForTool(descriptionTool as AgentTool);
      const toolLabel = toolDisplayName(descriptionTool);
      if (efforts.length === 0) {
        const msg = `当前 ${toolLabel} 不支持 effort 切换。`;
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "Effort 切换", msg, "red")
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "effort_unsupported", tool: descriptionTool });
        return;
      }

      const target = findModelMatch(effortArg, efforts);
      if (!target) {
        const msg = `未找到匹配 "${effortArg}" 的 effort。当前 ${toolLabel} 可选 effort:\n${efforts.map(e => `  \`${e}\``).join("\n")}`;
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "Effort 切换", msg, "red")
        ).catch(() => {});
        logTrace(tid, "DONE", { outcome: "effort_not_found", arg: effortArg, tool: descriptionTool });
        return;
      }

      setSessionEffortOverride(sessionId, target);
      const msg = `已切换当前 ${toolLabel} 会话 effort 为: \`${target}\``;
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "Effort 切换", msg, "green")
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "effort_switched", arg: effortArg, target, sessionId, tool: descriptionTool });
      return;
    }

    if (isCommandText && textLower === "/effort") {
      logTrace(tid, "BRANCH", { cmd: "/effort", sessionId, tool: descriptionTool });
      const efforts = getAllEffortsForTool(descriptionTool as AgentTool);
      const currentEffort = getEffectiveEffortForTool(descriptionTool, sessionId);
      const toolLabel = toolDisplayName(descriptionTool);

      if (efforts.length === 0) {
        const msg = `当前 ${toolLabel} 不支持 effort 切换。`;
        await (platform.kind === "wechat"
          ? platform.sendText(chatId, msg)
          : platform.sendCard(chatId, "Effort 切换", msg, "red")
        ).catch(() => {});
      } else if (platform.kind === "wechat") {
        const lines = [currentEffort ? `当前 effort (${toolLabel}): ${currentEffort}` : `当前 effort (${toolLabel}): 未指定`];
        lines.push("", "可切换 effort:");
        for (const e of efforts) lines.push(`  ${e}`);
        lines.push("", "输入 /effort <effort> 切换 effort");
        await platform.sendText(chatId, lines.join("\n")).catch(() => {});
      } else {
        const card = buildEffortCard(currentEffort, efforts, descriptionTool);
        await platform.sendRawCard(chatId, card);
      }
      logTrace(tid, "DONE", { outcome: "effort_query", tool: descriptionTool });
      return;
    }

    if (isCommandText && (textLower.startsWith("/git ") || textLower === "/git")) {
      const args = text === "/git" ? "" : text.slice(5).trim();
      logTrace(tid, "BRANCH", { cmd: "/git", args: args || "(none)" });
      if (!args) {
        logTrace(tid, "DONE", { outcome: "git_no_args" });
        await platform.sendCard(
          chatId,
          "/git",
          "用法：`/git <子命令> [参数]`，例如 `/git status`、`/git log --oneline -n 5`。",
          "yellow",
        );
        return;
      }

      const adapter = getAdapterForTool(descriptionTool, sessionId);
      let cwd: string | undefined;
      try {
        const info = await adapter.getSessionInfo(sessionId);
        cwd = await sessionDirectory(descriptionTool, sessionId, info?.cwd);
      } catch (err) {
        console.error(
          `[${ts()}] [GIT] getSessionInfo FAIL: ${(err as Error).message}`,
        );
      }
      if (!cwd) {
        logTrace(tid, "DONE", { outcome: "git_no_cwd", tool: descriptionTool });
        const isCursor = descriptionTool === "cursor";
        const hint = isCursor
          ? "无法获取当前 Cursor 会话的工作目录（缺少 sessionId→cwd 持久化映射）。请先在本群发送一条普通消息（让 adapter 从 cursor-agent 流中自动补回 cwd），然后再试 /git；若仍失败，可用 /new 重建会话。"
          : `无法获取当前会话的工作目录（${toolLabel} adapter 未返回 cwd）。请先与 AI 对话一次再试，或检查会话是否仍存在。`;
        await platform.sendCard(chatId, "/git", hint, "red");
        return;
      }

      console.log(
        `[${ts()}] [GIT] chat=${chatId} cwd=${cwd} cmd="git ${args}" timeoutMs=${GIT_TIMEOUT_MS}`,
      );
      const effectiveGitArgs = descriptionTool === "ccc"
        ? withGitCoAuthor(`git ${args}`, {
            ...deepCccConfig.git.coAuthor,
            enabled: config.ccc.gitCoAuthor ?? deepCccConfig.git.coAuthor.enabled,
          }).slice(4)
        : args;
      const result = await runGitCommand(effectiveGitArgs, cwd, {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      console.log(
        `[${ts()}] [GIT] exitCode=${result.exitCode}, durationMs=${result.durationMs}, truncated=${result.truncated}, timedOut=${result.timedOut}`,
      );
      const content = formatGitResult(args, cwd, result);
      const template = gitResultHeaderTemplate(result);
      await platform.sendCard(chatId, "/git 输出", content, template);
      logTrace(tid, "DONE", {
        outcome: "git_result",
        exitCode: result.exitCode,
        durationMs: result.durationMs,
      });
      return;
    }

    const lastTs = lastMsgTimestamps.get(chatId);
    if (lastTs !== undefined && msgTimestamp <= lastTs) {
      logTrace(tid, "DONE", {
        outcome: "skip_old_message_no_session",
        msgTimestamp,
        lastTimestamp: lastTs,
      });
      console.log(
        `[${ts()}] [SKIP] Older message (${msgTimestamp} <= ${lastTs}), no active session, ignoring`,
      );
      return;
    }

    // 并发检查：同一 session 只能有一个活跃 prompt，多余消息进入队列
    if (isSessionRunning(sessionId)) {
      // ccc、codex、Antigravity 支持协作式注入：运行期新消息进入注入队列，
      // 由 drainInput 在每个 model step 边界逐条吸收进当前 turn（不新开 turn）。
      // 其他 agent 保持整轮队列。
      if (descriptionTool === "ccc" || descriptionTool === "codex" || descriptionTool === "antigravity") {
        const injected = pushInjection(sessionId, {
          text: promptText, chatId, openId, msgTimestamp, chatType, traceId: tid,
        });
        if (injected) {
          logTrace(tid, "INJECT_QUEUED", { sessionId });
          console.log(
            `[${ts()}] [INJECT_QUEUED] Session ${sessionId} (${descriptionTool}) busy, message from chat ${chatId} queued for step-boundary injection`,
          );
          if (platform.kind === "wechat") {
            await platform.sendText(chatId, "当前会话正在生成中，你的消息会在当前步骤结束后注入本轮处理。").catch(() => {});
          } else {
            await platform.sendRawCard(chatId, buildInjectionQueuedCard(text)).catch(() => {});
          }
        } else {
          logTrace(tid, "INJECT_QUEUE_FULL", { sessionId });
          console.log(
            `[${ts()}] [INJECT_QUEUE_FULL] Session ${sessionId} (${descriptionTool}) injection queue full, rejecting message from chat ${chatId}`,
          );
          if (platform.kind === "wechat") {
            await platform.sendText(chatId, "当前待注入消息过多，请等待或发送 /stop（停止生成）或 /cancel（清空注入）。").catch(() => {});
          } else {
            await platform.sendRawCard(chatId, buildInjectionQueueFullCard()).catch(() => {});
          }
        }
        return;
      }

      const queued = enqueueMessage(sessionId, {
        text: promptText, chatId, openId, msgTimestamp, chatType, traceId: tid,
      });
      if (queued) {
        logTrace(tid, "QUEUED", { sessionId });
        console.log(
          `[${ts()}] [QUEUED] Session ${sessionId} is busy, message from chat ${chatId} enqueued`,
        );
        if (platform.kind === "wechat") {
          await platform.sendText(chatId, "当前会话正在生成中，你的消息已进入缓存队列，生成完成后会立即处理。发送 /cancel 可取消缓存。").catch(() => {});
        } else {
          if (isFeishuP2p(platform, chatType) && pendingFeishuP2pDefaultTool) {
            const currentLabel = toolDisplayName(descriptionTool);
            const desiredLabel = toolDisplayName(pendingFeishuP2pDefaultTool);
            await platform.sendCard(
              chatId,
              "Agent 切换等待中",
              `当前 ${currentLabel} 正在生成；完成后会切换到 ${desiredLabel}，并用新的空会话处理这条消息。\n\n发送 **/cancel** 可取消缓存。`,
              "blue",
            ).catch(() => {});
          } else {
            await platform.sendRawCard(chatId, buildQueuedCard(text)).catch(() => {});
          }
        }
      } else {
        logTrace(tid, "QUEUE_FULL", { sessionId });
        console.log(
          `[${ts()}] [QUEUE_FULL] Session ${sessionId} queue full, rejecting message from chat ${chatId}`,
        );
        if (platform.kind === "wechat") {
          await platform.sendText(chatId, "当前缓存队列中已有消息等待处理，请等待或发送 /stop（停止生成）或 /cancel（取消缓存）。").catch(() => {});
        } else {
          await platform.sendRawCard(chatId, buildQueueFullCard()).catch(() => {});
        }
      }
      return;
    }

    if (shouldSendWechatProcessingAck(platform, isCommandText, chatType)) {
      await platform.sendText(chatId, "生成中...").catch(() => {});
    }

    try {
      logTrace(tid, "RESUME", { sessionId, tool: descriptionTool });
      const resumeOutcome = await resumeAndPrompt(
        sessionId,
        promptText,
        platform,
        chatId,
        msgTimestamp,
        descriptionTool,
        tid,
        openId,
        codexGoalCommand?.action === "set" || codexGoalCommand?.action === "resume"
          ? codexGoalCommand : undefined,
      );
      if (resumeOutcome === "error") {
        logTrace(tid, "DONE", { outcome: "resume_error", sessionId });
        console.error(`[${ts()}] [RESUME] Session ${sessionId} ended with an Agent error`);
      } else {
        logTrace(tid, "DONE", { outcome: "resume_done", sessionId, sessionOutcome: resumeOutcome });
        console.log(`[${ts()}] [RESUME] Session ${sessionId} done (${resumeOutcome})`);
      }
    } catch (err) {
      logTrace(tid, "DONE", {
        outcome: "resume_fail",
        error: (err as Error).message,
      });
      console.error(`[${ts()}] [RESUME] FAIL: ${(err as Error).message}`);
      fileLog.flush();
      await platform.sendCard(
        chatId,
        "Error",
        `Failed to resume ${toolLabel} session:\n${(err as Error).message}`,
        "red",
      );
    }
    return;
  }

  if (compactCommand) {
    await platform.sendText(
      chatId,
      "当前没有绑定会话。请先使用 /new 创建会话并完成至少一轮对话后再使用 /compact。",
    ).catch(() => {});
    logTrace(tid, "DONE", { outcome: "compact_no_session" });
    return;
  }

  if (codexGoalCommand) {
    await platform.sendText(chatId, "请先进入 Codex、Antigravity、Cursor、DeepCCC 或 DSH 会话，再使用 /goal。");
    return;
  }

  if (isCommandText && (textLower === "/fast" || textLower.startsWith("/fast "))) {
    const defaultTool = resolveDefaultAgentTool();
    const fastArg = text.slice(5).trim().toLowerCase();
    if (defaultTool !== "codex") {
      const msg = `当前默认 Agent (${toolDisplayName(defaultTool)}) 不支持 Fast 模式；/fast 仅适用于 Codex。`;
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "Codex Fast 模式", msg, "yellow")
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "fast_unsupported", defaultTool });
      return;
    }
    if (fastArg) {
      const msg = "当前没有绑定 Codex 会话，无法设置会话覆盖。请先创建或进入 Codex 会话；全局默认值可在 Web UI 中设置。";
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "Codex Fast 模式", msg, "yellow")
      ).catch(() => {});
      logTrace(tid, "DONE", { outcome: "fast_no_session", arg: fastArg });
      return;
    }
    const enabled = getEffectiveFastModeForTool("codex");
    await sendFastModeStatus(platform, chatId, enabled).catch(() => {});
    logTrace(tid, "DONE", { outcome: "fast_query", enabled, defaultTool });
    return;
  }

  // 无会话上下文 → 检查是否是 /model 查询
  if (isCommandText && textLower === "/model") {
    const defaultTool = resolveDefaultAgentTool();
    const models = getAllModelsForTool(defaultTool);
    let currentModel = "";
    if (defaultTool === "cursor") currentModel = config.cursor.model;
    else if (defaultTool === "codex") currentModel = config.codex.model;
    else if (defaultTool === "ccc") currentModel = config.ccc.model;
    else if (defaultTool === "dsh") currentModel = config.dsh.model;
    else if (defaultTool === "antigravity") currentModel = config.antigravity?.model || "";
    else currentModel = CLAUDE_MODEL;

    if (platform.kind === "wechat") {
      const lines = [currentModel ? `当前模型 (${defaultTool}): ${currentModel}` : `当前模型 (${defaultTool}): 未指定`];
      if (models.length > 0) {
        lines.push("", "可切换模型:");
        for (const m of models) lines.push(`  ${m}`);
        lines.push("", "在会话中输入 /model <模型名> 切换模型");
      } else {
        lines.push("", "没有可切换的模型。请在 config.json 中配置模型字段。");
      }
      if (defaultTool === "codex") {
        lines.push("输入 /fast 查看当前 Codex Fast 模式");
      }
      await platform.sendText(chatId, lines.join("\n")).catch(() => {});
    } else {
      const card = buildModelCard(currentModel, models, defaultTool);
      await platform.sendRawCard(chatId, card);
    }
    logTrace(tid, "DONE", { outcome: "model_query", defaultTool });
    return;
  }

  // A private /state query is useful even before the first Agent session exists.
  // Keep it read-only and render the same status-card shape as established chats.
  if (isCommandText && textLower === "/state" && isFeishuP2p(platform, chatType)) {
    logTrace(tid, "BRANCH", { cmd: "/state", scope: "unbound_p2p" });
    await sendStateCard(
      platform,
      chatId,
      null,
      toolDisplayName(resolveDefaultAgentTool()),
      tid,
    );
    return;
  }

  // 无会话上下文 → /sessions 仍是有效指令，不触发飞书私聊自动建群。
  if (isCommandText && textLower === "/effort") {
    const defaultTool = resolveDefaultAgentTool();
    const efforts = getAllEffortsForTool(defaultTool);
    const currentEffort = getDefaultEffortForTool(defaultTool);
    const toolLabel = toolDisplayName(defaultTool);

    if (efforts.length === 0) {
      const msg = `当前默认 agent (${toolLabel}) 不支持 effort 切换。`;
      await (platform.kind === "wechat"
        ? platform.sendText(chatId, msg)
        : platform.sendCard(chatId, "Effort 切换", msg, "red")
      ).catch(() => {});
    } else if (platform.kind === "wechat") {
      const lines = [currentEffort ? `当前默认 effort (${toolLabel}): ${currentEffort}` : `当前默认 effort (${toolLabel}): 未指定`];
      lines.push("", "可切换 effort:");
      for (const e of efforts) lines.push(`  ${e}`);
      lines.push("", "在会话中输入 /effort <effort> 切换 effort");
      await platform.sendText(chatId, lines.join("\n")).catch(() => {});
    } else {
      const card = buildEffortCard(currentEffort, efforts, defaultTool);
      await platform.sendRawCard(chatId, card);
    }
    logTrace(tid, "DONE", { outcome: "effort_query", defaultTool });
    return;
  }

  if (isCommandText && textLower.startsWith("/effort ")) {
    const defaultTool = resolveDefaultAgentTool();
    const toolLabel = toolDisplayName(defaultTool);
    const msg = `当前没有绑定会话。请先进入 Claude/Codex 会话，再输入 /effort <effort> 切换当前会话的 effort。当前默认 agent: ${toolLabel}`;
    await (platform.kind === "wechat"
      ? platform.sendText(chatId, msg)
      : platform.sendCard(chatId, "Effort 切换", msg, "yellow")
    ).catch(() => {});
    logTrace(tid, "DONE", { outcome: "effort_no_session", defaultTool });
    return;
  }

  if (isCommandText && (/^\/rename(?:\s|$)/.test(textLower) || ["/pin", "/unpin", "/archive", "/unarchive"].includes(textLower))) {
    await platform.sendText(chatId, "当前没有绑定会话。请进入具体会话后再修改标题、置顶或归档状态。").catch(() => {});
    logTrace(tid, "DONE", { outcome: "session_presentation_no_session" });
    return;
  }

  if (isCommandText && (textLower === "/sessions" || textLower.startsWith("/sessions "))) {
    const listOptions = parseSessionsCommand(text);
    logTrace(tid, "BRANCH", { cmd: "/sessions", scope: "global", ...listOptions });
    const allSessions = await getAllSessionsStatus(listOptions);
    const orderedSessions = orderSessionsForCard(allSessions);
    sessionListViews.set(chatId, orderedSessions.map((session) => session.sessionId));
    const now = Date.now();
    const cardData = orderedSessions.map((s) => ({
      sessionId: s.sessionId,
      chatName: s.chatName,
      displayTitle: s.displayTitle,
      pinned: s.pinned,
      archivedAt: s.archivedAt,
      chatId: s.chatId,
      chatType: s.chatType,
      active: s.active,
      turnCount: s.turnCount,
      elapsedSeconds: s.active
        ? Math.floor((now - s.startTime) / 1000)
        : null,
      model: s.model,
      tool: s.tool,
    }));
    const card = buildSessionsCard(cardData, {
      defaultToolLabel: toolDisplayName(resolveDefaultAgentTool()),
      fixedPrivateSession: isFeishuP2p(platform, chatType),
    });
    const ok = await platform.sendRawCard(chatId, card);
    console.log(
      `[${ts()}] [SESSIONS] card sent, ok=${ok}, count=${cardData.length}`,
    );
    logTrace(tid, "DONE", { outcome: "sessions", ok, count: cardData.length });
    return;
  }

  // 飞书私聊普通消息：首次使用时在当前私聊创建并持久化一个专属 session，
  // 随后的消息会在上面的 registry 路由中继续该 session。只有显式 /new 才建群。
  if (isFeishuP2p(platform, chatType) && !isCommandText) {
    const tool = resolveDefaultAgentTool();
    const toolLabel = toolDisplayName(tool);
    // 私聊 cwd 故意不读取 /cd 的 chatId 默认值：/cd 只为之后显式
    // /new 创建的群聊服务，飞书私聊始终从 ChatCCC 运行账号的用户目录启动。
    const cwd = homedir();
    logTrace(tid, "BRANCH", { cmd: "auto_new_feishu_p2p", tool, cwd });

    try {
      const init = await initClaudeSession(tool, cwd);
      const sessionId = init.sessionId;
      const chatName = sessionChatName(text.slice(0, 10) || "私聊会话", cwd);
      const switchResult = await switchChatBinding({
        chatId,
        chatType,
        oldSessionId: null,
        newSessionId: sessionId,
        tool,
        chatName,
        newDescription: `${sessionPrefixForTool(tool)} ${sessionId}`,
        updateChatInfoFn: (cid, name, desc) =>
          platform.updateChatInfo(cid, name, desc),
      });
      if (!switchResult.ok) {
        throw switchResult.error ?? new Error("Failed to bind Feishu private session");
      }

      await resumeAndPrompt(
        sessionId,
        promptText,
        platform,
        chatId,
        msgTimestamp,
        tool,
        tid,
        openId,
      );
      logTrace(tid, "DONE", {
        outcome: "auto_new_feishu_p2p_prompt_done",
        chatId,
        sessionId,
        tool,
        cwd,
      });
    } catch (err) {
      console.error(`[${ts()}] [AUTO-P2P] FAIL: ${(err as Error).message}`);
      logTrace(tid, "DONE", {
        outcome: "auto_new_feishu_p2p_fail",
        error: (err as Error).message,
      });
      await platform.sendCard(
        chatId,
        "Error",
        `Failed to create ${toolLabel} private session:\n${(err as Error).message}`,
        "red",
      );
    }
    return;
  }

  // 无会话上下文 → help card
  logTrace(tid, "SEND", { method: "help_card", chatId });
  const card = buildHelpCard(text, { defaultToolLabel: toolDisplayName(resolveDefaultAgentTool()) });
  const ok = await platform.sendRawCard(chatId, card);
  if (!ok) {
    console.error(`[${ts()}] [SEND] help_card FAIL: chatId=${chatId}`);
    logTrace(tid, "DONE", { outcome: "help_card_fail" });
  } else {
    console.log(`[${ts()}] [SEND] help_card OK: chatId=${chatId}`);
    logTrace(tid, "DONE", { outcome: "help_card_sent" });
  }
}
