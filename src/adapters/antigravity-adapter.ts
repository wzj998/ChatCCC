import { randomUUID } from "node:crypto";
import {
  Resident,
  ResidentPool,
  residentKey,
  type ResidentPolicy,
  type Notice,
} from "./antigravity-resident.ts";
import { spawn } from "node:child_process";
import { isAntigravityAdmissionFailure, isSameAntigravityModel } from "../antigravity-fallback.ts";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";

import { ANTIGRAVITY_SESSION_PREFIX, USER_DATA_DIR } from "../config.ts";
import {
  parseUserCommand,
  type ToolAdapter,
  type ToolPromptOptions,
  type UnifiedBlock,
} from "./adapter-interface.ts";
import {
  antigravityGoals,
  ANTIGRAVITY_CANCEL_GOAL,
  createAntigravityGoalTextFilter,
  type AntigravityGoalStore,
  type AntigravityGoalRecord,
} from "../antigravity-goal.ts";
import { startAntigravitySteering } from "./antigravity-steering.ts";
import { AsyncQueue } from "./codex-app-server.ts";
import { createCursorSessionMetaStore, type CursorSessionMetaStore } from "./cursor-session-meta-store.ts";
import { cliProcessOptions, ownCliProcess } from "./managed-cli-process.ts";

const sessionStore = createCursorSessionMetaStore(
  join(USER_DATA_DIR, "state", "antigravity-session-meta.json"),
);
const { agent, client: acpClient } = methods;
const running = new Set<string>();

