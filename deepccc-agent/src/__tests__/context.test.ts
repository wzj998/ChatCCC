import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildPersistedAssistantMessage,
  buildSummaryPrompt,
  BuiltinContextManager,
  estimateBuiltinContextTokens,
  listBuiltinContextSessions,
  newBuiltinSessionId,
  serializeMessagesForSummary,
} from "../context.js";
import {
  hasImitatedToolTranscriptText,
  hasMalformedToolProtocolText,
} from "../tool-protocol.js";

describe("BuiltinContextManager", () => {
  it("prunes old bulky tool results before measuring without altering stored evidence", () => {
    const context = new BuiltinContextManager({ compactAtTokens: 4000, maxToolContextTokens: 3500, persist: false });
    const longOutput = "unique-evidence".repeat(1800);
    context.appendMessage({ role: "user", content: "Keep this constraint." });
    context.appendMessage({ role: "assistant", content: "Read the old file.", toolCalls: [
      { id: "old-call", name: "read_file", input: '{"path":"example.txt"}', output: longOutput },
    ] });
    context.appendMessage({ role: "assistant", content: "Read latest.", toolCalls: [
      { id: "recent-call", name: "read_file", input: '{"path":"latest.txt"}', output: "retain this" },
    ] });
    context.appendMessage({ role: "user", content: "Continue." });

    expect(context.planCompaction()).toBeNull();
    const replay = JSON.stringify(context.buildModelMessages());
    expect(replay).toContain("old-call");
    expect(replay).toContain("recent-call");
    expect(replay).toContain("retain this");
    expect(replay).toContain("Keep this constraint.");
    expect(replay).not.toContain(longOutput);
    expect(context.messages[1].toolCalls?.[0].output).toBe(longOutput);
  });

  it("keeps sourced project facts separate from progress and assumptions in compaction instructions", () => {
    const prompt = buildSummaryPrompt({previousSummary:"",oldMessages:[],recentMessages:[]});
    expect(prompt).toContain("项目事实保留能力、实现入口、证据路径/符号");
    expect(prompt).toContain("后来的纠正覆盖此前错误判断");
    expect(prompt).toContain("不保留密钥");
    expect(prompt).toContain("## 当前事实与状态");
    expect(prompt).toContain("## 已取代的历史");
    expect(prompt).toContain("重写整份摘要");
    expect(prompt).toContain("观察结果");
    expect(prompt).toContain("推断");
    expect(prompt).toContain("局限");
  });

  it("requires the compaction summary to keep source attribution per setting", () => {
    const prompt = buildSummaryPrompt({previousSummary:"",oldMessages:[],recentMessages:[]});
    expect(prompt).toContain("关键设定要标明来源");
    expect(prompt).toContain("用户原话/确认");
    expect(prompt).toContain("助手写入文档");
    expect(prompt).toContain("不把助手写入或推断的内容记成“用户已确认”");
  });

  it("does not rewrite a legacy summary until measured pressure requires it", () => {
    const context = new BuiltinContextManager({ compactAtTokens: 100_000, persist: false });
    context.setSummary("## 用户目标\n- 旧格式摘要中的历史建议");
    context.appendMessage({ role: "user", content: "recent question" });
    expect(context.planCompaction()).toBeNull();
  });
  it("does not mistake ordinary DSML discussion for a malformed tool call", () => {
    expect(hasMalformedToolProtocolText("DSML is an internal protocol.")).toBe(false);
    expect(hasMalformedToolProtocolText("quoted </｜｜DSML｜｜parameter> elsewhere\nmore text")).toBe(false);
    expect(hasMalformedToolProtocolText("[调用 create_file]\n</｜｜DSML｜｜parameter>")).toBe(true);
  });

  it("detects copied tool transcript blocks without flagging ordinary discussion", () => {
    expect(hasImitatedToolTranscriptText("工具记录应该在界面里折叠展示。")).toBe(false);
    expect(hasImitatedToolTranscriptText("示例：`tool_call run_command` 是内部格式。")).toBe(false);
    expect(hasImitatedToolTranscriptText([
      "[工具调用]",
      "[工具记录]",
      "tool_call run_command: {\"command\":\"git status\"}",
      "tool_result run_command: {\"exitCode\":0}",
    ].join("\n"))).toBe(true);
    expect(hasMalformedToolProtocolText([
      "[工具调用]",
      "[工具记录]",
      "tool_call run_command: {\"command\":\"git status\"}",
    ].join("\n"))).toBe(true);
  });

  it("quarantines previously persisted malformed DSML assistant replies from model context", () => {
    const context = new BuiltinContextManager({ compactAtTokens: 1, keepRecentMessages: 1 });
    context.appendMessage({ role: "user", content: "创建文件" });
    context.appendMessage({
      role: "assistant",
      content: "[调用 create_file]\n</｜｜DSML｜｜parameter>",
    });
    context.appendMessage({ role: "user", content: "继续" });

    expect(context.buildModelMessages()).toEqual([
      { role: "user", content: "创建文件" },
      { role: "assistant", content: expect.stringContaining("工具协议异常") },
      { role: "user", content: "继续" },
    ]);
    expect(context.planCompaction()?.oldMessages).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining("DSML") }),
    ]));
  });

  it("quarantines copied tool transcript text while preserving message alignment", () => {
    const context = new BuiltinContextManager({ compactAtTokens: 1, keepRecentMessages: 1 });
    context.appendMessage({ role: "user", content: "检查仓库" });
    context.appendMessage({
      role: "assistant",
      content: "[工具调用]\n[工具记录]\ntool_call run_command: {\"command\":\"git status\"}",
    });
    context.appendMessage({ role: "user", content: "继续" });

    const modelMessages = context.buildModelMessages();
    expect(JSON.stringify(modelMessages)).not.toContain("tool_call run_command");
    expect(modelMessages).toEqual([
      { role: "user", content: "检查仓库" },
      { role: "assistant", content: expect.stringContaining("不能视为已执行") },
      { role: "user", content: "继续" },
    ]);
    expect(context.planCompaction()?.oldMessages).toHaveLength(2);
  });

  it("defaults the compaction threshold to 1M x 80% (838,860 tokens) for the default 1M model window", () => {
    const context = new BuiltinContextManager();

    expect(context.compactAtTokens).toBe(838_860);
  });

  it("derives the compaction threshold from the configured context window at 80%", () => {
    const context = new BuiltinContextManager({ contextWindow: 100_000 });
    const explicit = new BuiltinContextManager({ contextWindow: 100_000, compactAtTokens: 42_000 });

    expect(context.compactAtTokens).toBe(80_000);
    // 显式 compactAtTokens 优先于 contextWindow × 0.8 派生值。
    expect(explicit.compactAtTokens).toBe(42_000);
  });

  it("caps existing summaries at 8K chars when rebuilding the compaction prompt", () => {
    const context = new BuiltinContextManager({
      compactAtTokens: 100,
      keepRecentMessages: 1,
      persist: false,
    });
    context.setSummary("previous ".repeat(30_000));
    context.appendMessage({ role: "user", content: "earlier request" });
    context.appendMessage({ role: "user", content: "latest request" });

    const prompt = buildSummaryPrompt(context.planCompaction()!);

    expect(prompt).toContain("已有摘要为压缩而截断");
    expect(prompt.length).toBeLessThan(40_000);
  });

  it("keeps recent messages within the token budget instead of a fixed count", () => {
    const context = new BuiltinContextManager({
      compactAtTokens: 300,
      keepRecentMessages: 16,
      persist: false,
    });
    for (let index = 0; index < 8; index += 1) {
      context.appendMessage({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `${index}:` + "x".repeat(400),
      });
    }

    const plan = context.planCompaction();

    expect(plan).not.toBeNull();
    expect(plan!.recentMessages.length).toBeLessThan(8);
    expect(plan!.recentMessages.at(-1)?.content).toContain("7:");
    expect(estimateBuiltinContextTokens("", plan!.recentMessages)).toBeLessThanOrEqual(300);
  });

  it("bounds oversized source material sent to the compaction model", () => {
    const context = new BuiltinContextManager({
      compactAtTokens: 100,
      keepRecentMessages: 1,
      persist: false,
    });
    context.setSummary("previous ".repeat(30_000));
    context.appendMessage({ role: "assistant", content: "a".repeat(200_000) });
    context.appendMessage({ role: "user", content: "latest request" });

    const prompt = buildSummaryPrompt(context.planCompaction()!);

    expect(prompt.length).toBeLessThan(90_000);
    expect(prompt).toContain("为压缩而截断");
  });

  it("persists and restores summary, messages, and total message count", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chatccc-builtin-context-"));

    const first = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "persisted",
    });
    first.setSummary("## 用户目标\n- 保留这个摘要");
    first.appendMessage({ role: "user", content: "第一轮" });
    first.appendMessage({ role: "assistant", content: "第一轮回复" });
    first.save();

    const restored = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "persisted",
    });

    expect(restored.summary).toContain("保留这个摘要");
    expect(restored.messages).toEqual([
      { role: "user", content: "第一轮" },
      { role: "assistant", content: "第一轮回复" },
    ]);
    expect(restored.totalMessages).toBe(2);
  });

  it("selects only older messages for compaction and keeps recent messages raw", () => {
    const context = new BuiltinContextManager({
      compactAtTokens: 100,
      keepRecentMessages: 2,
      persist: false,
    });
    context.setSummary([
      "## 当前事实与状态", `- ${"x".repeat(500)}`,
      "## 仍待处理", "无",
      "## 已取代的历史", "无",
      "## 已核实的项目事实", "无",
      "## 证据、推断与局限", "无",
      "## 重要操作记录", "无",
    ].join("\n"));
    context.appendMessage({ role: "user", content: "旧用户消息" });
    context.appendMessage({ role: "assistant", content: "旧助手回复" });
    context.appendMessage({ role: "user", content: "近期用户消息" });
    context.appendMessage({ role: "assistant", content: "近期助手回复" });

    const plan = context.planCompaction();

    expect(plan).not.toBeNull();
    expect(plan?.oldMessages).toEqual([
      { role: "user", content: "旧用户消息" },
      { role: "assistant", content: "旧助手回复" },
    ]);
    expect(plan?.recentMessages).toEqual([
      { role: "user", content: "近期用户消息" },
      { role: "assistant", content: "近期助手回复" },
    ]);
  });

  it("applies a compacted summary and builds model messages with summary plus recent raw turns", () => {
    const context = new BuiltinContextManager({
      compactAtTokens: 1,
      keepRecentMessages: 1,
      persist: false,
    });
    context.appendMessage({ role: "user", content: "old" });
    context.appendMessage({ role: "assistant", content: "recent" });

    const plan = context.planCompaction();
    expect(plan).not.toBeNull();
    context.applyCompaction("## 当前任务状态\n- 已压缩旧上下文", plan!);

    expect(context.summary).toContain("已压缩旧上下文");
    expect(context.messages).toEqual([{ role: "assistant", content: "recent" }]);
    expect(context.buildModelMessages()).toEqual([
      {
        role: "user",
        content: expect.stringContaining("以下是更早对话的历史摘要"),
      },
      { role: "assistant", content: "recent" },
    ]);
  });

  it("persists structured tool calls and restores them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chatccc-builtin-context-tools-"));

    const first = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "tool-persisted",
    });
    first.appendMessage({
      role: "assistant",
      content: "回复\n\n[工具记录]\ntool_call run_command: {}\ntool_result run_command: {}",
      toolCalls: [
        { name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
        { name: "read_file", input: "{\"path\":\"a.ts\"}", output: "...", is_error: true },
      ],
    });
    first.save();

    const restored = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "tool-persisted",
    });

    expect(restored.messages[0].toolCalls).toEqual([
      { name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
      { name: "read_file", input: "{\"path\":\"a.ts\"}", output: "...", is_error: true },
    ]);
  });

  it("loads legacy context files without toolCalls and filters malformed entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chatccc-builtin-context-legacy-"));
    const state = {
      version: 1,
      createdAt: 1,
      updatedAt: 2,
      sessionId: "legacy",
      summary: "",
      totalMessages: 2,
      compactedMessages: 0,
      messages: [
        { role: "assistant", content: "老消息" },
        {
          role: "assistant",
          content: "带 toolCalls",
          toolCalls: [
            { name: "ok", input: "{\"a\":1}" },
            { name: "" }, // 非法：空 name 应被过滤
            { input: "no-name" }, // 非法：缺 name 应被过滤
            { name: "bad-type", input: 42 }, // 非法：input 非 string 应被忽略字段
          ],
        },
      ],
    };
    await mkdir(join(dir, "legacy"));
    await writeFile(join(dir, "legacy", "context.json"), JSON.stringify(state), "utf8");

    const restored = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "legacy",
    });

    expect(restored.messages[0].toolCalls).toBeUndefined();
    expect(restored.messages[1].toolCalls).toEqual([
      { name: "ok", input: "{\"a\":1}" },
      { name: "bad-type" },
    ]);
    expect(restored.totalMessages).toBe(2);
  });

  it("persists tool calls structurally without duplicating their transcript into assistant text", () => {
    const message = buildPersistedAssistantMessage({
      fullText: "回复正文",
      transcriptLines: [
        "tool_call run_command: {\"command\":\"npm test\"}",
        "tool_result run_command: {\"exitCode\":0}",
      ],
      toolCalls: [
        { id: "call-1", name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
      ],
      timeline: [
        { type: "text", text: "先检查。" },
        { type: "tool_use", id: "call-1", name: "run_command", input: "{\"command\":\"npm test\"}" },
        { type: "tool_result", tool_use_id: "call-1", name: "run_command", output: "{\"exitCode\":0}" },
        { type: "text", text: "检查完成。" },
      ],
    });

    expect(message.role).toBe("assistant");
    expect(message.content).toBe("回复正文");
    expect(message.content).not.toContain("[工具记录]");
    expect(message.content).not.toContain("tool_call run_command");
    expect(message.toolCalls).toEqual([
      { id: "call-1", name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
    ]);
    expect(message.timeline).toEqual([
      { type: "text", text: "先检查。" },
      { type: "tool_use", id: "call-1", name: "run_command", input: "{\"command\":\"npm test\"}" },
      { type: "tool_result", tool_use_id: "call-1", name: "run_command", output: "{\"exitCode\":0}" },
      { type: "text", text: "检查完成。" },
    ]);
  });

  it("replays legacy tool transcripts as structured model messages", () => {
    const context = new BuiltinContextManager();
    context.appendMessage({ role: "user", content: "检查项目" });
    context.appendMessage({
      role: "assistant",
      content: "先检查。\n\n[工具记录]\ntool_call run_command: {\"command\":\"npm test\"}\ntool_result run_command: {\"exitCode\":0}",
      toolCalls: [
        { id: "call-1", name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
      ],
      timeline: [
        { type: "text", text: "先检查。" },
        { type: "tool_use", id: "call-1", name: "run_command", input: "{\"command\":\"npm test\"}" },
        { type: "tool_result", tool_use_id: "call-1", name: "run_command", output: "{\"exitCode\":0}" },
        { type: "text", text: "测试通过。" },
      ],
    });

    const messages = context.buildModelMessages();
    expect(JSON.stringify(messages)).not.toContain("[工具记录]");
    expect(messages).toEqual([
      { role: "user", content: "检查项目" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "先检查。" },
          { type: "tool-call", toolCallId: "call-1", toolName: "run_command", input: { command: "npm test" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call-1", toolName: "run_command", output: { type: "json", value: { exitCode: 0 } } },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "测试通过。" }] },
    ]);
  });

  it("groups consecutive legacy tool calls before their matching tool results", () => {
    const context = new BuiltinContextManager();
    context.appendMessage({
      role: "assistant",
      content: "检查完成。",
      toolCalls: [
        { id: "call-1", name: "read_file", input: "{\"path\":\"a.ts\"}", output: "{\"content\":\"a\"}" },
        { id: "call-2", name: "read_file", input: "{\"path\":\"b.ts\"}", output: "{\"content\":\"b\"}" },
        { id: "call-3", name: "run_command", input: "{\"command\":\"npm test\"}", output: "{\"exitCode\":0}" },
      ],
    });

    expect(context.buildModelMessages()).toEqual([
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call-1", toolName: "read_file", input: { path: "a.ts" } },
          { type: "tool-call", toolCallId: "call-2", toolName: "read_file", input: { path: "b.ts" } },
          { type: "tool-call", toolCallId: "call-3", toolName: "run_command", input: { command: "npm test" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call-1", toolName: "read_file", output: { type: "json", value: { content: "a" } } },
          { type: "tool-result", toolCallId: "call-2", toolName: "read_file", output: { type: "json", value: { content: "b" } } },
          { type: "tool-result", toolCallId: "call-3", toolName: "run_command", output: { type: "json", value: { exitCode: 0 } } },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "检查完成。" }] },
    ]);
  });

  it("replays interleaved parallel tool results as one valid assistant/tool batch", () => {
    const context = new BuiltinContextManager();
    context.appendMessage({
      role: "assistant",
      content: "搜索完成。",
      timeline: [
        { type: "text", text: "开始搜索。" },
        { type: "tool_use", id: "call-1", name: "websearch", input: "{\"query\":\"one\"}" },
        { type: "tool_use", id: "call-2", name: "websearch", input: "{\"query\":\"two\"}" },
        { type: "tool_result", tool_use_id: "call-1", name: "websearch", output: "{\"result\":\"one\"}" },
        { type: "tool_use", id: "call-3", name: "websearch", input: "{\"query\":\"three\"}" },
        { type: "tool_result", tool_use_id: "call-3", name: "websearch", output: "{\"result\":\"three\"}" },
        { type: "tool_result", tool_use_id: "call-2", name: "websearch", output: "{\"result\":\"two\"}" },
        { type: "text", text: "搜索完成。" },
      ],
    });

    const messages = context.buildModelMessages();
    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant"]);
    expect((messages[0]!.content as Array<{ type: string; toolCallId?: string }>).filter((part) => part.type === "tool-call").map((part) => part.toolCallId))
      .toEqual(["call-1", "call-2", "call-3"]);
    expect((messages[1]!.content as Array<{ toolCallId?: string }>).map((part) => part.toolCallId))
      .toEqual(["call-1", "call-2", "call-3"]);
  });

  it("drops orphaned historical tool results instead of emitting an invalid tool message", () => {
    const context = new BuiltinContextManager();
    context.appendMessage({
      role: "assistant",
      content: "检查已结束。",
      timeline: [
        { type: "tool_result", tool_use_id: "missing-call", name: "run_command", output: "ok" },
        { type: "text", text: "检查已结束。" },
      ],
    });

    expect(context.buildModelMessages()).toEqual([
      { role: "assistant", content: [{ type: "text", text: "检查已结束。" }] },
    ]);
  });

  it("compacts proactively when retained tool payload exceeds its independent budget", () => {
    const context = new BuiltinContextManager({
      compactAtTokens: 1_000_000,
      maxToolContextTokens: 100,
      keepRecentMessages: 2,
    });
    context.appendMessage({ role: "user", content: "read files" });
    for (let index = 0; index < 4; index += 1) {
      context.appendMessage(buildPersistedAssistantMessage({
        fullText: `result ${index}`,
        transcriptLines: [],
        toolCalls: [{
          id: `call-${index}`,
          name: "read_file",
          input: `{\"path\":\"${index}.txt\"}`,
          output: "x".repeat(250),
        }],
      }));
    }

    const plan = context.planCompaction();
    expect(plan).not.toBeNull();
    expect(plan!.oldMessages.length).toBeGreaterThan(0);
    expect(plan!.recentMessages.length).toBeLessThan(5);
  });

  it("builds a plain assistant message without tool transcript when no tools ran", () => {
    const message = buildPersistedAssistantMessage({
      fullText: "纯文本回复",
      transcriptLines: [],
    });

    expect(message.content).toBe("纯文本回复");
    expect(message.content).not.toContain("[工具记录]");
    expect(message.toolCalls).toBeUndefined();
  });

  it("caps assistant text and structured tool payloads in persisted messages", () => {
    const message = buildPersistedAssistantMessage({
      fullText: "a".repeat(10_000),
      transcriptLines: Array.from({ length: 12 }, () => "x".repeat(8_000)),
      toolCalls: Array.from({ length: 12 }, (_, index) => ({
        id: `call-${index}`,
        name: "read_file",
        input: `{\"path\":\"${index}.txt\"}`,
        output: "x".repeat(8_000),
      })),
      maxAssistantChars: 2_000,
      maxTranscriptChars: 4_000,
    });

    expect(message.content.length).toBeLessThan(3_000);
    expect(message.content).toContain("助手回复已在上下文中截断");
    expect(JSON.stringify(message.toolCalls)).toContain("工具记录已截断");
  });

  it("keeps oversized persisted tool arguments valid JSON without executable excerpts", () => {
    const message = buildPersistedAssistantMessage({
      fullText: "", transcriptLines: [], maxTranscriptChars: 600,
      toolCalls: [{ id: "script", name: "run_script",
        input: JSON.stringify({ language: "python", path: "saved.py", code: "HEAD_CODE\n" + "x".repeat(60_000) + "\nTAIL_CODE" }),
        output: '{"exitCode":0}' }],
    });
    const args = JSON.parse(message.toolCalls![0].input!);
    expect(args.language).toBe("python");
    expect(args.path).toBe("saved.py");
    expect(args.code).not.toContain("HEAD_CODE");
    expect(args.code).not.toContain("TAIL_CODE");
    expect(message.toolCalls![0].input!.length).toBeLessThanOrEqual(600);
  });

  it("preserves structured execution status when a persisted output body is oversized", () => {
    const message = buildPersistedAssistantMessage({
      fullText: "", transcriptLines: [], maxTranscriptChars: 600,
      toolCalls: [{ id: "failed", name: "run_process", input: '{"executable":"validator"}',
        output: JSON.stringify({ stdout: "x".repeat(60_000), exitCode: 7, stderr: "validation failed" }) }],
    });
    const result = JSON.parse(message.toolCalls![0].output!);
    expect(result.exitCode).toBe(7);
    expect(result.stderr).toBe("validation failed");
    expect(result.stdout).not.toContain("x".repeat(500));
  });

  it("never replays a truncated legacy JSON fragment as raw executable tool arguments", () => {
    const context = new BuiltinContextManager({ persist: false });
    context.appendMessage({ role: "assistant", content: "", toolCalls: [{ id: "legacy", name: "run_script",
      input: '{"code":"unfinished...[工具记录已截断]...', output: "interrupted" }] });
    const replay = JSON.stringify(context.buildModelMessages());
    expect(replay).not.toContain('"raw":');
    expect(replay).not.toContain("unfinished");
  });

  it("retains short task handles beside a large persisted tool result", () => {
    const input = JSON.stringify({ taskId: "agent-example", waitMs: 15000 });
    const output = JSON.stringify({ taskId: "agent-example", running: true });
    const message = buildPersistedAssistantMessage({
      fullText: "", transcriptLines: [], maxTranscriptChars: 1200,
      toolCalls: [
        { id: "large", name: "read_file", input: '{"path":"large.txt"}', output: "x".repeat(400_000) },
        { id: "poll", name: "task_output", input, output },
      ],
    });
    expect(message.toolCalls?.[1]?.input).toBe(input);
    expect(message.toolCalls?.[1]?.output).toBe(output);
    const size = message.toolCalls!.reduce((n, c) => n + (c.input?.length ?? 0) + (c.output?.length ?? 0), 0);
    expect(size).toBeLessThanOrEqual(1200);
  });

  it("replays complete short task handles from a timeline containing a large result", () => {
    const input = JSON.stringify({ taskId: "agent-example", waitMs: 15000 });
    const output = JSON.stringify({ taskId: "agent-example", running: true });
    const message = buildPersistedAssistantMessage({
      fullText: "", transcriptLines: [],
      timeline: [
        { type: "tool_use", id: "large", name: "read_file", input: '{"path":"large.txt"}' },
        { type: "tool_result", tool_use_id: "large", name: "read_file", output: "x".repeat(2_000_000) },
        { type: "tool_use", id: "poll", name: "task_output", input },
        { type: "tool_result", tool_use_id: "poll", name: "task_output", output },
      ],
    });
    const context = new BuiltinContextManager({ persist: false });
    context.appendMessage(message);
    const replay = JSON.stringify(context.buildModelMessages());
    expect(replay).toContain('"taskId":"agent-example"');
    expect(replay).not.toContain('"raw":');
    expect(message.timeline?.[2]).toEqual({ type: "tool_use", id: "poll", name: "task_output", input });
    expect(message.timeline?.[3]).toEqual({ type: "tool_result", tool_use_id: "poll", name: "task_output", output });
  });

  it("honors a zero persisted tool payload budget without retaining the original tail", () => {
    const message = buildPersistedAssistantMessage({
      fullText: "", transcriptLines: [], maxTranscriptChars: 0,
      toolCalls: [{ name: "read_file", input: "abc", output: "x".repeat(1000) }],
    });
    expect(message.toolCalls?.[0]?.input).toBe("");
    expect(message.toolCalls?.[0]?.output).toBe("");
  });

  it("reset clears memory and the persisted context file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chatccc-builtin-context-reset-"));
    const context = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "reset",
    });
    context.setSummary("summary");
    context.appendMessage({ role: "user", content: "hello" });
    context.save();

    context.reset();

    expect(context.summary).toBe("");
    expect(context.messages).toEqual([]);
    expect(context.totalMessages).toBe(0);

    const raw = await readFile(join(dir, "reset", "context.json"), "utf8");
    const persisted = JSON.parse(raw) as { summary: string; messages: unknown[]; totalMessages: number };
    expect(persisted.summary).toBe("");
    expect(persisted.messages).toEqual([]);
    expect(persisted.totalMessages).toBe(0);
  });

  it("persists cwd metadata and lists saved sessions newest first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chatccc-builtin-context-list-"));

    const first = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "older",
      cwd: "C:\\repo-a",
    });
    first.appendMessage({ role: "user", content: "old" });

    const second = new BuiltinContextManager({
      persist: true,
      contextDir: dir,
      sessionId: "newer",
      cwd: "C:\\repo-b",
    });
    second.appendMessage({ role: "user", content: "new" });

    const sessions = listBuiltinContextSessions(dir);

    expect(sessions.map((s) => s.sessionId)).toEqual(["newer", "older"]);
    expect(sessions[0]).toEqual(expect.objectContaining({
      cwd: "C:\\repo-b",
      totalMessages: 1,
      hasSummary: false,
    }));
  });
});

