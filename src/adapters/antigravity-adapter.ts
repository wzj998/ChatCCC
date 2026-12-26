import { spawn } from "node:child_process";
import { isAntigravityAdmissionFailure, isSameAntigravityModel } from "../antigravity-fallback.ts";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";

import { ANTIGRAVITY_SESSION_PREFIX, USER_DATA_DIR } from "../config.ts";
import { parseUserCommand, type ToolAdapter, type ToolPromptOptions, type UnifiedBlock } from "./adapter-interface.ts";
import { antigravityGoals, ANTIGRAVITY_CANCEL_GOAL, createAntigravityGoalTextFilter, type AntigravityGoalStore, type AntigravityGoalRecord } from "../antigravity-goal.ts";
import { startAntigravitySteering } from "./antigravity-steering.ts";
import { AsyncQueue } from "./codex-app-server.ts";
import { createCursorSessionMetaStore, type CursorSessionMetaStore } from "./cursor-session-meta-store.ts";
import { cliProcessOptions, ensureCliSessionReleased, ownCliProcess } from "./managed-cli-process.ts";

const sessionStore = createCursorSessionMetaStore(join(USER_DATA_DIR, "state", "antigravity-session-meta.json"));
const { agent, client: acpClient } = methods;
const running = new Map<string, () => Promise<void>>();

interface AntigravityOptions {
  enabled?: boolean;
  path?: string;
  model?: string;
  alternativeModel?: string;
  effort?: string;
  store?: CursorSessionMetaStore;
  goalStore?: AntigravityGoalStore;
}

function toBlock(update: SessionUpdate): UnifiedBlock | undefined {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (update.content.type === "text") return { type: "text", text: update.content.text };
      break;
    case "agent_thought_chunk":
      return { type: "agent_progress", phase: "reasoning" };
    case "tool_call":
      return { type: "tool_use", id: update.toolCallId, name: update.title, input: update.rawInput };
    case "tool_call_update":
      if (update.status === "completed" || update.status === "failed") {
        return {
          type: "tool_result",
          tool_use_id: update.toolCallId,
          content: update.rawOutput ?? update.content ?? [],
          is_error: update.status === "failed",
        };
      }
      break;
  }
}

