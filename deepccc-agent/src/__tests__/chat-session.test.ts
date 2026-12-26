import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "../config.js";
import { estimateBuiltinContextTokens } from "../context.js";

const streamTextMock = vi.fn();
const generateTextMock = vi.fn();
const createRawStreamLogMock = vi.fn();
const rawLogWriteLineMock = vi.fn();
const rawLogCloseMock = vi.fn();
const originalRawStreamLogs = structuredClone(config.rawStreamLogs);
const originalStreaming = config.streaming;
const originalProvider = config.provider;
const originalEffort = config.effort;
const originalMaxOutputTokens = config.maxOutputTokens;
const originalVisionModel = config.visionModel;
const createOpenAICompatibleMock = vi.fn(() => (modelId: string) => ({ modelId }));
const createAnthropicMock = vi.fn(() => (modelId: string) => ({ modelId, provider: "anthropic" }));

vi.mock("@ai-sdk/openai-compatible", () => ({
  createOpenAICompatible: createOpenAICompatibleMock,
}));

vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: createAnthropicMock,
}));

vi.mock("ai", () => ({
  streamText: streamTextMock,
  generateText: generateTextMock,
  isLoopFinished: vi.fn(() => ({ loopFinished: true })),
  stepCountIs: vi.fn((count: number) => ({ count })),
  jsonSchema: vi.fn((schema: unknown) => schema),
  tool: vi.fn((definition: unknown) => definition),
}));

vi.mock("../raw-stream-log.js", () => ({
  createRawStreamLog: createRawStreamLogMock,
}));

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

async function* textStream(...chunks: string[]): AsyncIterable<string> {
  for (const chunk of chunks) yield chunk;
}

async function* fullStream(...parts: unknown[]): AsyncIterable<unknown> {
  for (const part of parts) yield part;
  if (!parts.some(part => (part as { type?: string }).type === "finish")) yield { type: "finish", finishReason: "stop" };
}

async function* malformedThenAbort(text: string): AsyncIterable<unknown> {
  yield { type: "text-delta", text };
  const error = new Error("aborted");
  error.name = "AbortError";
  throw error;
}

beforeEach(() => {
  config.provider = "openai-chat-completions";
  config.streaming = true;
  config.effort = "";
  config.maxOutputTokens = undefined;
  config.visionModel = "";
});

afterEach(() => {
  streamTextMock.mockReset();
  generateTextMock.mockReset();
  createRawStreamLogMock.mockReset();
  rawLogWriteLineMock.mockReset();
  rawLogCloseMock.mockReset();
  config.rawStreamLogs = structuredClone(originalRawStreamLogs);
  config.provider = originalProvider;
  config.streaming = originalStreaming;
  config.effort = originalEffort;
  config.maxOutputTokens = originalMaxOutputTokens;
  config.visionModel = originalVisionModel;
  createOpenAICompatibleMock.mockClear();
  createAnthropicMock.mockClear();
  vi.useRealTimers();
});

