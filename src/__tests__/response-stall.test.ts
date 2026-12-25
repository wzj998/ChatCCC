import { describe, expect, it } from "vitest";

import {
  DEFAULT_RESPONSE_STALL_TIMEOUT_MINUTES,
  DEFAULT_RESPONSE_STALL_TIMEOUT_MS,
  formatResponseStallAutoEndedReason,
  formatResponseStallAutoEndedTitle,
  formatResponseStallRecoveryExhaustedNotice,
  getDefaultResponseStallTimeoutMs,
  hasResponseStalled,
  normalizeResponseStallTimeoutMinutes,
  observeResponseProgress,
} from "../response-stall.ts";

describe("response stall detection", () => {
  it("defaults to ten minutes for all agents and honors configured minutes", () => {
    expect(DEFAULT_RESPONSE_STALL_TIMEOUT_MINUTES).toBe(10);
    expect(DEFAULT_RESPONSE_STALL_TIMEOUT_MS).toBe(600_000);
    for (const tool of ["ccc", "claude", "codex", "cursor", "dsh", "antigravity", "unknown"]) {
      expect(getDefaultResponseStallTimeoutMs(tool)).toBe(600_000);
      expect(formatResponseStallRecoveryExhaustedNotice(tool)).toContain("10 分钟");
      expect(getDefaultResponseStallTimeoutMs(tool, 15)).toBe(900_000);
      expect(formatResponseStallRecoveryExhaustedNotice(tool, 15)).toContain("15 分钟");
    }
    expect(normalizeResponseStallTimeoutMinutes(0)).toBe(10);
    expect(normalizeResponseStallTimeoutMinutes(-3)).toBe(10);
    expect(normalizeResponseStallTimeoutMinutes("7")).toBe(7);
    expect(formatResponseStallAutoEndedTitle(600_000)).toBe("已自动结束 · 10分钟无新内容");
    expect(formatResponseStallAutoEndedReason(900_000)).toContain("15 分钟");
  });

  it("starts tracking while responding even when the total character count is zero", () => {
    const observation = observeResponseProgress(undefined, true, 0, 1_000);

    expect(observation).toEqual({
      totalChars: 0,
      unchangedSince: 1_000,
    });
  });

  it("auto-ends only after the same character count has lasted three minutes", () => {
    const first = observeResponseProgress(undefined, true, 12, 1_000);
    const unchanged = observeResponseProgress(first, true, 12, 90_000);

    expect(unchanged).toBe(first);
    expect(hasResponseStalled(unchanged, 180_999, 180_000)).toBe(false);
    expect(hasResponseStalled(unchanged, 181_000, 180_000)).toBe(true);
  });

  it("restarts the timer whenever the total character count changes", () => {
    const first = observeResponseProgress(undefined, true, 12, 1_000);
    const changed = observeResponseProgress(first, true, 13, 150_000);

    expect(changed).toEqual({
      totalChars: 13,
      unchangedSince: 150_000,
    });
    expect(hasResponseStalled(changed, 181_000, 180_000)).toBe(false);
  });

  it("restarts the timer for an invisible reasoning heartbeat without changing visible characters", () => {
    const first = observeResponseProgress(undefined, true, 0, 1_000);
    const heartbeat = observeResponseProgress(first, true, 0, 150_000, true);

    expect(heartbeat).toEqual({
      totalChars: 0,
      unchangedSince: 150_000,
    });
    expect(hasResponseStalled(heartbeat, 181_000, 180_000)).toBe(false);
  });

  it("clears tracking outside responding and starts a fresh window after returning", () => {
    const first = observeResponseProgress(undefined, true, 0, 1_000);
    const cleared = observeResponseProgress(first, false, 0, 100_000);
    const resumed = observeResponseProgress(cleared, true, 0, 200_000);

    expect(cleared).toBeUndefined();
    expect(resumed).toEqual({
      totalChars: 0,
      unchangedSince: 200_000,
    });
  });
});