interface AntigravityOptions extends ResidentPolicy {
  identity?: string;
  onBackground?: Notice;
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

function connect(cwd: string, path: string, readOnly: boolean) {
  let dispatch: ((id: string, update: SessionUpdate) => void) | undefined;
  let commands: { id: string; update: SessionUpdate } | undefined;
  let exited = false;
  const proc = spawn(path, readOnly ? ["acp", "--sandbox"] : ["acp", "--dangerously-skip-permissions"], {
    ...cliProcessOptions(),
    cwd,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ownership = ownCliProcess("agy:" + randomUUID(), proc.pid);

  // Ordinary sessions run with explicitly requested unrestricted approval. Read-only modes still cancel.
  const connection = client({ name: "ChatCCC" })
    .onRequest(acpClient.session.requestPermission, ({ params }) => {
      const allowed = readOnly
        ? undefined
        : (params.options.find((option) => option.kind === "allow_always") ??
          params.options.find((option) => option.kind === "allow_once"));
      return {
        outcome: allowed
          ? { outcome: "selected" as const, optionId: allowed.optionId }
          : { outcome: "cancelled" as const },
      };
    })
    .onNotification(acpClient.session.update, ({ params }) => {
      if (params.update.sessionUpdate === "available_commands_update")
        commands = { id: params.sessionId, update: params.update };
      dispatch?.(params.sessionId, params.update);
    })
    .connect(
      ndJsonStream(
        Writable.toWeb(proc.stdin),
        Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    );
  proc.stderr.resume();

  const stop = async () => {
    dispatch = undefined;
    if (!exited) await ownership.stop();
    connection.close();
    proc.stdin.destroy();
    proc.stdout.destroy();
    proc.stderr.destroy();
  };
  proc.once("exit", () => {
    exited = true;
    ownership.releaseExited();
    connection.close(new Error("Antigravity 进程退出，后台任务可能中断，未自动重放。"));
  });
  proc.once("error", () => {
    if (!proc.pid) exited = true;
    connection.close(new Error("Antigravity 进程异常，未自动重放。"));
  });
  return {
    pid: proc.pid,
    closed: connection.signal,
    exited: () => exited,
    listen(fn: (id: string, u: SessionUpdate) => void) {
      dispatch = fn;
      if (commands) fn(commands.id, commands.update);
    },
    peer: connection.agent,
    async configureSession(
      sessionId: string,
      state: {
        models?: { currentModelId?: string; availableModels?: readonly { modelId: string }[] } | null;
        configOptions?: readonly { id: string; currentValue?: unknown; options?: unknown }[] | null;
      },
      selectedModel: string,
      effort: string,
    ): Promise<string | undefined> {
      let settings = state.configOptions;
      const contains = (options: unknown, value: string): boolean =>
        Array.isArray(options) &&
        options.some(
          (option) =>
            option && typeof option === "object" && (option.value === value || contains(option.options, value)),
        );
      const apply = async (configId: string, value: string) => {
        const option = settings?.find((item) => item.id === configId);
        if (!option || !contains(option.options, value)) {
          throw new Error("Antigravity 当前会话不支持所选配置：" + configId + "=" + value);
        }
        const result = await connection.agent.request(agent.session.setConfigOption, {
          sessionId,
          configId,
          value,
        });
        settings = result.configOptions;
        if (settings?.find((item) => item.id === configId)?.currentValue !== value) {
          throw new Error("Antigravity 未确认配置生效：" + configId);
        }
      };
      if (selectedModel.trim()) await apply("model", selectedModel.trim());
      if (effort.trim()) await apply("thought_level", effort.trim().toLowerCase());
      const family = settings?.find((item) => item.id === "model")?.currentValue;
      const thinking = settings?.find((item) => item.id === "thought_level")?.currentValue;
      const available = state.models?.availableModels;
      const candidate =
        typeof family === "string" && typeof thinking === "string" ? family + "-" + thinking : undefined;
      if (candidate && available?.some((item) => item.modelId === candidate)) return candidate;
      if (typeof family === "string") return family;
      return state.models?.currentModelId;
    },
    async initialize() {
      const result = await connection.agent.request(agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      if (
        result.protocolVersion !== PROTOCOL_VERSION ||
        !result.agentCapabilities?.sessionCapabilities?.resume
      ) {
        throw new Error("当前 agy 版本不支持 ACP 会话恢复，请更新 Antigravity CLI。");
      }
      const methodId = process.env.GEMINI_API_KEY?.trim() ? "gemini-api-key" : "oauth-personal";
      if (!result.authMethods?.some((method) => method.id === methodId)) {
        throw new Error("Antigravity CLI does not advertise auth method: " + methodId);
      }
      await connection.agent.request(agent.authenticate, { methodId });
    },
    async dispose() {
      await stop();
    },
    stop,
  };
}

type Wire = ReturnType<typeof connect>;
type State = Parameters<Wire["configureSession"]>[1] & {
  modes?: { currentModeId: string; availableModes: readonly { id: string }[] } | null;
};
type Link = Wire & { state: State };
export const antiResidents = new ResidentPool<Link>();
const opening = new Map<string, Set<Wire>>();
export async function closeAntiSession(id?: string) {
  const wires = id ? [...(opening.get(id) ?? [])] : [...opening.values()].flatMap((set) => [...set]);
  const results = await Promise.allSettled([
    antiResidents.terminate(id),
    ...wires.map((wire) => wire.dispose()),
  ]);
  if (results.some((result) => result.status === "rejected")) throw new Error("Antigravity 进程退出未确认。");
}
export function createAntigravityAdapter({
  enabled = false,
  path = "agy",
  model = "",
  alternativeModel = "",
  effort = "",
  store = sessionStore,
  goalStore = antigravityGoals,
  keepAlive = true,
  idleTimeoutMinutes = 60,
  maxIdleSessions = 5,
  preserveBackgroundTasks = true,
  identity,
  onBackground,
}: AntigravityOptions = {}): ToolAdapter {
  const policy = { keepAlive, idleTimeoutMinutes, maxIdleSessions, preserveBackgroundTasks };
  async function open(cwd: string, readOnly: boolean, signal?: AbortSignal, id?: string, actor?: string) {
    signal?.throwIfAborted();
    if (!enabled) throw new Error("请在 ChatCCC 配置中启用 antigravity.enabled。");
    const principal = actor ? JSON.stringify([identity, actor]) : identity;
    const key = (sid: string) => residentKey(sid, cwd, path, readOnly, principal);
    if (id) {
      if (actor) antiResidents.claim(residentKey(id, cwd, path, readOnly, identity), key(id));
      const existing = await antiResidents.acquire(key(id), policy);
      if (existing) {
        if (!keepAlive && (existing.tools.size || existing.tasks.size || existing.activity !== "idle")) {
          antiResidents.release(existing);
          throw new Error("原常驻连接的后台状态未确认空闲，未切换至短连接；请核对后使用 /anti close。");
        }
        return existing;
      }
    }
    const scope = id ?? randomUUID();
    signal?.throwIfAborted();
    const wire = connect(cwd, path, readOnly);
    const preparing = opening.get(scope) ?? new Set<Wire>();
    preparing.add(wire);
    opening.set(scope, preparing);
    const abort = () => {
      void wire.dispose().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      await wire.initialize();
      const state = id
        ? await wire.peer.request(agent.session.resume, { sessionId: id, cwd, mcpServers: [] })
        : await wire.peer.request(agent.session.new, { cwd, mcpServers: [] });
      const sid = id ?? ("sessionId" in state ? String(state.sessionId) : "");
      if (!sid) throw new Error("Antigravity 未返回会话标识。");
      signal?.throwIfAborted();
      const entry = new Resident(sid, key(sid), Object.assign(wire, { state }), policy);
      entry.unclaimed = !id;
      entry.notice = onBackground;
      wire.listen((target, update) => {
        if (target === sid) entry.event(update);
      });
      antiResidents.put(entry);
      return entry;
    } catch (error) {
      await wire.dispose();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      preparing.delete(wire);
      if (!preparing.size) opening.delete(scope);
    }
  }
  async function release(entry: Resident<Link>) {
    antiResidents.release(entry);
    if (!keepAlive) await antiResidents.retire(entry);
  }
  return {
    displayName: "Antigravity CLI",
    sessionDescPrefix: ANTIGRAVITY_SESSION_PREFIX,

    async createSession(cwd, signal) {
      const entry = await open(cwd, false, signal);
      const sessionId = entry.id;
      const abort = () => {
        void antiResidents.retire(entry).catch(() => {});
      };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        signal?.throwIfAborted();
        const observedModel = await entry.wire.configureSession(sessionId, entry.wire.state, model, effort);
        await store.set(sessionId, { cwd, ...(observedModel ? { model: observedModel } : {}) });
        return { sessionId };
      } catch (error) {
        await antiResidents.retire(entry);
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
        await release(entry);
      }
    },

    async *prompt(sessionId, userText, cwd, signal, options) {
      if (running.has(sessionId)) throw new Error("Antigravity 会话仍在执行。");
      const mode =
        parseUserCommand(userText).mode ??
        (/^\/(plan|ask)(?:\s|$)/.exec(userText.trimStart())?.[1] as "plan" | "ask" | undefined) ??
        null;
      const updates = new AsyncQueue<UnifiedBlock>();
      let prompting = false;
      let commandsKnown = false,
        goalAdvertised = false;
      let wakeCapability: (() => void) | undefined;
      let goal: AntigravityGoalRecord | null = null;
      let goalFilter: ReturnType<typeof createAntigravityGoalTextFilter> | undefined;
      let settled = false,
        steeringFailed = false;
      let responseStarted = false,
        inputBorrowed = false,
        fallbackSwitching = false;
      let steering: ReturnType<typeof startAntigravitySteering> | undefined;
      running.add(sessionId);
      let entry: Resident<Link>;
      try {
        entry = await open(cwd, mode !== null, signal, sessionId, options?.antiIdentity);
        entry.unclaimed = false;
      } catch (error) {
        running.delete(sessionId);
        throw error;
      }
      entry.notice = onBackground ?? options?.onBackgroundNotice ?? entry.notice;
      const connection = entry.wire;
      const resumed = connection.state;
      let cancelled = false;
      const requestAbort = new AbortController();
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        // agy session/cancel also cancels background daemons. $/cancel_request
        // targets only the foreground RPC. Keep its pending fence until it settles.
        if (prompting) requestAbort.abort();
        updates.end();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const onUpdate = (update: SessionUpdate) => {
        if (update.sessionUpdate === "available_commands_update") {
          commandsKnown = true;
          goalAdvertised = update.availableCommands.some(
            (command) => command.name === "goal" || command.name === "/goal",
          );
          wakeCapability?.();
        }
        if (!prompting) return;
        if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update" ||
          update.sessionUpdate === "plan"
        )
          responseStarted = true;
        if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
          if (update.content.type !== "text" || update.content.text.length > 0) responseStarted = true;
        }
        if (goalFilter && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          const text = goalFilter.feed(update.content.text);
          if (text) updates.push({ type: "text", text });
          return;
        }
        const block = toBlock(update);
        if (block) updates.push(block);
      };
      entry.activeRequest = randomUUID();
      entry.current = onUpdate;
      if (entry.commands) onUpdate(entry.commands);
      try {
        signal?.throwIfAborted();
        if (connection.pid) options?.onProcessStart?.({ pid: connection.pid, resident: keepAlive });
        const observedModel = await connection.configureSession(sessionId, resumed, model, effort);
        signal?.throwIfAborted();
        if (observedModel) await store.set(sessionId, { cwd, model: observedModel });
        const modeId = mode ? "plan" : "default";
        const availableMode = resumed.modes?.availableModes.some((entry) => entry.id === modeId);
        if (mode && !availableMode) throw new Error("Antigravity 当前会话未提供 plan 模式。");
        if (availableMode && resumed.modes?.currentModeId !== modeId) {
          await connection.peer.request(agent.session.setMode, { sessionId, modeId });
        }
        if (options?.nativeGoal?.action === "start") {
          if (!commandsKnown) {
            await new Promise<void>((resolve, reject) => {
              const finish = (error?: Error) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abort);
                wakeCapability = undefined;
                error ? reject(error) : resolve();
              };
              const timer = setTimeout(
                () => finish(new Error("Antigravity 未及时公布原生 goal 命令；未作为普通消息执行。")),
                5000,
              );
              const abort = () => finish(new Error("Antigravity Goal 启动已中断。"));
              wakeCapability = () => finish();
              signal?.addEventListener("abort", abort, { once: true });
              if (signal?.aborted) abort();
            });
          }
          if (!goalAdvertised)
            throw new Error("此 Antigravity ACP 会话未提供原生 goal 命令；请更新 CLI，未降级为普通消息。");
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
        const nativeText =
          options?.nativeGoal?.action === "start"
            ? "/goal " + options.nativeGoal.objective + "\n\n" + userText
            : options?.nativeGoal?.action === "cancel"
              ? ANTIGRAVITY_CANCEL_GOAL + "\n\n" + userText
              : userText;
        signal?.throwIfAborted();
        prompting = true;

        // Keep /goal at the wire prefix despite the IM capability/user-message wrapper.
        let originalFinished = false;
        const requestPrompt = () => {
          entry.pending++;
          return connection.peer
            .request(
              agent.session.prompt,
              {
                sessionId,
                prompt: [{ type: "text", text: nativeText }],
              },
              { cancellationSignal: requestAbort.signal },
            )
            .finally(() => {
              entry.pending--;
              if (!entry.pending && !entry.busy) entry.activeRequest = undefined;
              entry.touch();
            });
        };
        const completion = (async () => {
          try {
            return await requestPrompt();
          } catch (error) {
            const alternative = alternativeModel.trim();
            const primary = observedModel || model.trim();
            if (
              signal?.aborted ||
              connection.closed.aborted ||
              responseStarted ||
              inputBorrowed ||
              !alternative ||
              isSameAntigravityModel(primary, alternative) ||
              !isAntigravityAdmissionFailure(error)
            )
              throw error;
            fallbackSwitching = true;
            try {
              const selected = await connection.configureSession(sessionId, resumed, alternative, effort);
              if (selected) await store.set(sessionId, { cwd, model: selected });
              // A late frame/injection while settings are changing makes replay unsafe.
              if (signal?.aborted || connection.closed.aborted || responseStarted || inputBorrowed) throw error;
              console.warn("[Antigravity] Pre-output admission failure; using configured alternative", {
                sessionId,
                from: primary,
                to: selected || alternative,
              });
              updates.push({ type: "agent_status", status: "reconnecting", attempt: 2 });
              fallbackSwitching = false; // Resume live input as soon as selection is complete.
              return await requestPrompt(); // Exactly one alternative attempt; never retry recursively.
            } finally {
              fallbackSwitching = false;
            }
          }
        })()
          .then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          )
          .finally(() => {
            originalFinished = true;
            if (steering) steering.finish();
            else updates.end();
          });
        if (options?.drainInput && !mode && !originalFinished) {
          steering = startAntigravitySteering({
            ...(goalFilter ? { finishTimeoutMs: 60_000 } : {}),
            ...(keepAlive
              ? {
                  onPending: () =>
                    entry.emit(
                      "steering:" + entry.revision,
                      "追加消息尚未确认，仍在原连接等待；不会重复执行。",
                    ),
                  uncertain: () => {
                    steeringFailed = true;
                    options.onInjectionUncertain?.();
                  },
                }
              : {}),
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
              entry.pending++;
              const result = await connection.peer
                .request(
                  agent.session.prompt,
                  { sessionId, prompt: [{ type: "text", text }] },
                  keepAlive
                    ? { cancellationSignal: requestAbort.signal }
                    : { cancellationSignal, stopWaitingOnCancel: true },
                )
                .finally(() => {
                  entry.pending--;
                  if (!entry.pending && !entry.busy) entry.activeRequest = undefined;
                  entry.touch();
                });
              if (result.stopReason !== "end_turn") throw new Error("Antigravity rejected steering");
            },
            accepted: (text) => updates.push({ type: "input_injected", text }),
            rejected: () => {
              steeringFailed = true;
              options.onInjectionRejected?.();
            },
            ended: () => updates.end(),
          });
        }

        for await (const block of updates) {
          signal?.throwIfAborted();
          yield { type: "assistant", blocks: [block] };
          if (block.type === "input_injected") steering?.acknowledged();
        }
        signal?.throwIfAborted();
        const outcome = await completion;
        if ("error" in outcome) {
          if (connection.closed.aborted)
            throw new Error("Antigravity 连接中断，后台任务状态未知。未自动重放；请先核对进度。");
          throw outcome.error;
        }
        if (outcome.result.stopReason !== "end_turn") {
          throw new Error(`Antigravity 提前结束会话（${outcome.result.stopReason}）。`);
        }
        const remaining = goalFilter?.flush();
        if (remaining) yield { type: "assistant", blocks: [{ type: "text", text: remaining }] };
        if (goal && goalFilter) {
          goalStore.setStatus(
            sessionId,
            goal.id,
            steeringFailed ? "unconfirmed" : (goalFilter.terminal ?? "unconfirmed"),
          );
        }
        settled = true;
      } finally {
        try {
          if (!settled && goal && goalFilter) {
            goalStore.setStatus(sessionId, goal.id, signal?.aborted ? "interrupted" : "error");
          }
        } finally {
          steering?.stop();
          signal?.removeEventListener("abort", cancel);
          if (prompting && !settled && entry.pending) cancel();
          try {
            if (connection.pid) options?.onProcessExit?.({ pid: connection.pid, resident: keepAlive });
            await release(entry);
          } finally {
            running.delete(sessionId);
          }
        }
      }
    },

    async getSessionInfo(sessionId) {
      const meta = await store.get(sessionId);
      return meta ? { sessionId, ...meta } : undefined;
    },

    async closeSession(sessionId) {
      await closeAntiSession(sessionId);
    },
  };
}