describe("builtin context helpers", () => {
  it("creates readable timestamp-based session ids", () => {
    const id = newBuiltinSessionId(new Date(2026, 6, 2, 12, 15, 30), "a1b2c3");

    expect(id).toBe("session-20260702-121530-a1b2c3");
  });

  it("estimates tokens from summary and messages", () => {
    expect(estimateBuiltinContextTokens("abc", [{ role: "user", content: "abcdef" }]))
      .toBeGreaterThanOrEqual(3);
  });

  it("serializes messages for summarization with stable role labels", () => {
    expect(serializeMessagesForSummary([
      { role: "user", content: "你好" },
      { role: "assistant", content: "收到" },
    ])).toContain("user");
  });

  it("plans manual compaction for any existing history even below token threshold", () => {
    const context = new BuiltinContextManager({
      persist: false,
      compactAtTokens: 1_000_000,
    });
    expect(context.planManualCompaction()).toBeNull();

    context.appendMessage({ role: "user", content: "排查登录问题" });
    context.appendMessage({ role: "assistant", content: "已定位到 token 过期逻辑" });

    const plan = context.planManualCompaction();
    expect(plan).not.toBeNull();
    expect(plan?.oldMessages).toHaveLength(2);
    expect(plan?.recentMessages).toEqual([]);
    expect(context.estimateTokens()).toBeGreaterThan(0);

    const promptWithFocus = buildSummaryPrompt(plan!, "保留 OAuth 刷新细节");
    expect(promptWithFocus).toContain("## 用户补充的压缩关注点");
    expect(promptWithFocus).toContain("保留 OAuth 刷新细节");

    const promptWithoutFocus = buildSummaryPrompt(plan!, "   ");
    expect(promptWithoutFocus).not.toContain("## 用户补充的压缩关注点");
  });
});
