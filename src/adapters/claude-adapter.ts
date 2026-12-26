import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  CreateSessionResult,
  SessionInfo,
  ToolAdapter,
  ToolPromptOptions,
  UnifiedBlock,
  UnifiedStreamMessage,
} from "./adapter-interface.ts";
import { parseUserCommand } from "./adapter-interface.ts";
import { samePath } from "../git-worktree.ts";
import { createTurnCompletion } from "./turn-completion.ts";
import { sanitizeTerminalErrorDetail } from "../terminal-error.ts";
import { CHATCCC_PORT, config, PROJECT_ROOT, RAW_STREAM_LOGS_DIR } from "../config.ts";
import {
  defaultClaudeSessionMetaStore,
  type ClaudeSessionMetaStore,
} from "./claude-session-meta-store.ts";
import {
  createRawStreamLog,
  type RawStreamLogHandle,
} from "./raw-stream-log.ts";
import { engineManager } from "../engines/engine-specs.ts";

const CLAUDE_SPECIFIC_PROMPT_PATH = join(
  PROJECT_ROOT,
  "agent-prompts",
  "claude_specific.md",
);

type SettingSource = "user" | "project" | "local";

interface SdkContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  query?: string;
  [key: string]: unknown;
}

interface SdkMessageLike {
  parent_tool_use_id?: string | null;
  status?: "compacting" | null;
  event?: {
    type?: string;
    content_block?: { type?: string };
    delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string };
  };
  type?: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  errors?: unknown;
  message?: { content?: SdkContentBlock[] };
  compact_metadata?: {
    trigger?: "manual" | "auto";
    pre_tokens?: number;
    post_tokens?: number;
  };
  session_id?: string;
  model?: string;
  cwd?: string;
}

export interface ClaudeAdapterOptions {
  model: string;
  subagentModel?: string;
  effort: string;
  apiKey?: string;
  baseUrl?: string;
  isEmpty: (value: string) => boolean;
  metaStore?: ClaudeSessionMetaStore;
  maxTurn?: number;
}

export function buildSdkEnv(
  subagentModel: string | undefined,
  apiKey: string | undefined,
  baseUrl: string | undefined,
): Record<string, string | undefined> | undefined {
  const subagentModelTrim = (subagentModel ?? "").trim();
  const apiKeyTrim = (apiKey ?? "").trim();
  const baseUrlTrim = (baseUrl ?? "").trim();

  const env: Record<string, string | undefined> = { ...process.env };
  let mutated = preferGitBashOnWindows(env);

  // Claude Code 2.1.136+ 会在每次请求中注入 x-anthropic-billing-header，
  // 导致 prompt 前缀变化、缓存命中率急剧下降。设为 0 关闭。
  env.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";
  mutated = true;

  if (subagentModelTrim || apiKeyTrim || baseUrlTrim) {
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    delete env.ANTHROPIC_MODEL;
    delete env.ANTHROPIC_DEFAULT_OPUS_MODEL;
    delete env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
    delete env.CLAUDE_CODE_SUBAGENT_MODEL;
    mutated = true;
  }

  if (subagentModelTrim) env.CLAUDE_CODE_SUBAGENT_MODEL = subagentModelTrim;
  if (apiKeyTrim) env.ANTHROPIC_API_KEY = apiKeyTrim;
  if (baseUrlTrim) env.ANTHROPIC_BASE_URL = baseUrlTrim;

  return mutated ? env : undefined;
}

function preferGitBashOnWindows(env: Record<string, string | undefined>): boolean {
  if (process.platform !== "win32") return false;

  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const rawPath = env[pathKey];
  if (!rawPath) return false;

  const parts = rawPath.split(delimiter).filter((part) => part && part !== "%PATH%");
  const preferred = findPreferredGitBashPath(parts);
  if (!preferred) {
    const nextPath = parts.join(delimiter);
    if (nextPath !== rawPath) {
      env[pathKey] = nextPath;
      return true;
    }
    return false;
  }

  const preferredLower = preferred.toLowerCase();
  const reordered = [
    preferred,
    ...parts.filter((part) => part.toLowerCase() !== preferredLower),
  ];
  const nextPath = reordered.join(delimiter);
  if (nextPath === rawPath) return false;
  env[pathKey] = nextPath;
  return true;
}

