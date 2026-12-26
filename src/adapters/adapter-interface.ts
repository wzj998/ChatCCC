// =============================================================================
// adapter-interface.ts — 统一的 AI 工具适配器接口和归一化消息类型
// =============================================================================
// 所有 AI 工具适配器（Claude SDK、Cursor CLI、Codex CLI 等）都必须实现
// ToolAdapter 接口。归一化消息类型 UnifiedBlock 屏蔽了各工具的差异，
// 使 session.ts 不需要关心底层是哪个 AI 工具。
// =============================================================================

// ---------------------------------------------------------------------------
// UnifiedBlock — 归一化后的消息块
// ---------------------------------------------------------------------------

export interface UnifiedThinkingBlock {
  type: "thinking";
  thinking: string;
}

export interface UnifiedTextBlock {
  type: "text";
  text: string;
}

/**
 * 适配器明确告知"这是一段完整的最终文本"（覆盖语义，而非追加）。
 *
 * 背景：Cursor CLI 在 `--stream-partial-output` 模式下，先发若干条 partial assistant
 * 消息（每条只是 delta 增量），流结束时再发一条 final assistant 消息（完整文本）。
 * 若把 final 也按 `text` 追加到 finalText，最终会出现"partial 累加 + final 完整"
 * 共两段重复内容。因此 cursor-adapter 把 final 这条标记为 text_final，
 * 由 session.ts 累积到独立字段 finalCompleteText（覆盖语义），最终发送时
 * 由 pickFinalReply 在两者之间挑选。
 *
 * 对没有 partial/final 双轨的适配器（如 Claude SDK），永远不会 emit 此类型。
 *
 * 命名注意：此处的 "final" 指"完整/最终版本"（与 partial delta 相对），
 * 不等于 stream-state / AccumulatorState 中的 finalReply / finalText。
 * 后者命名含 "final" 但实际语义是"本轮所有文本的累积"，属历史遗留命名，
 * 详见 session.ts 的 AccumulatorState 注释和 stream-state.ts 的 StreamState 注释。
 */
export interface UnifiedTextFinalBlock {
  type: "text_final";
  text: string;
}

export interface UnifiedToolUseBlock {
  type: "tool_use";
  /** 工具调用 ID，用于与 tool_result 对应（Claude SDK 会提供，Cursor 旧格式可能无） */
  id?: string;
  name: string;
  input: unknown;
}

export interface UnifiedToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: unknown;
  is_error?: boolean;
}

export interface UnifiedRedactedThinkingBlock {
  type: "redacted_thinking";
}

export interface UnifiedSearchResultBlock {
  type: "search_result";
  query: string;
}

export interface UnifiedCompactBoundaryBlock {
  type: "compact_boundary";
  trigger: "manual" | "auto";
  pre_tokens: number;
  post_tokens?: number;
}

export interface UnifiedAgentStatusBlock {
  type: "agent_status";
  status: "compacting" | "responding" | "reconnecting";
  attempt?: number;
}

/** Invisible liveness signal; never contains private reasoning text. */
export interface UnifiedAgentProgressBlock {
  type: "agent_progress";
  phase: "reasoning" | "responding";
}

/** Clears text emitted by a rejected provider attempt before an internal retry. */
export interface UnifiedTextResetBlock {
  type: "text_reset";
}

/** A user message was injected into the running turn at a step/item boundary (ccc/codex/antigravity). */
export interface UnifiedInputInjectedBlock {
  type: "input_injected";
  text: string;
}

export type UnifiedBlock =
  | UnifiedAgentStatusBlock
  | UnifiedAgentProgressBlock
  | UnifiedTextResetBlock
  | UnifiedInputInjectedBlock
  | UnifiedThinkingBlock
  | UnifiedTextBlock
  | UnifiedTextFinalBlock
  | UnifiedToolUseBlock
  | UnifiedToolResultBlock
  | UnifiedRedactedThinkingBlock
  | UnifiedSearchResultBlock
  | UnifiedCompactBoundaryBlock;

// ---------------------------------------------------------------------------
// UnifiedStreamMessage — 一次 SDK/CLI 事件对应的归一化消息
// ---------------------------------------------------------------------------

export interface UnifiedStreamMessage {
  type: "assistant" | "user" | "system";
  blocks: UnifiedBlock[];
  /**
   * 适配器确认本事件代表一条完整、权威的最终回复，而不是流式文本片段。
   *
   * response-stall 终止与最终事件可能在同一事件循环边界竞态；只有该标记
   * 为 true 时，上层才允许把已经触发的超时改判为正常完成。
   */
  isFinalResponse?: boolean;
}

// ---------------------------------------------------------------------------
// CreateSessionResult
// ---------------------------------------------------------------------------

export interface CreateSessionResult {
  sessionId: string;
}

// ---------------------------------------------------------------------------
// SessionInfo — 会话元数据（/state、/cd 等命令使用）
// ---------------------------------------------------------------------------

