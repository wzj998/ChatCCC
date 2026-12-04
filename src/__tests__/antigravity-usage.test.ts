import { describe, expect, it, vi } from "vitest";
import { getAntigravityUsageSummary, parseAntigravityUsage, formatAntigravityUsage, antigravityAvatarMeters, createAntigravityUsageCache } from "../antigravity-usage.ts";

const payload = {
  status: "SUCCESS", num_turns: 0,
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [{ name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.98, reset_time: "2026-12-07T17:14:49Z" }] },
    { name: "Claude and GPT models", buckets: [{ name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
  ] } },
};
describe("Antigravity native quota", () => {
  it("runs the native usage command without asking a model", async () => {
    const run = vi.fn(async () => JSON.stringify(payload));
    const value = await getAntigravityUsageSummary("agy-test", run);
    expect(run).toHaveBeenCalledWith("agy-test", ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"]);
    expect(formatAntigravityUsage(value)).toContain("98%");
    expect(formatAntigravityUsage(value)).toContain("5小时");
    expect(formatAntigravityUsage(value)).not.toContain("1970");
  });
  it("rejects model-generated output, failures and invalid fractions", () => {
    for (const data of [
      { ...payload, num_turns: 1 }, { ...payload, status: "ERROR" },
      { ...payload, command: { name: "other" } },
      { ...payload, command: { name: "usage", data: { groups: [{ name: "x", buckets: [{ remaining_fraction: 2 }] }] } } },
    ]) expect(() => parseAntigravityUsage(JSON.stringify(data))).toThrow();
    expect(() => parseAntigravityUsage("not json")).toThrow();
  });
  it("does not turn unavailable quotas into a zero balance", () => {
    const v = parseAntigravityUsage(JSON.stringify({ ...payload, command: { name: "usage", data: { groups: [] } } }));
    expect(formatAntigravityUsage(v)).toContain("未返回");
    expect(formatAntigravityUsage(v)).not.toContain("0%");
  });
  it("does not leak CLI stderr or credentials on query failure", async () => {
    await expect(getAntigravityUsageSummary("agy-test", async () => { throw new Error("secret-token-account"); }))
      .rejects.toThrow("Antigravity 用量查询失败");
    await expect(getAntigravityUsageSummary("agy-test", async () => { throw new Error("secret-token-account"); }))
      .rejects.not.toThrow("secret-token-account");
  });
});

describe("Antigravity avatar quota windows", () => {
  const quota = { queriedAt: 1, groups: [
    { name: "Gemini Models", buckets: [
      { name: "weekly", window: "weekly", remainingFraction: 0.88 },
      { name: "five", window: "5h", remainingFraction: 0.63 },
    ] },
    { name: "Claude and GPT models", buckets: [
      { name: "weekly", window: "weekly", remainingFraction: 0.41 },
      { name: "five", window: "5h", remainingFraction: 0.12 },
    ] },
  ] };
  it("maps Gemini weekly to battery and five hours to ring regardless of bucket order", () => {
    expect(antigravityAvatarMeters(quota, "gemini-4-neon-high")).toEqual({ battery: 88, ring: 63 });
    expect(antigravityAvatarMeters({ ...quota, groups: quota.groups.map(g => ({...g, buckets: [...g.buckets].reverse()})) }, "gemini-4-neon")).toEqual({ battery: 88, ring: 63 });
  });
  it.each(["claude-opus-5-5", "gpt-oss-120b"])("uses the Claude/GPT quota for %s", model => {
    expect(antigravityAvatarMeters(quota, model)).toEqual({ battery: 41, ring: 12 });
  });
  it("keeps missing windows unknown and valid zero visible", () => {
    expect(antigravityAvatarMeters({ queriedAt: 1, groups: [{name: "Gemini Models", buckets: [{ name: "five", window: "5h", remainingFraction: 0 }]}] }, "gemini-4-neon")).toEqual({ battery: null, ring: 0 });
    expect(antigravityAvatarMeters({ queriedAt: 1, groups: [] }, "gemini-4-neon")).toEqual({ battery: null, ring: null });
    expect(antigravityAvatarMeters(quota, "unknown-model")).toEqual({ battery: null, ring: null });
  });
  it("does not guess ambiguous groups or invalid fractions", () => {
    expect(antigravityAvatarMeters({ ...quota, groups: [...quota.groups, quota.groups[0]] }, "gemini-4-neon")).toEqual({ battery: null, ring: null });
    expect(antigravityAvatarMeters({ queriedAt: 1, groups: [{name: "Gemini Models", buckets: [{name:"x",window:"weekly",remainingFraction:NaN}]}] }, "gemini-4-neon").battery).toBeNull();
  });
  it("coalesces in-flight queries, caches for one minute and retries after failure", async () => {
    let now = 1000;
    const load = vi.fn(async (_path: string) => quota);
    const get = createAntigravityUsageCache(load, () => now);
    await Promise.all([get("agy-a"),get("agy-a")]);
    expect(load).toHaveBeenCalledTimes(1);
    await get("agy-a"); expect(load).toHaveBeenCalledTimes(1);
    now += 60_001; await get("agy-a"); expect(load).toHaveBeenCalledTimes(2);
    await get("agy-b"); expect(load).toHaveBeenCalledTimes(3);
    now += 60_001; load.mockRejectedValueOnce(new Error("unavailable"));
    await expect(get("agy-a")).rejects.toThrow("unavailable");
    await get("agy-a"); expect(load).toHaveBeenCalledTimes(5);
  });
});