function findPreferredGitBashPath(pathParts: string[]): string | undefined {
  const programFilesGit = join(
    process.env.ProgramFiles ?? "C:\\Program Files",
    "Git",
    "usr",
    "bin",
  );
  if (existsSync(join(programFilesGit, "bash.exe"))) return programFilesGit;

  return pathParts.find((part) => {
    if (!/(\\|\/)(Git)(\\|\/)usr(\\|\/)bin$/i.test(part) &&
        !/(\\|\/)Fork(\\|\/)gitInstance(\\|\/)[^\\/]+(\\|\/)bin$/i.test(part)) {
      return false;
    }
    return existsSync(join(part, "bash.exe"));
  });
}

function readMcpServersConfig(): Record<string, unknown> | undefined {
  const settingsPath = join(homedir(), ".claude", "settings.json");
  try {
    if (!existsSync(settingsPath)) return undefined;
    const raw = readFileSync(settingsPath, "utf-8");
    const settings = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
    const mcpServers = settings.mcpServers;
    if (!mcpServers || Object.keys(mcpServers).length === 0) return undefined;
    return mcpServers;
  } catch {
    return undefined;
  }
}

function logMcpConfig(): void {
  const settingsPath = join(homedir(), ".claude", "settings.json");
  const ts = new Date().toISOString();
  try {
    if (!existsSync(settingsPath)) {
      console.log(`[${ts}] [MCP-DIAG] settings.json not found at ${settingsPath}`);
      return;
    }
    const raw = readFileSync(settingsPath, "utf-8");
    const settings = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
    const mcpServers = settings.mcpServers;
    if (!mcpServers || Object.keys(mcpServers).length === 0) {
      console.log(`[${ts}] [MCP-DIAG] No mcpServers configured in settings.json`);
      return;
    }
    console.log(`[${ts}] [MCP-DIAG] mcpServers found: ${JSON.stringify(Object.keys(mcpServers))}`);
    for (const [name, cfg] of Object.entries(mcpServers)) {
      const item = cfg as { type?: string; command?: string; args?: string[] };
      console.log(`[${ts}] [MCP-DIAG]   ${name}: type=${item.type}, command=${item.command}, args=${JSON.stringify(item.args)}`);
    }
  } catch (err) {
    console.log(`[${ts}] [MCP-DIAG] Failed to read settings.json: ${(err as Error).message}`);
  }
}