describe("ChatSession response transport", () => {
  it.each([false,true])("traces the actual prepared tool view only for explicit raw streaming (raw=%s)",async raw=>{
    const {ChatSession}=await import("../index.js");
    const content="original evidence\r\n"+"x".repeat(42_000)+"\r\nend";
    let actualOutput:unknown;
    streamTextMock.mockImplementationOnce(options=>({fullStream:(async function*(){
      const call={type:"tool-call",toolCallId:"view-call",toolName:"read_file",input:{path:"evidence.txt"}};
      const output={content,truncated:false};
      yield call;
      yield {type:"tool-result",toolCallId:"view-call",toolName:"read_file",output};
      const prepared=await options.prepareStep({messages:[...options.messages,
        {role:"assistant",content:[call]},
        {role:"tool",content:[{type:"tool-result",toolCallId:"view-call",toolName:"read_file",output:{type:"json",value:output}}]}],stepNumber:1});
      actualOutput=prepared.messages.at(-1).content[0].output;
      yield {type:"text-delta",text:"observed"};
      yield {type:"finish",finishReason:"stop"};
    })()}));
    const session=new ChatSession({apiKey:"sk-test"},{persist:false,redactEvents:!raw});
    const events=await collect(session.chat("read specified evidence")) as any[];
    const views=events.filter(event=>event.type==="model_tool_view");
    expect(views.length).toBe(raw?1:0);
    if(raw){
      expect(views[0].tool_call_id).toBe("view-call");
      expect(views[0].step_number).toBe(1);
      expect(views[0].changed).toBe(false);
      expect(views[0].content).toEqual(actualOutput);
      expect(events.findIndex(event=>event.type==="model_tool_view")).toBeGreaterThan(events.findIndex(event=>event.type==="tool_result"));
      expect(events.findIndex(event=>event.type==="model_tool_view")).toBeLessThan(events.findIndex(event=>event.type==="text"));
    }
  });
  it("keeps a recoverable original across a live caller injection instead of replaying a bare placeholder",async()=>{
    const {ChatSession}=await import("../index.js");
    const dir=await mkdtemp(join(tmpdir(),"deepccc-argument-injection-"));
    try{
      const code="// original before caller injection\n".repeat(3000);
      streamTextMock.mockImplementationOnce(options=>({fullStream:(async function*(){
        yield {type:"tool-call",toolCallId:"injected-argument-call",toolName:"run_script",input:{language:"node",code}};
        yield {type:"tool-result",toolCallId:"injected-argument-call",toolName:"run_script",output:{exitCode:0,stdout:"ok"}};
        await options.prepareStep({messages:options.messages,stepNumber:1});
      })()}));
      streamTextMock.mockReturnValueOnce({fullStream:fullStream({type:"text-delta",text:"continued"})});
      const drain=vi.fn().mockReturnValueOnce("caller follow-up").mockReturnValue(undefined);
      const session=new ChatSession({apiKey:"sk-test"},{cwd:dir,contextDir:dir,sessionId:"argument-injection",persist:true});
      await collect(session.chat("continue",undefined,drain));
      const state=JSON.parse(await readFile(join(dir,"argument-injection","context.json"),"utf8"));
      const saved=state.messages.find((m:any)=>m.toolCalls?.some((c:any)=>c.id==="injected-argument-call"));
      const marker=JSON.parse(saved.toolCalls[0].input).code;
      const filename=marker.match(/artifact=([a-f0-9]{64}\.txt)/)?.[1];expect(filename).toBeDefined();
      expect(await readFile(join(dir,"argument-injection","tool-arguments",filename),"utf8")).toBe(code);
      expect(JSON.stringify(streamTextMock.mock.calls[1][0].messages)).toContain("artifact=");
      expect(JSON.stringify(streamTextMock.mock.calls[1][0].messages)).toContain("caller follow-up");
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  it.each([false,true])("saves recoverable original tool arguments on persisted chat completion (interrupted=%s)",async interrupted=>{
    const {ChatSession}=await import("../index.js");
    const dir=await mkdtemp(join(tmpdir(),"deepccc-argument-transport-"));
    try{
      const code="// original generated input\n".repeat(4000)+"console.log('complete');\n";
      async function* parts(){
        yield {type:"tool-call",toolCallId:"argument-call",toolName:"run_script",input:{language:"node",code}};
        yield {type:"tool-result",toolCallId:"argument-call",toolName:"run_script",output:{exitCode:0,stdout:"ok"}};
        if(interrupted){const error=new Error("aborted");error.name="AbortError";throw error;}
        yield {type:"finish",finishReason:"stop"};
      }
      streamTextMock.mockReturnValueOnce({fullStream:parts()});
      const session=new ChatSession({apiKey:"sk-test"},{cwd:dir,contextDir:dir,sessionId:"argument-transport",persist:true});
      await collect(session.chat("continue"));
      const state=JSON.parse(await readFile(join(dir,"argument-transport","context.json"),"utf8"));
      const saved=state.messages.find((m:any)=>m.role==="assistant");
      const marker=JSON.parse(saved.toolCalls[0].input).code;
      const filename=marker.match(/artifact=([a-f0-9]{64}\.txt)/)?.[1];expect(filename).toBeDefined();
      expect(await readFile(join(dir,"argument-transport","tool-arguments",filename),"utf8")).toBe(code);
      const request=streamTextMock.mock.calls[0][0];expect(request.system).toContain(join(dir,"argument-transport","tool-arguments"));
      const read=await request.tools.read_file.execute({path:join(dir,"argument-transport","tool-arguments",filename)});
      expect(read.content).toContain("original generated input");
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  it("bounds oversized project guidance while retaining its head, tail and local overrides", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-large-project-guidance-"));
    await writeFile(join(dir, "AGENTS.md"), "CURRENT_PROJECT_RULE\n" + "obsolete audit checkpoint\n".repeat(50_000) + "\nTAIL_PROJECT_RULE");
    await writeFile(join(dir, "AGENTS.local.md"), "LOCAL_PROJECT_OVERRIDE");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });
    await collect(new ChatSession({ apiKey: "sk-test" }, { cwd: dir, persist: false }).chat("continue"));
    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).toContain("CURRENT_PROJECT_RULE");
    expect(system).toContain("TAIL_PROJECT_RULE");
    expect(system).toContain("LOCAL_PROJECT_OVERRIDE");
    expect(Buffer.byteLength(system)).toBeLessThan(100_000);
    expect(system).toMatch(/(?:omitted|excerpt|截断)/i);
  });

  it("restricts actual tools and skips automatic workspace maps outside the allowlist", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-selected-tools-"));
    await writeFile(join(dir, "model.py"), "class PrivateNavigationFixture: pass\n");
    const session = new ChatSession({ apiKey: "sk-test" }, {
      cwd: dir, persist: false, allowedTools: ["read_file", "run_script"],
    });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });
    await collect(session.chat("项目实现了吗"));
    const request = streamTextMock.mock.calls.at(-1)?.[0];
    expect(Object.keys(request.tools)).toEqual(["read_file", "run_script"]);
    expect(request.tools.run_process).toBeUndefined();
    expect(request.tools.task).toBeUndefined();
    expect(JSON.stringify(request.messages)).not.toContain("PrivateNavigationFixture");
  });

  it("rejects an unknown allowed tool before either generation transport is used", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" }, { allowedTools: ["missing_tool"] });
    await expect(collect(session.chat("hello"))).rejects.toThrow(/Unknown allowed tool/);
    expect(streamTextMock).not.toHaveBeenCalled();
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("keeps the full builtin tool surface when no allowlist is configured", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-default-tools-"));
    const session = new ChatSession({ apiKey: "sk-test" }, { cwd: dir, persist: false });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });
    await collect(session.chat("hello"));
    const request = streamTextMock.mock.calls.at(-1)?.[0];
    for (const name of ["read_file", "create_file", "run_script", "run_process", "search_code", "workspace_map", "task"]) {
      expect(request.tools[name]).toBeDefined();
    }
  });

  it.each([undefined, "", "   "])("uses the actual main model for images when visionModel is %s", async (visionModel) => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-default-vision-"));
    const image = join(dir, "pixel.png");
    await writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6mS8AAAAASUVORK5CYII=", "base64"));
    const session = new ChatSession({ apiKey: "sk-test", model: "actual-main-vision", visionModel }, { cwd: dir, persist: false });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });
    await collect(session.chat(`[图片] ${image}`));
    const request = streamTextMock.mock.calls[0]?.[0];
    const prepared = await request.prepareStep({ messages: request.messages, stepNumber: 0 });
    expect(request.model.modelId).toBe("actual-main-vision");
    expect(JSON.stringify(prepared.messages)).toContain('"type":"image"');
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("uses an explicitly configured image model before the actual main model", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-explicit-vision-"));
    const image = join(dir, "pixel.png");
    await writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6mS8AAAAASUVORK5CYII=", "base64"));
    config.visionModel = "dedicated-vision";
    generateTextMock.mockResolvedValueOnce({ text: "one pixel" });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });
    const session = new ChatSession({ apiKey: "sk-test", model: "actual-main" }, { cwd: dir, persist: false });
    await collect(session.chat(`[图片] ${image}`));
    const request = streamTextMock.mock.calls[0]?.[0];
    const prepared = await request.prepareStep({ messages: request.messages, stepNumber: 0 });
    expect(generateTextMock.mock.calls[0]?.[0].model.modelId).toBe("dedicated-vision");
    expect(streamTextMock.mock.calls[0]?.[0].model.modelId).toBe("actual-main");
    expect(JSON.stringify(prepared.messages)).not.toContain('"type":"image"');
  });

  it("injects refreshed navigation without accumulating maps in conversation history", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-orientation-"));
    await writeFile(join(dir,"model.py"),"class ExistingPolicy: pass\n");
    const session = new ChatSession({apiKey:"sk-test"}, {cwd:dir, persist:false});
    streamTextMock.mockReturnValueOnce({textStream:textStream("ok")});
    await collect(session.chat("项目实现了吗"));
    const first = streamTextMock.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(first.messages)).toContain("ExistingPolicy");
    expect(first.tools.workspace_map).toBeDefined();
    expect(first.tools.remember_project_fact).toBeDefined();
    expect(first.system).toContain("不是访问禁区");
    await writeFile(join(dir,"model.py"),"class NewPolicy: pass\n");
    streamTextMock.mockReturnValueOnce({textStream:textStream("ok")});
    await collect(session.chat("继续"));
    const second = streamTextMock.mock.calls.at(-1)?.[0];
    const maps = second.messages.filter((m: {content:unknown}) => typeof m.content === "string" && m.content.includes("[Workspace map:"));
    expect(maps).toHaveLength(1);
    expect(maps[0].content).toContain("NewPolicy");
    expect(maps[0].content).not.toContain("ExistingPolicy");
  });

  it("installs an intra-turn tool context budget for later model steps", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" }, { persist: false });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });
    await collect(session.chat("检查当前项目实现"));
    const prepareStep = streamTextMock.mock.calls[0]?.[0].prepareStep as ((input: {
      messages: Array<Record<string, unknown>>;
      stepNumber: number;
    }) => Promise<{ messages: unknown[] }>);
    expect(prepareStep).toBeTypeOf("function");
    const messages = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "old", toolName: "read_file", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "old", toolName: "read_file", output: { type: "text", value: "x".repeat(150_000) } }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "new", toolName: "read_file", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "new", toolName: "read_file", output: { type: "text", value: "latest" } }] },
    ];
    const prepared = await prepareStep({ messages, stepNumber: 2 });
    expect(JSON.stringify(prepared.messages)).toContain("latest");
    expect(JSON.stringify(prepared.messages)).toContain("tool result shortened");
    expect(JSON.stringify(prepared.messages).length).toBeLessThan(JSON.stringify(messages).length);
  });

  it("restores an actually read skill after bounded history replaces its output", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" }, { persist: false });
    const path = "/work/.agents/skills/audit/SKILL.md";
    const content = "begin\n" + "rule ".repeat(900) + "MIDDLE_MANDATORY_INSTRUCTION" + "rule ".repeat(900);
    streamTextMock.mockReturnValueOnce({ fullStream: fullStream(
      { type: "tool-call", toolCallId: "loaded-skill", toolName: "read_file", input: { path } },
      { type: "tool-result", toolCallId: "loaded-skill", toolName: "read_file", output: { path, content, truncated: false } },
      { type: "text-delta", text: "ok" },
    ) });
    await collect(session.chat("load the current skill"));
    const request = streamTextMock.mock.calls[0]?.[0];
    const replay = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "loaded-skill", toolName: "read_file", input: { path } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "loaded-skill", toolName: "read_file",
        output: { type: "json", value: { path, content: "[[historical output unavailable]]" } } }] },
    ];
    const before = JSON.stringify(replay);
    const result = await request.prepareStep({ messages: replay, stepNumber: 2 });
    expect(JSON.stringify(result.messages)).toContain("MIDDLE_MANDATORY_INSTRUCTION");
    expect(JSON.stringify(replay)).toBe(before);
  });
  it.each(["missing", "length", "error"])("rejects an incomplete provider finish: %s", async (reason) => {
    const { ChatSession } = await import("../index.js");
    const contextDir = await mkdtemp(join(tmpdir(), "deepccc-incomplete-"));
    const session = new ChatSession({ apiKey: "sk-test" }, { contextDir, cwd: "F:/repo" });
    streamTextMock.mockReturnValueOnce({ fullStream: (async function* () {
      yield { type: "text-delta", text: "partial" };
      if (reason !== "missing") yield { type: "finish", finishReason: reason };
    })() });
    const events: Array<{ type: string }> = [];
    await expect((async () => { for await (const e of session.chat("hi")) events.push(e); })()).rejects.toThrow();
    expect(events.some(e => e.type === "done")).toBe(false);
    expect(events.some(e => e.type === "text")).toBe(true);
  });
  it("emits an invisible progress heartbeat for provider reasoning deltas", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(
        { type: "reasoning-delta", text: "still thinking" },
        { type: "text-delta", text: "done" },
        { type: "finish", finishReason: "stop" },
      ),
    });

    const events = await collect(session.chat("think carefully"));

    expect(events).toContainEqual({ type: "progress", phase: "reasoning" });
  });

  it("retries malformed DSML tool markup without persisting the rejected assistant reply", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    const malformed = "[调用 create_file]\n</｜｜DSML｜｜parameter>";
    streamTextMock
      .mockReturnValueOnce({
        fullStream: fullStream(
          { type: "text-delta", text: malformed },
          { type: "finish", finishReason: "stop" },
        ),
      })
      .mockReturnValueOnce({
        fullStream: fullStream(
          { type: "text-delta", text: "已通过结构化工具调用完成" },
          { type: "finish", finishReason: "stop" },
        ),
      });

    const events = await collect(session.chat("创建文件"));

    expect(streamTextMock).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual({ type: "text_reset" });
    expect(events.at(-1)).toEqual({ type: "done", text: "已通过结构化工具调用完成" });
    expect(session.history.map((message) => message.content).join("\n")).not.toContain("DSML");
    expect(session.history.map((message) => message.content).join("\n")).toContain("已通过结构化工具调用完成");
    expect(streamTextMock.mock.calls[1]?.[0].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        content: expect.stringContaining("不要把 DSML"),
      }),
    ]));
  });

  it("retries copied tool transcript text instead of treating it as executed tools", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    const imitated = [
      "先检查状态。",
      "[工具调用]",
      "[工具记录]",
      "tool_call run_command: {\"command\":\"git status\"}",
      "tool_result run_command: {\"exitCode\":0}",
    ].join("\n");
    streamTextMock
      .mockReturnValueOnce({ fullStream: fullStream({ type: "text-delta", text: imitated }) })
      .mockReturnValueOnce({ fullStream: fullStream({ type: "text-delta", text: "已通过真实工具调用完成检查。" }) });

    const events = await collect(session.chat("检查仓库"));

    expect(streamTextMock).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual({ type: "text_reset" });
    expect(events.at(-1)).toEqual({ type: "done", text: "已通过真实工具调用完成检查。" });
    expect(session.history.map((message) => message.content).join("\n")).not.toContain("tool_call run_command");
    expect(JSON.stringify(streamTextMock.mock.calls[1]?.[0].messages)).toContain("不要伪造工具已执行");
  });

  it("fails closed when copied tool transcript text repeats after recovery", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    const imitated = "[工具调用]\n[工具记录]\ntool_call run_command: {\"command\":\"git status\"}";
    streamTextMock
      .mockReturnValueOnce({ fullStream: fullStream({ type: "text-delta", text: imitated }) })
      .mockReturnValueOnce({ fullStream: fullStream({ type: "text-delta", text: imitated }) });

    await expect(collect(session.chat("检查仓库"))).rejects.toThrow("工具调用协议异常");

    expect(streamTextMock).toHaveBeenCalledTimes(2);
    expect(session.history.map((message) => message.content).join("\n")).not.toContain("tool_call run_command");
  });

  it("fails closed after a repeated malformed DSML reply and keeps it out of history", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    const malformed = "[调用 create_file]\n</｜｜DSML｜｜parameter>";
    streamTextMock
      .mockReturnValueOnce({ fullStream: fullStream({ type: "text-delta", text: malformed }) })
      .mockReturnValueOnce({ fullStream: fullStream({ type: "text-delta", text: malformed }) });

    await expect(collect(session.chat("创建文件"))).rejects.toThrow("工具调用协议异常");

    expect(streamTextMock).toHaveBeenCalledTimes(2);
    expect(session.history.map((message) => message.content).join("\n")).not.toContain("DSML");
  });

  it("does not persist malformed DSML output when its provider stream is interrupted", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    streamTextMock.mockReturnValueOnce({
      fullStream: malformedThenAbort("[调用 create_file]\n</｜｜DSML｜｜parameter>"),
    });

    const events = await collect(session.chat("创建文件"));

    expect(events).toContainEqual({ type: "text_reset" });
    expect(session.history.map((message) => message.content).join("\n")).not.toContain("DSML");
  });

  it("does not retry after structured tools already ran, preventing duplicate side effects", async () => {
    const { ChatSession } = await import("../index.js");
    const session = new ChatSession({ apiKey: "sk-test" });
    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(
        { type: "tool-call", toolCallId: "call-1", toolName: "create_file", input: { path: "a.txt" } },
        { type: "tool-result", toolCallId: "call-1", toolName: "create_file", output: "ok" },
        { type: "text-delta", text: "[调用 create_file]\n</｜｜DSML｜｜parameter>" },
      ),
    });

    await expect(collect(session.chat("创建文件"))).rejects.toThrow("避免重复执行工具");

    expect(streamTextMock).toHaveBeenCalledTimes(1);
    expect(session.history.map((message) => message.content).join("\n")).not.toContain("DSML");
  });

  it("uses the explicitly selected Chat Completions provider", async () => {
    const { ChatSession } = await import("../index.js");

    new ChatSession({ apiKey: "sk-test", baseURL: "https://gateway.example", model: "model-a" });

    expect(createOpenAICompatibleMock).toHaveBeenLastCalledWith(expect.objectContaining({
      baseURL: "https://gateway.example",
      apiKey: "sk-test",
    }));
    expect(createAnthropicMock).not.toHaveBeenCalled();
  });

  it("uses the Anthropic base URL exactly as provided (no automatic /v1 append)", async () => {
    const { ChatSession } = await import("../index.js");

    new ChatSession({
      provider: "anthropic",
      apiKey: "sk-test",
      baseURL: "https://api.deepseek.com/anthropic/v1",
      model: "model-a",
    });

    expect(createAnthropicMock).toHaveBeenLastCalledWith({
      baseURL: "https://api.deepseek.com/anthropic/v1",
      apiKey: "sk-test",
    });
    expect(createOpenAICompatibleMock).not.toHaveBeenCalled();
  });

  it("shares the main model instance when subModel is not configured (zero extra cost)", async () => {
    const { ChatSession } = await import("../index.js");

    const session = new ChatSession({
      apiKey: "sk-test",
      baseURL: "https://gateway.example",
      model: "model-a",
      subModel: "",
    });
    const anySession = session as unknown as { model: { modelId: string }; subModel: { modelId: string } };

    expect(anySession.model.modelId).toBe("model-a");
    expect(anySession.subModel).toBe(anySession.model);
  });

  it("instantiates a separate subModel when configured (lightweight steps use it)", async () => {
    const { ChatSession } = await import("../index.js");

    const session = new ChatSession({
      apiKey: "sk-test",
      baseURL: "https://gateway.example",
      model: "model-a",
      subModel: "model-b",
    });
    const anySession = session as unknown as { model: { modelId: string }; subModel: { modelId: string } };

    expect(anySession.model.modelId).toBe("model-a");
    expect(anySession.subModel.modelId).toBe("model-b");
    expect(anySession.subModel).not.toBe(anySession.model);
  });

  it("keeps an existing /v1 suffix and maps Anthropic effort to output_config.effort", async () => {
    const { ChatSession } = await import("../index.js");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });
    const session = new ChatSession({
      provider: "anthropic",
      apiKey: "sk-test",
      baseURL: "https://gateway.example/v1/",
      model: "model-a",
      effort: "high",
    });

    await collect(session.chat("hello"));

    expect(createAnthropicMock).toHaveBeenLastCalledWith({
      baseURL: "https://gateway.example/v1",
      apiKey: "sk-test",
    });
    expect(streamTextMock).toHaveBeenCalledOnce();
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      providerOptions: { anthropic: { effort: "high" } },
    });
  });

  it("omits providerOptions when effort is empty for the Anthropic protocol", async () => {
    const { ChatSession } = await import("../index.js");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });
    const session = new ChatSession({
      provider: "anthropic",
      apiKey: "sk-test",
      baseURL: "https://gateway.example",
      model: "model-a",
    });

    await collect(session.chat("hello"));

    expect(streamTextMock).toHaveBeenCalledOnce();
    expect(streamTextMock.mock.calls[0]?.[0]).not.toHaveProperty("providerOptions");
  });

  it("adds the JSON tool compatibility note to Anthropic user messages", async () => {
    const { ChatSession } = await import("../index.js");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });
    const session = new ChatSession({
      provider: "anthropic",
      apiKey: "sk-test",
      baseURL: "https://gateway.example",
      model: "model-a",
    });

    await collect(session.chat("delete the orphan directory"));

    const messages = streamTextMock.mock.calls[0]?.[0].messages as Array<{
      role: string;
      content: string;
    }>;
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("tool-call arguments use JSON encoding"),
    });
    expect(messages.at(-1)?.content).toContain(
      "final reply does not need to be JSON",
    );
  });

  it("maps OpenAI-compatible effort under the configured provider name", async () => {
    const { ChatSession } = await import("../index.js");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });
    const session = new ChatSession({
      provider: "openai-chat-completions",
      apiKey: "sk-test",
      baseURL: "https://gateway.example",
      model: "model-a",
      effort: "max",
    });

    await collect(session.chat("hello"));

    expect(streamTextMock).toHaveBeenCalledOnce();
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      providerOptions: { deepccc: { reasoningEffort: "max" } },
    });
  });

  it("forwards an explicit maxOutputTokens override to the main generation", async () => {
    const { ChatSession } = await import("../index.js");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });
    const session = new ChatSession({
      apiKey: "sk-test",
      maxOutputTokens: 8_192,
    });

    await collect(session.chat("hello"));

    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({
      maxOutputTokens: 8_192,
    });
  });

  it("inherits maxOutputTokens from DeepCCC config and omits it when unset", async () => {
    const { ChatSession } = await import("../index.js");
    streamTextMock.mockImplementation(() => ({ textStream: textStream("done") }));
    config.maxOutputTokens = 16_384;

    await collect(new ChatSession({ apiKey: "sk-test" }).chat("configured"));
    expect(streamTextMock.mock.calls[0]?.[0]).toMatchObject({ maxOutputTokens: 16_384 });

    streamTextMock.mockClear();
    config.maxOutputTokens = undefined;
    await collect(new ChatSession({ apiKey: "sk-test" }).chat("provider default"));
    expect(streamTextMock.mock.calls[0]?.[0]).not.toHaveProperty("maxOutputTokens");
  });

  it("asks the provider to include usage in streaming responses", async () => {
    const { ChatSession } = await import("../index.js");

    new ChatSession({ apiKey: "sk-test" });

    expect(createOpenAICompatibleMock).toHaveBeenLastCalledWith(expect.objectContaining({
      includeUsage: true,
    }));
  });

  it("uses generateText and preserves text/tool events when streaming is disabled", async () => {
    const { ChatSession } = await import("../index.js");
    config.streaming = false;
    generateTextMock.mockResolvedValueOnce({
      text: "done",
      steps: [{
        text: "done",
        toolCalls: [{
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "read_file",
          input: { path: "package.json" },
        }],
        toolResults: [{
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "read_file",
          input: { path: "package.json" },
          output: { content: "{}" },
        }],
      }],
    });
    const session = new ChatSession({ apiKey: "sk-test" });

    const events = await collect(session.chat("read package"));

    expect(streamTextMock).not.toHaveBeenCalled();
    expect(generateTextMock).toHaveBeenCalledOnce();
    expect(events).toContainEqual({
      type: "tool_use",
      id: "call-1",
      name: "read_file",
      input: { path: "package.json" },
    });
    expect(events).toContainEqual({
      type: "tool_result",
      tool_use_id: "call-1",
      name: "read_file",
      content: { content: "{}" },
      is_error: false,
    });
    expect(events).toContainEqual({ type: "text", text: "done", accumulated: "done" });
    expect(events).toContainEqual({ type: "done", text: "done" });
  });
});