export interface SessionInfo {
  sessionId: string;
  cwd?: string;
  summary?: string;
  lastModified?: number;
  /**
   * 会话实际使用的模型展示名（如 Cursor 的 `Composer 2 Fast`）。
   * - Cursor adapter：从 cursor-agent system/init 事件学习并持久化到 store
   * - Claude adapter：留空（model 由 ChatCCC 配置 `CLAUDE_MODEL` 决定，不从 SDK 取）
   * 上层 /state、/sessions 渲染时按 tool 决定显示哪一来源。
   */
  model?: string;
}

export interface ToolProcessInfo {
  /** Root PID returned by child_process.spawn. With shell:true this is the shell wrapper PID. */
  pid: number;
}

export type CodexGoalStart = { action: "set"; objective: string } | { action: "resume" };

export interface ManualCompactRequest {
  /** Optional user focus instructions following `/compact` (empty string for bare `/compact`). */
  instructions: string;
}

export interface ToolPromptOptions {
  strictWorktree?: boolean;
  /** Explicit manual `/compact` request; adapters must bypass IM wrappers and disable steering. */
  manualCompact?: ManualCompactRequest;
  codexGoal?: CodexGoalStart;
  /** Provider-reported goal state; never infer success from assistant prose. */
  onGoalStatus?: (status: string) => void;
  /** Antigravity native /goal; never the managed multi-turn loop. */
  nativeGoal?: import("../antigravity-goal.ts").AntigravityGoalAction;
  /** Native Goal owns continuation, including resumed ordinary turns. */
  onNativeGoalMode?: () => void;
  /** Called once a CLI-backed prompt process has been spawned. */
  onProcessStart?: (info: ToolProcessInfo) => void;
  /** Called when the adapter leaves the prompt process scope normally or by abort. */
  onProcessExit?: (info: ToolProcessInfo) => void;
  /** Called when the adapter creates an SDK session internally.
   *  The callback receives a close function that terminates the underlying
   *  subprocess. Used by stop-stuck-loop to kill the CLI process immediately. */
  onSessionCreated?: (closeSession: () => void) => void;
  /**
   * Collaborative-yield input source (ccc/DeepCCC、codex app-server 和 Antigravity ACP). Synchronously
   * returns the next pending user message to inject at a model step boundary, or
   * undefined when none is available. Non-streaming providers ignore it.
   */
  drainInput?: () => string | undefined;
  /**
   * Called when a drained injection could not be absorbed into the running turn
   * (e.g. turn ended before the inject landed). The message is returned to the
   * front of the injection queue so the upper layer can re-consume it after the
   * turn completes instead of silently dropping it.
   */
  onInjectionRejected?: () => void;
}

// ---------------------------------------------------------------------------
// ToolAdapter — 统一的 AI 工具适配器接口
// ---------------------------------------------------------------------------

export interface ToolAdapter {
  /** Must check native identity without sending a task or starting a new session. */
  verifyWorktree?(sessionId: string, cwd: string): Promise<void>;
  /** 日志/展示用名称，如 "Claude" */
  readonly displayName: string;

  /** 群描述中会话 ID 的前缀，如 "Claude Session:" */
  readonly sessionDescPrefix: string;

  /**
   * Whether ChatCCC may infer a stalled response from unchanged streamed output.
   * Defaults to true. Adapters that only emit output after a request completes must disable it.
   */
  readonly responseStallDetectionEnabled?: boolean;

  /**
   * 创建新会话，返回会话 ID。
   * 适配器内部需处理后台流消费（静默消费 stream 中除 init 外的所有事件）。
   * signal 用于上层在长期收不到 init 事件时终止底层 SDK/CLI。
   */
  createSession(cwd: string, signal?: AbortSignal): Promise<CreateSessionResult>;

  /**
   * 向已有会话发送提示文本，返回归一化消息的异步迭代器。
   * 消费者遍历结束后（或提前中止时）适配器自动关闭底层会话。
   */
  prompt(
    sessionId: string,
    userText: string,
    cwd: string,
    signal?: AbortSignal,
    options?: ToolPromptOptions,
  ): AsyncIterable<UnifiedStreamMessage>;

  /**
   * 查询会话元数据。会话不存在时返回 undefined。
   */
  getSessionInfo(sessionId: string): Promise<SessionInfo | undefined>;

  /**
   * 关闭/清理会话（/stop 或中断时调用）。
   * 对于流式结束后自动关闭的适配器（如 Claude SDK），此为 no-op。
   */
  closeSession(sessionId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// parseUserCommand — 从包装后的 userText 中提取原始用户消息并判断模式
// ---------------------------------------------------------------------------

export function parseCompactCommand(text: string): ManualCompactRequest | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  return { instructions: (match[1] ?? "").trim() };
}

export interface UserCommand {
  /** 原始用户消息（去除包装） */
  original: string;
  /** 检测到的模式：plan / ask / null（普通消息） */
  mode: "plan" | "ask" | null;
}

/** 从 [User message]...[/User message] 包装中提取原始消息并识别 /plan /ask 前缀 */
export function parseUserCommand(userText: string): UserCommand {
  const match = userText.match(/\[User message\]\n(.*?)\n\[\/User message\]/s);
  if (!match) return { original: "", mode: null };
  const original = match[1].trimStart();
  if (original.startsWith("/plan")) return { original, mode: "plan" };
  if (original.startsWith("/ask")) return { original, mode: "ask" };
  return { original, mode: null };
}