export function normalizeSdkMessage(msg: SdkMessageLike): UnifiedStreamMessage | null {
  if (msg.type === "stream_event") {
    // Only real root-turn content is liveness evidence. Never synthesize timer
    // heartbeats, echo private reasoning/signatures, or append partial text again.
    if (msg.parent_tool_use_id) return null;
    const event = msg.event;
    let phase: "reasoning" | "responding" | undefined;
    if (event?.type === "content_block_start") {
      const type = event.content_block?.type;
      if (type === "thinking" || type === "redacted_thinking") phase = "reasoning";
      else if (type === "text" || type === "tool_use") phase = "responding";
    } else if (event?.type === "content_block_delta") {
      const delta = event.delta;
      if ((delta?.type === "thinking_delta" && delta.thinking)
          || (delta?.type === "signature_delta" && delta.signature)) phase = "reasoning";
      else if ((delta?.type === "text_delta" && delta.text)
          || (delta?.type === "input_json_delta" && delta.partial_json)) phase = "responding";
    }
    return phase ? { type: "assistant", blocks: [{ type: "agent_progress", phase }] } : null;
  }
  if (msg.type === "system" && msg.subtype === "status") {
    if (msg.parent_tool_use_id) return null;
    if (msg.status === "compacting") return { type: "system", blocks: [{ type: "agent_status", status: "compacting" }] };
    if (msg.status === null) return { type: "system", blocks: [{ type: "agent_status", status: "responding" }] };
    return null;
  }

  if (msg.type === "result" && (msg.subtype !== "success" || msg.is_error === true)) {
    throw new Error(`Claude 执行失败：${sanitizeTerminalErrorDetail(JSON.stringify(msg.errors ?? msg.result ?? msg.subtype ?? "未提供错误详情"))}`);
  }
  // SDK result/success 是 Claude 对本轮完整结束的权威确认。文本已经由之前的
  // assistant 消息累计，因此这里只发送终态信号，避免重复追加 result 文本。
  if (msg.type === "result" && msg.subtype === "success") {
    return {
      type: "assistant",
      blocks: [],
      isFinalResponse: true,
    };
  }

  if (
    (msg.type === "assistant" || msg.type === "user") &&
    msg.message?.content
  ) {
    const blocks: UnifiedBlock[] = [];
    for (const block of msg.message.content) {
      if (block.type === "thinking" && block.thinking) {
        blocks.push({ type: "thinking", thinking: block.thinking });
      } else if (block.type === "thinking") {
        blocks.push({ type: "agent_progress", phase: "reasoning" });
      } else if (block.type === "tool_use") {
        blocks.push({
          type: "tool_use",
          id: (block as { id?: string }).id,
          name: block.name ?? "unknown",
          input: block.input,
        });
      } else if (block.type === "tool_result") {
        blocks.push({
          type: "tool_result",
          tool_use_id: block.tool_use_id ?? "",
          content: block.content,
          is_error: block.is_error,
        });
      } else if (block.type === "redacted_thinking") {
        blocks.push({ type: "redacted_thinking" });
      } else if (block.type === "search_result") {
        blocks.push({
          type: "search_result",
          query: block.query ?? "",
        });
      } else if (block.type === "text" && block.text) {
        if (msg.type === "user") continue;
        blocks.push({ type: "text", text: block.text });
      }
    }
    return { type: msg.type, blocks };
  }

  if (msg.type === "system" && msg.subtype === "compact_boundary") {
    const meta = msg.compact_metadata;
    if (!meta) return null;
    return {
      type: "system",
      blocks: [
        {
          type: "compact_boundary",
          trigger: meta.trigger ?? "auto",
          pre_tokens: meta.pre_tokens ?? 0,
          post_tokens: meta.post_tokens,
        },
      ],
    };
  }

  return null;
}

export function readClaudeSpecificInjectionPrompt(): string | null {
  try {
    if (!existsSync(CLAUDE_SPECIFIC_PROMPT_PATH)) return null;
    const prompt = readFileSync(CLAUDE_SPECIFIC_PROMPT_PATH, "utf-8").trim();
    return prompt.length > 0 ? prompt : null;
  } catch {
    return null;
  }
}

export function buildClaudePromptText(
  userText: string,
  injectionPrompt: string | null = readClaudeSpecificInjectionPrompt(),
  sessionId?: string,
): string {
  let prompt = injectionPrompt?.trim();
  if (!prompt) return userText;

  // 动态替换注入提示词中的占位符（端口、session_id 等）
  if (sessionId) {
    prompt = prompt
      .replace(/\{\{stop_stuck_url\}\}/g, `http://127.0.0.1:${CHATCCC_PORT}/api/agent/stop-stuck-loop`)
      .replace(/\{\{session_id\}\}/g, sessionId);
  }

  return [
    "[ChatCCC Claude-specific injection prompt]",
    prompt,
    "[/ChatCCC Claude-specific injection prompt]",
    "",
    userText,
  ].join("\n");
}