describe("ChatSession context management", () => {
  it("keeps the generalized evidence gate in the stable system prompt prefix", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-evidence-gate-"));
    await writeFile(join(dir, "AGENTS.md"), "PROJECT GUIDANCE MARKER", "utf-8");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "evidence-gate",
        systemPrompt: "CUSTOM PROMPT MARKER",
      },
    );
    await collect(session.chat("diagnose a consequential problem"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).toContain("## 证据门控结论");
    expect(system).toContain("权威事实来源");
    expect(system).toContain("区分直接观察与推断");
    expect(system).toContain("合理的替代解释");
    expect(system).toContain("运行时结论用运行时行为");
    expect(system).toContain("说明不确定性");
    expect(system).toContain("一旦已有决定性证据");
    expect(system).not.toContain("CodesForUnity");
    expect(system.indexOf("## 证据门控结论")).toBeLessThan(
      system.indexOf("PROJECT GUIDANCE MARKER"),
    );
    expect(system.indexOf("## 证据门控结论")).toBeLessThan(
      system.indexOf("当前工作目录"),
    );
    expect(system.indexOf("## 证据门控结论")).toBeLessThan(
      system.indexOf("CUSTOM PROMPT MARKER"),
    );
  });

  it("keeps source-attribution discipline in the stable system prompt prefix", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-attribution-"));
    await writeFile(join(dir, "AGENTS.md"), "PROJECT GUIDANCE MARKER", "utf-8");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "source-attribution",
        systemPrompt: "CUSTOM PROMPT MARKER",
      },
    );
    await collect(session.chat("check where a project setting came from"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    // 归因纪律：文档里有不等于用户说过，不能把助手写入当成用户设定
    expect(system).toContain("区分来源归属");
    expect(system).toContain("不等于用户说过");
    expect(system).toContain("必须能指向用户消息原文");
    expect(system).toContain("标注来源或“待定”");
    expect(system.indexOf("区分来源归属")).toBeLessThan(
      system.indexOf("PROJECT GUIDANCE MARKER"),
    );
    expect(system.indexOf("区分来源归属")).toBeLessThan(
      system.indexOf("CUSTOM PROMPT MARKER"),
    );
  });

  it("keeps execution discipline sections in the stable system prompt prefix", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-discipline-"));
    await writeFile(join(dir, "AGENTS.md"), "PROJECT GUIDANCE MARKER", "utf-8");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "execution-discipline",
        systemPrompt: "CUSTOM PROMPT MARKER",
      },
    );
    await collect(session.chat("build a feature"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    // 先盘点再动手：动手前低开销盘点 + 输出含验证策略的计划
    expect(system).toContain("## 行动前先调查");
    expect(system).toContain("以低成本盘点环境");
    expect(system).toContain("如何验证结果");
    // 授权自主：用户委托决策后只问真正阻塞项，不抛实现级选择题
    expect(system).toContain("## 授权范围");
    expect(system).toContain("不可逆操作");
    expect(system).toContain("不要把实现级选择题抛回给用户");
    // 交付自检：声明做了什么/如何验证/未验证项
    expect(system).toContain("## 交付前自检");
    expect(system).toContain("未验证或有风险");
    expect(system).toContain("当前证据不支持");
    expect(system).toContain("一次合并后的回答");
    // 稳定前缀全部位于项目指令与 runtime 上下文之前
    for (const section of ["## 行动前先调查", "## 授权范围", "## 交付前自检"]) {
      expect(system.indexOf(section)).toBeGreaterThan(0);
      expect(system.indexOf(section)).toBeLessThan(system.indexOf("PROJECT GUIDANCE MARKER"));
      expect(system.indexOf(section)).toBeLessThan(system.indexOf("当前工作目录"));
      expect(system.indexOf(section)).toBeLessThan(system.indexOf("CUSTOM PROMPT MARKER"));
    }
  });

  it("injects cwd project instruction files before runtime workspace details", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-instructions-"));
    await writeFile(join(dir, "AGENTS.md"), "agents root guidance", "utf-8");
    await writeFile(join(dir, "AGENTS.local.md"), "agents local guidance", "utf-8");
    await writeFile(join(dir, "CLAUDE.md"), "claude root guidance", "utf-8");
    await writeFile(join(dir, "CLAUDE.local.md"), "claude local guidance", "utf-8");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "project-instructions",
      },
    );
    await collect(session.chat("hi"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).toContain("## 项目指令");
    expect(system).toContain("### AGENTS.md");
    expect(system).toContain("agents root guidance");
    expect(system).toContain("### AGENTS.local.md");
    expect(system).toContain("agents local guidance");
    expect(system).toContain("### CLAUDE.md");
    expect(system).toContain("claude root guidance");
    expect(system).toContain("### CLAUDE.local.md");
    expect(system).toContain("claude local guidance");

    expect(system.indexOf("agents root guidance")).toBeLessThan(system.indexOf("agents local guidance"));
    expect(system.indexOf("agents local guidance")).toBeLessThan(system.indexOf("claude root guidance"));
    expect(system.indexOf("claude root guidance")).toBeLessThan(system.indexOf("claude local guidance"));
    expect(system.indexOf("claude local guidance")).toBeLessThan(system.indexOf(dir));
  });

  it("places the volatile skills index at the very end of system prompt", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-skill-order-"));
    const skillsDir = join(dir, "skills");
    await mkdir(join(skillsDir, "demo-skill"), { recursive: true });
    await writeFile(
      join(skillsDir, "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: demo description\n---\n\nbody\n",
      "utf-8",
    );
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "skill-order",
        systemPrompt: "CUSTOM PROMPT MARKER",
        skillsDirs: [skillsDir],
      },
    );
    await collect(session.chat("hi"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).toContain("demo-skill");
    expect(system).toContain("CUSTOM PROMPT MARKER");
    expect(system).toContain("当前工作目录");
    // 稳定性排序：固定规则 → 项目指令 → runtime → custom → 技能索引（最后）
    expect(system.indexOf("CUSTOM PROMPT MARKER")).toBeGreaterThan(
      system.indexOf("当前工作目录"),
    );
    expect(system.indexOf("demo-skill")).toBeGreaterThan(system.indexOf("CUSTOM PROMPT MARKER"));
  });

  it("does not read project instruction files from parent directories", async () => {
    const { ChatSession } = await import("../index.js");
    const parent = await mkdtemp(join(tmpdir(), "deepccc-session-parent-instructions-"));
    const child = join(parent, "child");
    await mkdir(child);
    await writeFile(join(parent, "AGENTS.md"), "parent-only guidance", "utf-8");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: child,
        sessionId: "no-parent-instructions",
      },
    );
    await collect(session.chat("hi"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).not.toContain("parent-only guidance");
  });

  it("uses loop-finished stopping by default", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-unlimited-"));
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "unlimited-steps",
      },
    );
    await collect(session.chat("run a multi-stage workflow"));

    expect(streamTextMock).toHaveBeenLastCalledWith(expect.objectContaining({
      stopWhen: { loopFinished: true },
    }));
  });

  it("uses a configured tool step limit when provided", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-step-budget-"));
    streamTextMock.mockReturnValueOnce({ textStream: textStream("done") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "step-budget",
        maxSteps: 7,
      },
    );
    await collect(session.chat("run a bounded workflow"));

    expect(streamTextMock).toHaveBeenLastCalledWith(expect.objectContaining({
      stopWhen: { count: 7 },
    }));
  });

  it("forces a final summary when a bounded child task exhausts its steps", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-child-summary-"));
    streamTextMock.mockReturnValueOnce({ textStream: textStream("parent ready") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "child-summary-parent",
      },
    );
    await collect(session.chat("prepare"));

    const tools = streamTextMock.mock.calls[0]?.[0].tools as Record<
      string,
      { execute: (input: unknown, options?: { abortSignal?: AbortSignal }) => Promise<any> }
    >;
    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(
        { type: "text-delta", text: "我先调查。" },
        {
          type: "tool-call",
          toolCallId: "child-call",
          toolName: "search_code",
          input: { query: "marker" },
        },
        {
          type: "tool-result",
          toolCallId: "child-call",
          toolName: "search_code",
          output: { matches: ["evidence"] },
        },
        { type: "finish", finishReason: "tool-calls" },
      ),
    });
    generateTextMock.mockResolvedValueOnce({ text: "基于已收集证据的最终总结" });

    const result = await tools.task.execute(
      { description: "完整调查", maxSteps: 37 },
      {},
    );

    expect(streamTextMock).toHaveBeenLastCalledWith(expect.objectContaining({
      stopWhen: { count: 37 },
    }));
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "tool",
          content: expect.arrayContaining([
            expect.objectContaining({
              output: expect.objectContaining({
                value: expect.objectContaining({
                  matches: expect.arrayContaining(["evidence"]),
                }),
              }),
            }),
          ]),
        }),
      ]),
    }));
    expect(generateTextMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("tools");
    expect(result).toEqual({ result: "基于已收集证据的最终总结" });
  });

  it("lets the parent stop a background child and receive its evidence summary", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-child-stop-summary-"));
    streamTextMock.mockReturnValueOnce({ textStream: textStream("parent ready") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        cwd: dir,
        sessionId: "child-stop-parent",
      },
    );
    await collect(session.chat("prepare"));
    const tools = streamTextMock.mock.calls[0]?.[0].tools as Record<
      string,
      { execute: (input: any, options?: { abortSignal?: AbortSignal }) => Promise<any> }
    >;

    let markChildStarted!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      markChildStarted = resolve;
    });
    streamTextMock.mockImplementationOnce((options: { abortSignal: AbortSignal }) => ({
      fullStream: (async function* () {
        yield { type: "text-delta", text: "已找到一条证据。" };
        markChildStarted();
        await new Promise<void>((resolve) => {
          options.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      })(),
    }));
    generateTextMock.mockResolvedValueOnce({ text: "停止后的证据总结" });

    const started = await tools.task.execute({
      description: "持续调查",
      runInBackground: true,
      maxSteps: 60,
    });
    await childStarted;
    const stopped = await tools.task_stop.execute({ taskId: started.taskId });

    expect(stopped).toEqual(expect.objectContaining({
      running: false,
      stopped: true,
      result: "停止后的证据总结",
    }));
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      system: expect.stringContaining("最终总结器"),
      messages: expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining("停止继续调查") }),
      ]),
    }));
  });

  it("loads persisted context, compacts older messages, and persists the new assistant reply", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-context-"));

    const seed = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "integration",
        compactAtTokens: 10_000,
      },
    );
    streamTextMock.mockReturnValueOnce({ textStream: textStream("old answer") });
    await collect(seed.chat("old question"));

    generateTextMock.mockResolvedValueOnce({ text: "## Current Task\n- old question summarized" });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("new answer") });

    const restored = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "integration",
        compactAtTokens: 1,
        keepRecentMessages: 1,
      },
    );
    const events = await collect(restored.chat("new question"));

    expect(generateTextMock).toHaveBeenCalledOnce();
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      temperature: 0,
      maxOutputTokens: 16_384,
      providerOptions: { deepccc: { reasoningEffort: "none" } },
    }));
    expect(streamTextMock).toHaveBeenLastCalledWith(expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining("old question summarized") }),
        expect.objectContaining({ role: "user", content: "new question" }),
      ]),
    }));
    expect(events.slice(0, 3)).toEqual([
      { type: "status", phase: "compacting" },
      { type: "compact", compactedMessages: 2 },
      { type: "status", phase: "generating" },
    ]);
    expect(restored.history.map((m) => m.content).join("\n")).toContain("new answer");
  });

  it("injects a session-search recovery hint into model messages after compaction", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-recovery-hint-"));

    const seed = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "recovery-hint",
        compactAtTokens: 10_000,
      },
    );
    streamTextMock.mockReturnValueOnce({ textStream: textStream("old answer") });
    await collect(seed.chat("old question"));

    config.rawStreamLogs = {
      enabled: true,
      maxBytesPerTurn: 1024 * 1024,
      retentionDays: 7,
      keepCompleted: false,
    };
    generateTextMock.mockResolvedValueOnce({ text: "## Current Task\n- old question summarized" });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("new answer") });

    const restored = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "recovery-hint",
        compactAtTokens: 1,
        keepRecentMessages: 1,
      },
    );
    await collect(restored.chat("new question"));

    expect(streamTextMock).toHaveBeenLastCalledWith(expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({
          content: expect.stringContaining("session_search"),
        }),
        expect.objectContaining({
          content: expect.stringContaining("include_raw_logs=true"),
        }),
        expect.objectContaining({
          content: expect.stringContaining("session_id=\"recovery-hint\""),
        }),
        expect.objectContaining({
          content: expect.stringContaining("省略 session_id 做全库检索"),
        }),
      ]),
    }));
  });

  it("omits the recovery hint when raw stream logs are disabled", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-recovery-hint-disabled-"));

    const seed = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "recovery-hint-disabled",
        compactAtTokens: 10_000,
      },
    );
    streamTextMock.mockReturnValueOnce({ textStream: textStream("old answer") });
    await collect(seed.chat("old question"));

    config.rawStreamLogs = {
      enabled: false,
      maxBytesPerTurn: 1024 * 1024,
      retentionDays: 7,
      keepCompleted: false,
    };
    generateTextMock.mockResolvedValueOnce({ text: "## Current Task\n- old question summarized" });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("new answer") });

    const restored = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "recovery-hint-disabled",
        compactAtTokens: 1,
        keepRecentMessages: 1,
      },
    );
    await collect(restored.chat("new question"));

    const lastCall = streamTextMock.mock.calls.at(-1)?.[0];
    const messagesText = JSON.stringify(lastCall?.messages ?? []);
    expect(messagesText).not.toContain("include_raw_logs=true");
    expect(messagesText).toContain("原始消息未保留");
  });

  it("locks compaction to low effort under the Anthropic protocol", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-compaction-anthropic-effort-"));
    const base = { apiKey: "sk-test", provider: "anthropic" as const, baseURL: "https://gateway.example", model: "model-a" };

    const seed = new ChatSession(base, {
      persist: true,
      contextDir: dir,
      sessionId: "compaction-anthropic-effort",
      compactAtTokens: 10_000,
    });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("old answer") });
    await collect(seed.chat("old question"));

    generateTextMock.mockResolvedValueOnce({ text: "## Current Task\n- old question summarized" });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("new answer") });

    const restored = new ChatSession(base, {
      persist: true,
      contextDir: dir,
      sessionId: "compaction-anthropic-effort",
      compactAtTokens: 1,
      keepRecentMessages: 1,
    });
    await collect(restored.chat("new question"));

    expect(generateTextMock).toHaveBeenCalledOnce();
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      maxOutputTokens: 16_384,
      providerOptions: { anthropic: { effort: "low" } },
    }));
  });

  it("compacts in a single pass and keeps the conversation alive when the budget is still exceeded", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-compaction-single-pass-"));

    const seed = new ChatSession(
      { apiKey: "sk-test" },
      { persist: true, contextDir: dir, sessionId: "single-pass", compactAtTokens: 10_000 },
    );
    streamTextMock.mockReturnValueOnce({ textStream: textStream("old answer") });
    await collect(seed.chat("old question"));

    // 摘要故意无法满足紧凑预算（compactAtTokens=1 时保留的 recent 消息本身就超预算）：
    // 单轮压缩后不应抛"仍超预算"错误中断对话，而是继续生成回复，下次对话前再压缩。
    generateTextMock.mockResolvedValueOnce({ text: "## Current Task\n- short summary" });
    streamTextMock.mockReturnValueOnce({ textStream: textStream("new answer") });

    const restored = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "single-pass",
        compactAtTokens: 1,
        keepRecentMessages: 1,
      },
    );
    const events = await collect(restored.chat("new question"));

    // 单轮：generateText 只调用一次（不再 8 轮重试），且不抛错，对话正常完成
    expect(generateTextMock).toHaveBeenCalledOnce();
    expect(events).toContainEqual({ type: "compact", compactedMessages: expect.any(Number) });
    expect(events.at(-1)).toEqual({ type: "done", text: "new answer" });
  });

  it("times out context compaction independently before reply generation", async () => {
    vi.useFakeTimers();
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-compaction-timeout-"));
    const seed = new ChatSession(
      { apiKey: "sk-test" },
      { persist: true, contextDir: dir, sessionId: "timeout", compactAtTokens: 10_000 },
    );
    streamTextMock.mockReturnValueOnce({ textStream: textStream("old answer") });
    await collect(seed.chat("old question"));

    generateTextMock.mockImplementationOnce(({ abortSignal }: { abortSignal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
      }));
    const restored = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "timeout",
        compactAtTokens: 1,
        keepRecentMessages: 1,
        compactionTimeoutMs: 100,
      },
    );

    const result = collect(restored.chat("new question"));
    const timeoutAssertion = expect(result).rejects.toThrow("Context compaction timed out");
    await vi.waitFor(() => expect(generateTextMock).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(101);
    await timeoutAssertion;
    expect(streamTextMock).toHaveBeenCalledTimes(1);
  });

  it("streams tool calls and tool results from fullStream", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-tools-"));
    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        persist: true,
        contextDir: dir,
        sessionId: "tools",
      },
    );

    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(
        { type: "tool-call", toolCallId: "call-1", toolName: "read_file", input: { path: "package.json" } },
        { type: "tool-result", toolCallId: "call-1", toolName: "read_file", output: { content: "{}" } },
        { type: "text-delta", text: "done" },
      ),
    });

    const events = await collect(session.chat("read package"));

    expect(events).toContainEqual({
      type: "tool_use",
      id: "call-1",
      name: "read_file",
      input: { path: "package.json" },
    });
    expect(events).toContainEqual({
      type: "tool_result",
      tool_use_id: "call-1",
      name: "read_file",
      content: { content: "{}" },
      is_error: false,
    });
    expect(events).toContainEqual({ type: "text", text: "done", accumulated: "done" });
  });

  it("caps the total persisted structured tool payload for a turn", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-tool-cap-"));
    const session = new ChatSession(
      { apiKey: "sk-test" },
      { persist: true, contextDir: dir, sessionId: "tool-cap" },
    );
    const parts = Array.from({ length: 12 }, (_, index) => ({
      type: "tool-result",
      toolCallId: `call-${index}`,
      toolName: "read_file",
      output: { content: "x".repeat(8_000) },
    }));
    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(...parts, { type: "text-delta", text: "done" }),
    });

    await collect(session.chat("read many files"));

    const raw = await readFile(join(dir, "tool-cap", "context.json"), "utf8");
    const state = JSON.parse(raw) as { messages: Array<{ content: string; timeline?: Array<{ type: string; output?: string }> }> };
    expect(state.messages[1]?.content).toBe("done");
    const outputs = state.messages[1]!.timeline!.filter(part => part.type === "tool_result").map(part => part.output!);
    expect(outputs).toHaveLength(12);
    expect(outputs.reduce((sum, output) => sum + output.length, 0)).toBeLessThanOrEqual(24_000);
    for (const output of outputs) {
      expect(() => JSON.parse(output)).not.toThrow();
      expect(JSON.parse(output).content.length).toBeLessThan(8_000);
    }
  });

  it("persists structured tool calls without duplicating a text transcript", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-structured-tools-"));
    const session = new ChatSession(
      { apiKey: "sk-test" },
      { persist: true, contextDir: dir, sessionId: "structured-tools" },
    );

    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(
        { type: "text-delta", text: "先检查。" },
        { type: "tool-call", toolCallId: "call-1", toolName: "read_file", input: { path: "package.json" } },
        { type: "tool-result", toolCallId: "call-1", toolName: "read_file", output: { content: "{}" } },
        { type: "text-delta", text: "检查完成。" },
      ),
    });

    await collect(session.chat("read package"));

    const raw = await readFile(join(dir, "structured-tools", "context.json"), "utf8");
    const state = JSON.parse(raw) as { messages: Array<{ content: string; toolCalls?: unknown; timeline?: unknown }> };
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1].toolCalls).toEqual([
      { id: "call-1", name: "read_file", input: "{\"path\":\"package.json\"}", output: "{\"content\":\"{}\"}" },
    ]);
    expect(state.messages[1].timeline).toEqual([
      { type: "text", text: "先检查。" },
      { type: "tool_use", id: "call-1", name: "read_file", input: "{\"path\":\"package.json\"}" },
      { type: "tool_result", tool_use_id: "call-1", name: "read_file", output: "{\"content\":\"{}\"}" },
      { type: "text", text: "检查完成。" },
    ]);
    expect(state.messages[1].content).toBe("先检查。检查完成。");
    expect(state.messages[1].content).not.toContain("[工具记录]");
  });

  it("records tool errors and preserves tool call order in structured tool calls", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-session-structured-tools-order-"));
    const session = new ChatSession(
      { apiKey: "sk-test" },
      { persist: true, contextDir: dir, sessionId: "structured-tools-order" },
    );

    // AI SDK 流中工具调用先全部到达（tool-call），结果后到达（tool-result/tool-error）
    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(
        { type: "tool-call", toolCallId: "c1", toolName: "run_command", input: { command: "npm test" } },
        { type: "tool-call", toolCallId: "c2", toolName: "read_file", input: { path: "a.ts" } },
        { type: "tool-result", toolCallId: "c1", toolName: "run_command", output: { exitCode: 0 } },
        { type: "tool-error", toolCallId: "c2", toolName: "read_file", error: new Error("boom") },
        { type: "text-delta", text: "failed" },
      ),
    });

    await collect(session.chat("run tests"));

    const raw = await readFile(join(dir, "structured-tools-order", "context.json"), "utf8");
    const state = JSON.parse(raw) as { messages: Array<{ toolCalls?: unknown[] }> };
    expect(state.messages[1].toolCalls).toEqual([
      { id: "c1", name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
      { id: "c2", name: "read_file", input: "{\"path\":\"a.ts\"}", output: "boom", is_error: true },
    ]);
  });

  it("writes raw DeepCCC fullStream parts when raw stream logs are enabled", async () => {
    const { ChatSession } = await import("../index.js");
    config.rawStreamLogs = {
      enabled: true,
      maxBytesPerTurn: 4096,
      retentionDays: 3,
      keepCompleted: true,
    };
    createRawStreamLogMock.mockResolvedValueOnce({
      filePath: "raw.jsonl.gz",
      writeLine: rawLogWriteLineMock,
      close: rawLogCloseMock,
    });
    const session = new ChatSession(
      { apiKey: "sk-test" },
      {
        sessionId: "raw-log-session",
      },
    );
    const textPart = { type: "text-delta", text: "hello" };
    const toolPart = {
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "read_file",
      input: { path: "package.json" },
    };

    streamTextMock.mockReturnValueOnce({
      fullStream: fullStream(textPart, toolPart),
    });

    await collect(session.chat("hi"));

    expect(createRawStreamLogMock).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      tool: "deepccc",
      sessionId: "raw-log-session",
      label: "prompt",
      maxBytesPerTurn: 4096,
      retentionDays: 3,
    }));
    expect(rawLogWriteLineMock).toHaveBeenNthCalledWith(1, JSON.stringify(textPart));
    expect(rawLogWriteLineMock).toHaveBeenNthCalledWith(2, JSON.stringify(toolPart));
    expect(rawLogCloseMock).toHaveBeenCalledWith({ keep: true });
  });

  it("omits OpenAI and Anthropic image encodings from the actual raw logger",async()=>{
    const {ChatSession}=await import("../index.js");
    config.rawStreamLogs={enabled:true,maxBytesPerTurn:4096,retentionDays:1,keepCompleted:true};
    createRawStreamLogMock.mockResolvedValueOnce({filePath:"raw.gz",writeLine:rawLogWriteLineMock,close:rawLogCloseMock});
    const request={type:"start-step",request:{body:JSON.stringify({messages:[{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,AAAAFFFF"}},{type:"image",source:{type:"base64",media_type:"image/png",data:"BBBBGGGG"}}]}]})}};
    streamTextMock.mockReturnValueOnce({fullStream:fullStream(request,{type:"text-delta",text:"ok"})});
    await collect(new ChatSession({apiKey:"test"},{persist:false}).chat("hi"));
    const logs=rawLogWriteLineMock.mock.calls.map(c=>c[0]).join("\n");expect(logs).not.toContain("AAAAFFFF");expect(logs).not.toContain("BBBBGGGG");expect(logs).toContain("image data redacted");
  });
});

describe("platform-specific system prompt injection", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  const setPlatform = (value: string) => {
    Object.defineProperty(process, "platform", { value, configurable: true });
  };

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it("injects Windows command-line guidance only on win32", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-win32-prompt-"));
    setPlatform("win32");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      { cwd: dir, sessionId: "win32-prompt" },
    );
    await collect(session.chat("hi"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).toContain("## Windows 命令行提示");
    expect(system).toContain("cmd.exe");
    expect(system).toMatch(/双引号/);
    expect(system).toMatch(/单引号/);
    expect(system).toContain("run_process");
    expect(system).toContain("run_script");
    expect(system).toMatch(/cwd 参数/);
    expect(system).not.toContain("双引号不会被剥离");
    expect(system).not.toContain("预期引号会原样到达程序");
    // 平台指引属于固定规则区，位于 runtime workspace 上下文之前
    expect(system.indexOf("## Windows 命令行提示")).toBeGreaterThan(
      system.indexOf("## 固定规则"),
    );
    expect(system.indexOf("## Windows 命令行提示")).toBeLessThan(
      system.indexOf("当前工作目录"),
    );
  });

  it("omits Windows guidance on non-Windows platforms", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-posix-prompt-"));
    setPlatform("linux");
    streamTextMock.mockReturnValueOnce({ textStream: textStream("ok") });

    const session = new ChatSession(
      { apiKey: "sk-test" },
      { cwd: dir, sessionId: "posix-prompt" },
    );
    await collect(session.chat("hi"));

    const system = streamTextMock.mock.calls.at(-1)?.[0].system as string;
    expect(system).not.toContain("## Windows 命令行提示");
  });
});

describe("estimateBuiltinContextTokens", () => {
  it("weights CJK characters closer to one token per character", () => {
    const messages = [{ role: "user" as const, content: "你好".repeat(100) }];
    const estimate = estimateBuiltinContextTokens("", messages);
    // 200 个汉字 ≈ 200 tokens（旧算法 chars/3 只估到 ~70，明显低估）
    expect(estimate).toBeGreaterThanOrEqual(180);
  });

  it("keeps latin text near chars/3.5", () => {
    const messages = [{ role: "user" as const, content: "a".repeat(1000) }];
    const estimate = estimateBuiltinContextTokens("", messages);
    expect(estimate).toBeGreaterThan(250);
    expect(estimate).toBeLessThan(340);
  });
});

describe("loadPlatformCommandPrompt", () => {
  // 测试文件在 src/__tests__/，上两级即包根 os-prompts/
  const builtinDir = fileURLToPath(new URL("../../os-prompts/", import.meta.url));

  async function loadPrompt(
    platform: string,
    dirs?: { builtinDir?: string; userDir?: string },
  ): Promise<string> {
    const mod = (await import("../index.js")) as {
      loadPlatformCommandPrompt: (
        platform: string,
        dirs?: { builtinDir?: string; userDir?: string },
      ) => string;
    };
    return mod.loadPlatformCommandPrompt(platform, dirs);
  }

  it("loads builtin guidance from os-prompts/<platform>.md", async () => {
    const text = await loadPrompt("win32", { builtinDir });
    expect(text).toContain("## Windows 命令行提示");
    expect(text).toContain("cmd.exe");
    expect(text).toMatch(/双引号/);
    expect(text).toMatch(/单引号/);
    expect(text).toContain("run_process");
    expect(text).toContain("run_script");
    expect(text).toMatch(/`cwd` 参数/);
    expect(text).not.toContain("双引号不会被剥离");
    expect(text).not.toContain("预期引号会原样到达程序");
  });

  it("prefers the user override at ~/.deepccc/prompts/<platform>.md", async () => {
    const userDir = await mkdtemp(join(tmpdir(), "deepccc-os-prompt-override-"));
    await writeFile(join(userDir, "win32.md"), "CUSTOM OVERRIDE GUIDANCE", "utf-8");
    const text = await loadPrompt("win32", { builtinDir, userDir });
    expect(text).toBe("CUSTOM OVERRIDE GUIDANCE");
  });

  it("returns empty string for unknown platforms or missing files", async () => {
    expect(await loadPrompt("freebsd", { builtinDir })).toBe("");
    expect(await loadPrompt("linux", { builtinDir: join(builtinDir, "missing") })).toBe("");
  });
});

describe("compaction timeout defaults", () => {
  it("defaults to 5 minutes so slow summarization does not kill the whole turn", async () => {
    const mod = (await import("../index.js")) as {
      DEFAULT_COMPACTION_TIMEOUT_MS: number;
    };
    expect(mod.DEFAULT_COMPACTION_TIMEOUT_MS).toBe(5 * 60 * 1000);
  });
});

describe("ChatSession manual compact", () => {
  type CompactEventLike = {
    type: string;
    phase?: string;
    text?: string;
    compactedMessages?: number;
    trigger?: string;
    preTokens?: number;
    postTokens?: number;
  };

  it("reports empty history without contacting the model", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-manual-compact-empty-"));
    const session = new ChatSession({ apiKey: "sk-test" }, {
      persist: true,
      contextDir: dir,
      sessionId: "empty-compact",
      compactAtTokens: 1_000_000,
    });

    const events = (await collect(session.compact())) as CompactEventLike[];
    expect(generateTextMock).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "compact")).toBe(false);
    expect(events.some((event) => event.type === "text" && event.text?.includes("暂无可压缩"))).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("compacts persisted history on demand with focus instructions and reports token counts", async () => {
    const { ChatSession } = await import("../index.js");
    const dir = await mkdtemp(join(tmpdir(), "deepccc-manual-compact-run-"));
    const session = new ChatSession({ apiKey: "sk-test" }, {
      persist: true,
      contextDir: dir,
      sessionId: "manual-compact",
      compactAtTokens: 1_000_000,
    });

    streamTextMock.mockReturnValueOnce({ textStream: textStream("已确认问题在 OAuth 刷新。") });
    await collect(session.chat("帮我查 OAuth 刷新失败原因"));

    const canonicalSummary = [
      "## 当前事实与状态",
      "- OAuth 刷新失败原因已确认。",
      "",
      "## 仍待处理",
      "- 补充单元测试。",
      "",
      "## 已取代的历史",
      "无",
      "",
      "## 已核实的项目事实",
      "- auth/refresh.ts 负责令牌刷新。",
      "",
      "## 证据、推断与局限",
      "- 直接观察。",
      "",
      "## 重要操作记录",
      "- 无",
    ].join("\n");
    generateTextMock.mockResolvedValueOnce({ text: canonicalSummary });

    const events = (await collect(session.compact("重点保留 OAuth 刷新细节"))) as CompactEventLike[];
    expect(generateTextMock).toHaveBeenCalledTimes(1);
    const summaryPrompt = generateTextMock.mock.calls[0]?.[0].messages?.[0]?.content as string;
    expect(summaryPrompt).toContain("重点保留 OAuth 刷新细节");
    expect(events[0]).toEqual({ type: "status", phase: "compacting" });
    const compactEvent = events.find((event) => event.type === "compact");
    expect(compactEvent).toEqual(expect.objectContaining({
      type: "compact",
      compactedMessages: 2,
      trigger: "manual",
    }));
    expect(compactEvent?.preTokens).toBeGreaterThan(0);
    expect(compactEvent?.postTokens).toBeGreaterThan(0);
    expect(events.at(-1)?.type).toBe("done");

    const reloaded = new ChatSession({ apiKey: "sk-test" }, {
      persist: true,
      contextDir: dir,
      sessionId: "manual-compact",
    });
    expect(reloaded.history.some((entry) => entry.role === "system" && entry.content.includes("OAuth 刷新失败原因已确认"))).toBe(true);
    expect(reloaded.history.filter((entry) => entry.role !== "system")).toHaveLength(0);
  });
});
