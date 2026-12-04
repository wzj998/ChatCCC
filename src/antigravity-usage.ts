import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export interface AntigravityUsageSummary {
  queriedAt: number;
  groups: Array<{ name: string; buckets: Array<{
    name: string; window?: string; remainingFraction: number; resetAt?: string;
  }> }>;
}
type Runner = (path: string, args: string[]) => Promise<string>;
const runCli: Runner = async (path, args) => {
  const result = await promisify(execFile)(path, args, {
    cwd: tmpdir(), windowsHide: true, timeout: 20_000, maxBuffer: 1_048_576, encoding: "utf8",
  });
  return result.stdout;
};

/** Only accept CLI command data, never a model's prose or token estimate. */
export function parseAntigravityUsage(stdout: string): AntigravityUsageSummary {
  let data: any;
  try { data = JSON.parse(stdout.trim()); } catch { throw new Error("Antigravity 未返回有效用量数据"); }
  if (data?.status !== "SUCCESS" || data.num_turns !== 0 || data.command?.name !== "usage"
      || !Array.isArray(data.command?.data?.groups)) throw new Error("Antigravity 未返回原生 usage 命令结果");
  const label = (value: unknown): string => typeof value === "string"
    ? value.replace(/[\x00-\x1f<>\[\]]/g, " ").slice(0, 120) : "未命名";
  const groups = data.command.data.groups.map((group: any) => {
    if (!Array.isArray(group?.buckets)) throw new Error("Antigravity 额度分组格式错误");
    return { name: label(group.name), buckets: group.buckets.map((bucket: any) => {
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        throw new Error("Antigravity 剩余额度格式错误");
      }
      const time = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      return { name: label(bucket.name), window: typeof bucket.window === "string" ? label(bucket.window) : undefined,
        remainingFraction: fraction, resetAt: Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : undefined };
    }) };
  });
  return { groups, queriedAt: Date.now() };
}

export async function getAntigravityUsageSummary(path = "agy", run: Runner = runCli): Promise<AntigravityUsageSummary> {
  const installed = process.platform === "win32" && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : undefined;
  const executable = run === runCli && path === "agy" && installed && existsSync(installed) ? installed : path;
  let stdout: string;
  try { stdout = await run(executable, ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"]); }
  catch { throw new Error("Antigravity 用量查询失败：请确认 CLI 已安装且已登录（agy acp --login），然后重试；旧版 CLI 可能不支持原生 JSON usage。"); }
  return parseAntigravityUsage(stdout);
}

export function formatAntigravityUsage(summary: AntigravityUsageSummary): string {
  const lines = ["**Antigravity 订阅额度（CLI 原生查询）**"];
  let count = 0;
  for (const group of summary.groups) {
    lines.push(`\n**${group.name}**`);
    for (const bucket of group.buckets) {
      count++;
      const window = bucket.window === "weekly" ? "每周" : bucket.window === "5h" ? "5小时" : bucket.name;
      const percent = Math.round(bucket.remainingFraction * 1000) / 10;
      lines.push(`- ${window}：剩余 ${percent}%${bucket.resetAt ? `；重置：${new Date(bucket.resetAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}（北京时间）` : "；重置时间未提供"}`);
    }
  }
  if (!count) lines.push("CLI 未返回可查询的订阅额度，不代表额度为零；API Key 登录可能不提供此数据。");
  lines.push(`\n查询时间：${new Date(summary.queriedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}（北京时间）`,
    "同组模型共享额度；本项不是当前会话 token 消耗。不会发起模型生成。");
  return lines.join("\n");
}

/** Only use explicitly identified provider groups/windows; missing is not zero. */
export function antigravityAvatarMeters(summary: AntigravityUsageSummary, model: string): { battery: number | null; ring: number | null } {
  const unknown = { battery: null, ring: null };
  const family = /^gemini-/i.test(model) ? "gemini" : /^(claude|gpt)-/i.test(model) ? "partner" : null;
  if (!family) return unknown;
  const groups = summary.groups.filter(group => family === "gemini"
    ? /\bgemini\b/i.test(group.name) && !/\bclaude\b|\bgpt\b/i.test(group.name)
    : /\bclaude\b|\bgpt\b/i.test(group.name) && !/\bgemini\b/i.test(group.name));
  if (groups.length !== 1) return unknown;
  const percent = (window: string) => {
    const buckets = groups[0].buckets.filter(bucket => bucket.window === window);
    const value = buckets[0]?.remainingFraction;
    return buckets.length === 1 && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
      ? Math.round(value * 100) : null;
  };
  return { battery: percent("weekly"), ring: percent("5h") };
}

/** Avatar refreshes share a short-lived native quota query, never a model turn. */
export function createAntigravityUsageCache(
  load: (path: string) => Promise<AntigravityUsageSummary> = getAntigravityUsageSummary,
  now: () => number = Date.now,
): (path: string) => Promise<AntigravityUsageSummary> {
  const cache = new Map<string, { expires: number; data: AntigravityUsageSummary }>();
  const pending = new Map<string, Promise<AntigravityUsageSummary>>();
  return async path => {
    const cached = cache.get(path);
    if (cached && now() < cached.expires) return cached.data;
    const running = pending.get(path);
    if (running) return running;
    const request = Promise.resolve().then(() => load(path)).then(data => {
      cache.set(path, { data, expires: now() + 60_000 });
      return data;
    }).finally(() => pending.delete(path));
    pending.set(path, request);
    return request;
  };
}
export const getCachedAntigravityUsageSummary = createAntigravityUsageCache();