export interface ClaudeSdkSessionOptions {
  cwd?: string;
  model?: string;
  abortController?: AbortController;
  autoCompactEnabled?: boolean;
  effort?: string | number;
  maxTurns?: number;
  mcpServers?: Record<string, unknown>;
  skills?: "all";
  stderr?: (data: string) => void;
  settingSources?: SettingSource[];
  permissionMode?: string;
  settings?: unknown;
  allowDangerouslySkipPermissions?: boolean;
  env?: Record<string, string | undefined>;
}

/** SDK 会话的最小接口（实际由动态加载的 @anthropic-ai/claude-agent-sdk 提供） */
export interface ClaudeSdkSession {
  send(text: string): Promise<void>;
  stream(): AsyncIterable<SdkMessageLike>;
  close(): void;
}

/** SDK getSessionInfo 的返回形状（只取本项目用到的字段） */
export interface ClaudeSdkSessionInfo {
  sessionId: string;
  cwd?: string;
  summary: string;
  lastModified: number;
  [key: string]: unknown;
}

/** 动态加载的 SDK 模块接口（加载时兼容旧版 V2，并将稳定 query 接口归一化） */
export interface ClaudeSdkModule {
  unstable_v2_createSession(options: unknown): ClaudeSdkSession;
  unstable_v2_resumeSession(sessionId: string, options: unknown): ClaudeSdkSession;
  getSessionInfo(
    sessionId: string,
    opts?: { dir?: string },
  ): Promise<ClaudeSdkSessionInfo | null | undefined>;
}

/** Normalize legacy V2 sessions and SDK 0.3's stable one-turn query API. */
export function normalizeClaudeSdkModule(value: unknown): ClaudeSdkModule {
  if (!value || typeof value !== "object") throw new Error("Claude SDK module is invalid");
  const sdk = value as Record<string, unknown>;
  if (typeof sdk.getSessionInfo !== "function") throw new Error("Claude SDK lacks getSessionInfo");
  if (typeof sdk.unstable_v2_createSession === "function" && typeof sdk.unstable_v2_resumeSession === "function") {
    return sdk as unknown as ClaudeSdkModule;
  }
  if (typeof sdk.query !== "function") throw new Error("Claude SDK lacks a supported session API");
  type QueryStream = AsyncIterable<SdkMessageLike> & { close(): void };
  const query = sdk.query as (args: { prompt: string; options: Record<string, unknown> }) => QueryStream;
  const create = (options: unknown, resume?: string): ClaudeSdkSession => {
    let stream: QueryStream | undefined;
    let closed = false;
    return {
      async send(text) {
        if (closed) throw new Error("Claude SDK session is closed");
        if (stream) throw new Error("Claude SDK query session already received a prompt");
        const settings = options && typeof options === "object" ? options as Record<string, unknown> : {};
        stream = query({ prompt: text, options: { ...settings, includePartialMessages: true, ...(resume ? { resume } : {}) } });
      },
      async *stream() {
        if (!stream) throw new Error("Send a prompt before streaming the Claude SDK query");
        for await (const message of stream) yield message;
      },
      close() {
        if (closed) return;
        closed = true;
        stream?.close();
      },
    };
  };
  return {
    unstable_v2_createSession: options => create(options),
    unstable_v2_resumeSession: (sessionId, options) => create(options, sessionId),
    getSessionInfo: sdk.getSessionInfo as ClaudeSdkModule["getSessionInfo"],
  };
}

let sdkModulePromise: Promise<ClaudeSdkModule> | null = null;

/**
 * 按需加载 Claude Code 引擎（Agent SDK）。SDK 不在 chatccc 的 dependencies 中，
 * 首次使用前需在设置页「Claude Code」卡片点「安装引擎」下载到 ~/.chatccc/engines/claude/versions/。
 */
