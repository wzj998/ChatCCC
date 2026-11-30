import { describe, expect, it, vi } from "vitest";
import { getAntigravityUsageSummary, parseAntigravityUsage, formatAntigravityUsage } from "../antigravity-usage.ts";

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