export function createAntigravityAdapter({
  enabled = false,
  path = "agy",
  model = "",
  alternativeModel = "",
  effort = "",
  store = sessionStore,
  goalStore = antigravityGoals,
}: AntigravityOptions = {}): ToolAdapter {
  function connect(
    cwd: string,
    signal?: AbortSignal,
    onUpdate?: (sessionId: string, update: SessionUpdate) => void,
    sessionId?: string,
    options?: ToolPromptOptions,
    readOnly = false,
  ) {
    signal?.throwIfAborted();
    if (!enabled) throw new Error("请在 ChatCCC 配置中启用 antigravity.enabled。");
    const proc = spawn(path, readOnly ? ["acp", "--sandbox"] : ["acp", "--dangerously-skip-permissions"], {
      ...cliProcessOptions(),
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const ownership = ownCliProcess(sessionId ?? `agy-create:${proc.pid}`, proc.pid);
    const processInfo = proc.pid ? { pid: proc.pid } : undefined;

    // Ordinary sessions run with explicitly requested unrestricted approval. Read-only modes still cancel.
    const connection = client({ name: "ChatCCC" })
      .onRequest(acpClient.session.requestPermission, ({ params }) => {
        const allowed = readOnly ? undefined :
          params.options.find(option => option.kind === "allow_always") ??
          params.options.find(option => option.kind === "allow_once");
        return { outcome: allowed
          ? { outcome: "selected" as const, optionId: allowed.optionId }
          : { outcome: "cancelled" as const } };
      })
      .onNotification(acpClient.session.update, ({ params }) => onUpdate?.(params.sessionId, params.update))
      .connect(ndJsonStream(
        Writable.toWeb(proc.stdin),
        Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>,
      ));
    proc.stderr.resume();

    const stop = async () => {
      connection.close();
      await ownership.stop();
      proc.stdin.destroy();
      proc.stdout.destroy();
      proc.stderr.destroy();
    };
    const abort = () => { void stop().catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    proc.on("error", (error) => connection.close(error));
    if (processInfo) options?.onProcessStart?.(processInfo);

    return {
      peer: connection.agent,
      async configureSession(sessionId: string, state: {
        models?: { currentModelId?: string; availableModels?: readonly { modelId: string }[] } | null;
        configOptions?: readonly { id: string; currentValue?: unknown; options?: unknown }[] | null;
      }, selectedModel = model): Promise<string | undefined> {
        let settings = state.configOptions;
        const contains = (options: unknown, value: string): boolean => Array.isArray(options)
          && options.some(option => option && typeof option === "object"
            && (option.value === value || contains(option.options, value)));
        const apply = async (configId: string, value: string) => {
          const option = settings?.find(item => item.id === configId);
          if (!option || !contains(option.options, value)) {
            throw new Error("Antigravity 当前会话不支持所选配置：" + configId + "=" + value);
          }
          const result = await connection.agent.request(agent.session.setConfigOption, { sessionId, configId, value });
          settings = result.configOptions;
          if (settings?.find(item => item.id === configId)?.currentValue !== value) {
            throw new Error("Antigravity 未确认配置生效：" + configId);
          }
        };
        if (selectedModel.trim()) await apply("model", selectedModel.trim());
        if (effort.trim()) await apply("thought_level", effort.trim().toLowerCase());
        const family = settings?.find(item => item.id === "model")?.currentValue;
        const thinking = settings?.find(item => item.id === "thought_level")?.currentValue;
        const available = state.models?.availableModels;
        const candidate = typeof family === "string" && typeof thinking === "string" ? family + "-" + thinking : undefined;
        if (candidate && available?.some(item => item.modelId === candidate)) return candidate;
        if (typeof family === "string") return family;
        return state.models?.currentModelId;
      },
      async initialize() {
        const result = await connection.agent.request(agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        if (result.protocolVersion !== PROTOCOL_VERSION || !result.agentCapabilities?.sessionCapabilities?.resume) {
          throw new Error("当前 agy 版本不支持 ACP 会话恢复，请更新 Antigravity CLI。");
        }
        const methodId = process.env.GEMINI_API_KEY?.trim() ? "gemini-api-key" : "oauth-personal";
        if (!result.authMethods?.some(method => method.id === methodId)) {
          throw new Error("Antigravity CLI does not advertise auth method: " + methodId);
        }
        await connection.agent.request(agent.authenticate, { methodId });
      },
      async dispose() {
        signal?.removeEventListener("abort", abort);
        await stop();
        if (processInfo) options?.onProcessExit?.(processInfo);
      },
      stop,
    };
  }

  return {
    displayName: "Antigravity CLI",
    sessionDescPrefix: ANTIGRAVITY_SESSION_PREFIX,

    async createSession(cwd, signal) {
      const connection = connect(cwd, signal);
      try {
        await connection.initialize();
        const created = await connection.peer.request(agent.session.new, { cwd, mcpServers: [] });
        const { sessionId } = created;
        const observedModel = await connection.configureSession(sessionId, created);
        await store.set(sessionId, { cwd, ...(observedModel ? { model: observedModel } : {}) });
        return { sessionId };
      } finally {
        await connection.dispose();
      }
    },

    async verifyWorktree(sessionId, cwd) {
      await ensureCliSessionReleased(sessionId);
      const connection = connect(cwd, AbortSignal.timeout(30000), undefined, sessionId);
      try {
        await connection.initialize();
        await connection.peer.request(agent.session.resume, { sessionId, cwd, mcpServers: [] });
      } finally {
        await connection.dispose();
      }
    },

    async *prompt(sessionId, userText, cwd, signal, options) {
      await ensureCliSessionReleased(sessionId);
      if (running.has(sessionId)) throw new Error("Antigravity 会话仍在执行。");
      const manualCompact = options?.manualCompact;
      const mode = manualCompact ? null : (parseUserCommand(userText).mode ?? (/^\/(plan|ask)(?:\s|$)/.exec(userText.trimStart())?.[1] as "plan" | "ask" | undefined) ?? null);
      const updates = new AsyncQueue<UnifiedBlock>();
      let prompting = false;
      let commandsKnown = false, goalAdvertised = false, compactAdvertised = false;
      let wakeCapability: (() => void) | undefined;
      let goal: AntigravityGoalRecord | null = null;
      let goalFilter: ReturnType<typeof createAntigravityGoalTextFilter> | undefined;
      let settled = false, steeringFailed = false;
      let responseStarted = false, inputBorrowed = false, fallbackSwitching = false;
      let sawAssistantText = false;
      let steering: ReturnType<typeof startAntigravitySteering> | undefined;
      const connection = connect(cwd, signal, (id, update) => {
        if (id !== sessionId) return;
        if (update.sessionUpdate === "available_commands_update") {
          commandsKnown = true;
          goalAdvertised = update.availableCommands.some(command => command.name === "goal" || command.name === "/goal");
          compactAdvertised = update.availableCommands.some(command => command.name === "compact" || command.name === "/compact");
          wakeCapability?.();
        }
        if (!prompting) return;
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "plan") responseStarted = true;
        if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
          if (update.content.type !== "text" || update.content.text.length > 0) responseStarted = true;
        }
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text.trim()) {
          sawAssistantText = true;
        }
        if (goalFilter && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          const text = goalFilter.feed(update.content.text);
          if (text) updates.push({ type: "text", text });
          return;
        }
        const block = toBlock(update);
        if (block) updates.push(block);
      }, sessionId, options, mode !== null);
      running.set(sessionId, connection.stop);

      try {
        await connection.initialize();
        const resumed = await connection.peer.request(agent.session.resume, { sessionId, cwd, mcpServers: [] });
        const observedModel = await connection.configureSession(sessionId, resumed);
        if (observedModel) await store.set(sessionId, { cwd, model: observedModel });
        const modeId = mode ? "plan" : "default";
        const availableMode = resumed.modes?.availableModes.some((entry) => entry.id === modeId);
        if (mode && !availableMode) throw new Error("Antigravity 当前会话未提供 plan 模式。");
        if (availableMode && resumed.modes?.currentModeId !== modeId) {
          await connection.peer.request(agent.session.setMode, { sessionId, modeId });
        }
        if (manualCompact) {
          if (!commandsKnown) {
            await new Promise<void>((resolve, reject) => {
              const finish = (error?: Error) => {
                clearTimeout(timer); signal?.removeEventListener("abort", abort);
                wakeCapability = undefined; error ? reject(error) : resolve();
              };
              const timer = setTimeout(() => finish(new Error("Antigravity 未及时公布原生 compact 命令；未作为普通消息执行。")), 5000);
              const abort = () => finish(new Error("Antigravity 手动压缩已中断。"));
              wakeCapability = () => finish(); signal?.addEventListener("abort", abort, { once: true });
              if (signal?.aborted) abort();
            });
          }
          if (!compactAdvertised) throw new Error("此 Antigravity ACP 会话未提供原生 compact 命令；请更新 CLI，未降级为普通消息。");
          yield { type: "system", blocks: [{ type: "agent_status", status: "compacting" }] };
        } else if (options?.nativeGoal?.action === "start") {
          if (!commandsKnown) {
            await new Promise<void>((resolve, reject) => {
              const finish = (error?: Error) => {
                clearTimeout(timer); signal?.removeEventListener("abort", abort);
                wakeCapability = undefined; error ? reject(error) : resolve();
              };
              const timer = setTimeout(() => finish(new Error("Antigravity 未及时公布原生 goal 命令；未作为普通消息执行。")), 5000);
              const abort = () => finish(new Error("Antigravity Goal 启动已中断。"));
              wakeCapability = () => finish(); signal?.addEventListener("abort", abort, { once: true });
              if (signal?.aborted) abort();
            });
          }
          if (!goalAdvertised) throw new Error("此 Antigravity ACP 会话未提供原生 goal 命令；请更新 CLI，未降级为普通消息。");
          goal = goalStore.begin(sessionId, options.nativeGoal.objective);
        } else {
          goal = goalStore.read(sessionId);
          if (options?.nativeGoal?.action === "cancel") {
            if (!goal) throw new Error("ChatCCC 没有此会话的原生 Goal 记录，无法确认取消结果。");
            goal = goalStore.requestCancel(sessionId);
          }
        }
        if (goal && !["complete", "cancelled"].includes(goal.status)) {
          goalFilter = createAntigravityGoalTextFilter();
          options?.onNativeGoalMode?.();
        }
        const compactInstructions = manualCompact?.instructions.trim() ?? "";
        const nativeText = manualCompact
          ? (compactInstructions ? `/compact ${compactInstructions}` : "/compact")
          : options?.nativeGoal?.action === "start" ? "/goal " + options.nativeGoal.objective + "\n\n" + userText
          : options?.nativeGoal?.action === "cancel" ? ANTIGRAVITY_CANCEL_GOAL + "\n\n" + userText : userText;
        prompting = true;

        // Keep /goal at the wire prefix despite the IM capability/user-message wrapper.
        let originalFinished = false;
        const requestPrompt = () => connection.peer.request(agent.session.prompt, {
          sessionId, prompt: [{ type: "text", text: nativeText }],
        });
        const completion = (async () => {
          try { return await requestPrompt(); }
          catch (error) {
            const alternative = alternativeModel.trim();
            const primary = observedModel || model.trim();
            if (signal?.aborted || responseStarted || inputBorrowed || !alternative ||
                isSameAntigravityModel(primary, alternative) || !isAntigravityAdmissionFailure(error)) throw error;
            fallbackSwitching = true;
            try {
              const selected = await connection.configureSession(sessionId, resumed, alternative);
              if (selected) await store.set(sessionId, { cwd, model: selected });
              // A late frame/injection while settings are changing makes replay unsafe.
              if (signal?.aborted || responseStarted || inputBorrowed) throw error;
              console.warn("[Antigravity] Pre-output admission failure; using configured alternative", { sessionId, from: primary, to: selected || alternative });
              updates.push({ type: "agent_status", status: "reconnecting", attempt: 2 });
              fallbackSwitching = false; // Resume live input as soon as selection is complete.
              return await requestPrompt(); // Exactly one alternative attempt; never retry recursively.
            } finally { fallbackSwitching = false; }
          }
        })().then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        ).finally(() => {
          originalFinished = true;
          if (steering) steering.finish();
          else updates.end();
        });
        if (options?.drainInput && !mode && !manualCompact && !originalFinished) {
          steering = startAntigravitySteering({
            ...(goalFilter ? { finishTimeoutMs: 60_000 } : {}),
            drain: () => {
              if (fallbackSwitching) return undefined;
              const text = options.drainInput?.();
              if (text) inputBorrowed = true;
              return text;
            },
            send: async (text, cancellation) => {
              // ACP may settle a steering request only when the long-running turn ends.
              // Do not expire a valid injected message on an arbitrary short timeout.
              const cancellationSignal = signal ? AbortSignal.any([signal, cancellation]) : cancellation;
              const result = await connection.peer.request(agent.session.prompt,
                { sessionId, prompt: [{ type: "text", text }] },
                { cancellationSignal, stopWaitingOnCancel: true });
              if (result.stopReason !== "end_turn") throw new Error("Antigravity rejected steering");
            },
            accepted: text => updates.push({ type: "input_injected", text }),
            rejected: () => { steeringFailed = true; options.onInjectionRejected?.(); },
            ended: () => updates.end(),
          });
        }

        for await (const block of updates) {
          signal?.throwIfAborted();
          yield { type: "assistant", blocks: [block] };
          if (block.type === "input_injected") steering?.acknowledged();
        }
        const outcome = await completion;
        if ("error" in outcome) throw outcome.error;
        if (outcome.result.stopReason !== "end_turn") {
          throw new Error(`Antigravity 提前结束会话（${outcome.result.stopReason}）。`);
        }
        if (manualCompact) {
          yield { type: "system", blocks: [{ type: "compact_boundary", trigger: "manual", pre_tokens: 0 }] };
          if (!sawAssistantText) {
            yield { type: "assistant", blocks: [{ type: "text", text: "已完成手动上下文压缩。" }] };
          }
          yield { type: "assistant", blocks: [], isFinalResponse: true };
        }
        const remaining = goalFilter?.flush();
        if (remaining) yield { type: "assistant", blocks: [{ type: "text", text: remaining }] };
        if (goal && goalFilter) {
          const goalStatus = steeringFailed ? "unconfirmed" : goalFilter.terminal ?? "unconfirmed";
          goalStore.setStatus(sessionId, goal.id, goalStatus);
          options?.onGoalStatus?.(goalStatus);
        }
        settled = true;
      } finally {
        try {
          if (!settled && goal && goalFilter) {
            goalStore.setStatus(sessionId, goal.id, signal?.aborted ? "interrupted" : "error");
          }
        } finally {
          steering?.stop();
          try { await connection.dispose(); }
          finally { running.delete(sessionId); }
        }
      }
    },

    async getSessionInfo(sessionId) {
      const meta = await store.get(sessionId);
      return meta ? { sessionId, ...meta } : undefined;
    },

    async closeSession(sessionId) {
      await running.get(sessionId)?.();
    },
  };
}