export function loadClaudeSdkModule(): Promise<ClaudeSdkModule> {
  if (!sdkModulePromise) {
    sdkModulePromise = engineManager.getEntryPath("claude")
      .then((entryPath) => import(pathToFileURL(entryPath).href))
      .then(normalizeClaudeSdkModule)
      .catch((err: unknown) => {
        sdkModulePromise = null;
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Claude Code 引擎（SDK）未安装或加载失败：${detail}。` +
            "请在设置页「Claude Code」卡片点击「安装引擎」后重试。",
        );
      });
  }
  return sdkModulePromise;
}

/**
 * 测试钩子：注入假 SDK 模块（vitest 的 vi.mock 无法拦截变量路径的动态 import）。
 * 传入 null 恢复为真实按需加载。
 */
export function __setClaudeSdkModuleForTest(module: ClaudeSdkModule | null): void {
  sdkModulePromise = module ? Promise.resolve(module) : null;
}

function buildSdkOptions(args: {
  cwd: string;
  model: string;
  effort: string;
  isEmpty: (value: string) => boolean;
  subagentModel?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTurn: number;
  abortController?: AbortController;
  userText: string;
}): ClaudeSdkSessionOptions {
  const {
    cwd,
    model,
    effort,
    isEmpty,
    subagentModel,
    apiKey,
    baseUrl,
    maxTurn,
    abortController,
    userText,
  } = args;

  const cmd = parseUserCommand(userText);
  const limited = cmd.mode !== null;

  const options: ClaudeSdkSessionOptions = {
    cwd,
    abortController,
    settingSources: ["user", "project", "local"] as SettingSource[],
    permissionMode: limited ? "default" : "bypassPermissions",
    autoCompactEnabled: true,
    maxTurns: maxTurn,
    skills: "all",
    ...(limited ? {
      settings: {
        permissions: {
          allow: [
            "Read",
            `Bash(curl -s -X POST http://127.0.0.1:${CHATCCC_PORT}/api/agent/stop-stuck-loop *)`,
          ],
        },
      },
    } : {}),
    stderr: (data) => {
      const trimmed = data.trim();
      if (!trimmed) return;
      const ts = new Date().toISOString();
      console.log(`[${ts}] [CLAUDE-STDERR] ${trimmed.slice(0, 2000)}`);
    },
  };

  if (!limited) {
    options.allowDangerouslySkipPermissions = true;
  }

  if (!isEmpty(model)) {
    options.model = model;
  }
  if (!isEmpty(effort)) {
    options.effort = effort as ClaudeSdkSessionOptions["effort"];
  }

  const env = buildSdkEnv(subagentModel, apiKey, baseUrl);
  if (env) {
    options.env = env;
  }

  const mcpServers = readMcpServersConfig();
  if (mcpServers) {
    options.mcpServers = mcpServers;
  }

  return options;
}

function safeRawStreamJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch (err) {
    return JSON.stringify({
      type: "chatccc_raw_stream_log_serialize_error",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function bridgeAbortSignal(
  signal: AbortSignal | undefined,
  controller: AbortController,
): (() => void) | undefined {
  if (!signal) return undefined;
  const onAbort = () => controller.abort();
  if (signal.aborted) {
    controller.abort();
    return undefined;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function closeSdkSession(session: ClaudeSdkSession): void {
  session.close();
}

function toSdkSessionOptions(options: ClaudeSdkSessionOptions): unknown {
  return options;
}

class ClaudeAdapter implements ToolAdapter {
  readonly displayName = "Claude Code";
  readonly sessionDescPrefix = "Claude Code Session:";
  private model: string;
  private effort: string;
  private subagentModel: string | undefined;
  private apiKey: string | undefined;
  private baseUrl: string | undefined;
  private isEmpty: (value: string) => boolean;
  private metaStore: ClaudeSessionMetaStore;
  private maxTurn: number;

  constructor(options: ClaudeAdapterOptions) {
    this.model = options.model;
    this.effort = options.effort;
    this.subagentModel = options.subagentModel;
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl;
    this.isEmpty = options.isEmpty;
    this.metaStore = options.metaStore ?? defaultClaudeSessionMetaStore;
    this.maxTurn = options.maxTurn ?? 0;
  }

  async createSession(cwd: string, signal?: AbortSignal): Promise<CreateSessionResult> {
    logMcpConfig();
    const abortController = new AbortController();
    const removeAbortListener = bridgeAbortSignal(signal, abortController);
    if (abortController.signal.aborted) {
      removeAbortListener?.();
      throw new Error("Claude session creation aborted");
    }
    const sdk = await loadClaudeSdkModule();
    let sessionId: string | undefined;
    const session = sdk.unstable_v2_createSession(
      toSdkSessionOptions(buildSdkOptions({
        cwd,
        model: this.model,
        effort: this.effort,
        isEmpty: this.isEmpty,
        subagentModel: this.subagentModel,
        apiKey: this.apiKey,
        baseUrl: this.baseUrl,
        maxTurn: this.maxTurn,
        abortController,
        userText: "",
      })),
    );

    try {
      await session.send("ok");
      for await (const raw of session.stream()) {
        const msg = raw;
        if (msg.session_id && !sessionId) {
          sessionId = msg.session_id;
          await this.metaStore.set(sessionId, {
            cwd: msg.cwd ?? cwd,
            model: msg.model,
          }).catch(() => {});
          const ts = new Date().toISOString();
          console.log(`[${ts}] [CLAUDE-SDK] createSession: ${sessionId}`);
        }
      }
    } finally {
      removeAbortListener?.();
      closeSdkSession(session);
    }

    if (sessionId) return { sessionId };
    throw new Error("No session ID in Claude init event");
  }

  async *prompt(
    sessionId: string,
    userText: string,
    cwd: string,
    signal?: AbortSignal,
    options?: ToolPromptOptions,
  ): AsyncIterable<UnifiedStreamMessage> {
    const abortController = new AbortController();
    const removeAbortListener = bridgeAbortSignal(signal, abortController);
    if (abortController.signal.aborted) return;
    let aborted = false;
    let completed = false;
    const completion = createTurnCompletion("Claude");
    const rawLogConfig = config.rawStreamLogs.claude;
    let rawLog: RawStreamLogHandle | null = null;

    const sdk = await loadClaudeSdkModule();

    if (options?.strictWorktree) await this.verifyWorktree(sessionId, cwd);
    const session = sdk.unstable_v2_resumeSession(
      sessionId,
      toSdkSessionOptions(buildSdkOptions({
        cwd,
        model: this.model,
        effort: this.effort,
        isEmpty: this.isEmpty,
        subagentModel: this.subagentModel,
        apiKey: this.apiKey,
        baseUrl: this.baseUrl,
        maxTurn: this.maxTurn,
        abortController,
        userText,
      })),
    );

    options?.onSessionCreated?.(() => session.close());

    try {
      try {
        rawLog = await createRawStreamLog({
          enabled: rawLogConfig.enabled,
          rootDir: RAW_STREAM_LOGS_DIR,
          tool: "claude",
          sessionId,
          label: "prompt",
          maxBytesPerTurn: rawLogConfig.maxBytesPerTurn,
          retentionDays: rawLogConfig.retentionDays,
        });
      } catch (err) {
        console.error(`[Claude raw stream log] create failed: ${(err as Error).message}`);
      }

      const manualCompact = options?.manualCompact;
      const wirePrompt = manualCompact
        ? (manualCompact.instructions.trim() ? `/compact ${manualCompact.instructions.trim()}` : "/compact")
        : buildClaudePromptText(userText, undefined, sessionId);
      let sawAssistantReply = false;
      let observedCompactBoundary: { pre_tokens: number; post_tokens?: number } | null = null;

      await session.send(wirePrompt);
      for await (const raw of session.stream()) {
        if (abortController.signal.aborted) {
          aborted = true;
          break;
        }

        const msg = raw;
        rawLog?.writeLine(safeRawStreamJson(msg));
        if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
          if (options?.strictWorktree && (msg.session_id !== sessionId || !msg.cwd || !samePath(msg.cwd, cwd)))
            throw new Error("Claude 未确认原会话和工作目录。");
          const meta: { cwd?: string; model?: string } = {};
          if (msg.cwd) meta.cwd = msg.cwd;
          if (msg.model) meta.model = msg.model;
          if (Object.keys(meta).length > 0) {
            this.metaStore.set(msg.session_id, meta).catch(() => {});
          }
        }

        const normalized = normalizeSdkMessage(msg);
        if (normalized) {
          for (const block of normalized.blocks) {
            if (normalized.type === "assistant" && (block.type === "text" || block.type === "text_final") && block.text.trim()) {
              sawAssistantReply = true;
            }
            if (block.type === "compact_boundary") {
              observedCompactBoundary = { pre_tokens: block.pre_tokens, post_tokens: block.post_tokens };
            }
          }
        }
        completion.observe(normalized);
        if (msg.type === "result") {
          // Some SDK modes only put the final reply in result.result.
          if (msg.result?.trim()) {
            const final: UnifiedStreamMessage = { type: "assistant", blocks: [{ type: "text_final", text: msg.result }] };
            sawAssistantReply = true;
            completion.observe(final);
            yield final;
          } else if (manualCompact && !sawAssistantReply) {
            const detail = observedCompactBoundary && observedCompactBoundary.pre_tokens > 0
              ? (observedCompactBoundary.post_tokens !== undefined
                ? `（${observedCompactBoundary.pre_tokens} → ${observedCompactBoundary.post_tokens} tokens）`
                : `（压缩前 ${observedCompactBoundary.pre_tokens} tokens）`)
              : "";
            const ack: UnifiedStreamMessage = {
              type: "assistant",
              blocks: [{ type: "text", text: `已完成手动上下文压缩${detail}。` }],
            };
            completion.observe(ack);
            yield ack;
          }
          completion.complete();
          completed = true;
        }
        if (normalized) yield normalized;
        if (completed) break;
      }
      if (!aborted && !abortController.signal.aborted) completion.assertComplete();
    } finally {
      removeAbortListener?.();
      if (aborted || abortController.signal.aborted) {
        abortController.abort();
      }
      closeSdkSession(session);
      await rawLog?.close({
        keep: rawLogConfig.keepCompleted || abortController.signal.aborted || !completed,
      });
    }
  }

  async verifyWorktree(sessionId: string, cwd: string): Promise<void> {
    const sdk = await loadClaudeSdkModule();
    const info = await sdk.getSessionInfo(sessionId, { dir: cwd });
    if (info?.sessionId !== sessionId) throw new Error("Claude SDK 无法在目标目录找到原会话，未切换。");
  }

  async getSessionInfo(sessionId: string): Promise<SessionInfo | undefined> {
    const meta = await this.metaStore.get(sessionId);

    try {
      const sdk = await loadClaudeSdkModule();
      const sdkInfo = await sdk.getSessionInfo(
        sessionId,
        meta?.cwd ? { dir: meta.cwd } : undefined,
      );
      if (sdkInfo) {
        return {
          sessionId: sdkInfo.sessionId,
          cwd: sdkInfo.cwd ?? meta?.cwd,
          summary: sdkInfo.summary,
          lastModified: sdkInfo.lastModified,
          model: meta?.model,
        };
      }
    } catch {
      // Fall back to the local meta store below.
    }

    if (!meta) return { sessionId };
    return meta.model
      ? { sessionId, cwd: meta.cwd, model: meta.model }
      : { sessionId, cwd: meta.cwd };
  }

  async closeSession(_sessionId: string): Promise<void> {
    // SDK query streams are request scoped and are closed in prompt/createSession.
  }
}

export function createClaudeAdapter(
  options: ClaudeAdapterOptions,
): ToolAdapter {
  return new ClaudeAdapter(options);
}
