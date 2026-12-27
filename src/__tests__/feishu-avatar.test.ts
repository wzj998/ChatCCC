import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const mockConfig = {
  cursor: {
    avatarBatteryMode: "apiPercent",
    onDemandMonthlyBudget: 1000,
  },
};
const getCursorUsageSummaryMock = vi.fn();

async function loadFeishuApiWithHome(homeDir: string, userDataDir: string) {
  vi.resetModules();
  vi.doMock("node:os", () => ({ homedir: () => homeDir }));
  vi.doMock("../config.ts", () => ({
    APP_ID: "app_id",
    APP_SECRET: "app_secret",
    BASE_URL: "https://open.feishu.test",
    CHAT_LOGS_DIR: join(userDataDir, "logs"),
    PROJECT_ROOT: process.cwd(),
    USER_DATA_DIR: userDataDir,
    CLAUDE_SESSION_PREFIX: "Claude Code Session:",
    CURSOR_SESSION_PREFIX: "Cursor Session:",
    CODEX_SESSION_PREFIX: "Codex Session:",
    ts: () => "test-ts",
    resolveDefaultAgentTool: () => "claude",
    toolDisplayName: (tool: string) => tool,
    config: mockConfig,
  }));
  vi.doMock("../cursor-usage.ts", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../cursor-usage.ts")>();
    return {
      ...actual,
      getCursorUsageSummary: getCursorUsageSummaryMock,
    };
  });
  vi.doMock("../antigravity-usage.ts", async (importOriginal) => ({
    ...await importOriginal<typeof import("../antigravity-usage.ts")>(),
    getCachedAntigravityUsageSummary: vi.fn(async () => ({ queriedAt: Date.now(), groups: [] })),
  }));
  return import("../feishu-api.ts");
}

async function writeCodexAuth(homeDir: string): Promise<void> {
  const codexDir = join(homeDir, ".codex");
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    join(codexDir, "auth.json"),
    JSON.stringify({ tokens: { access_token: "codex-access-token", account_id: "codex-account-id" } }),
    "utf-8",
  );
}

function mockAvatarFetch(uploadedNames: string[], usageResponse: Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const urlText = String(url);
    if (urlText === "https://chatgpt.com/backend-api/wham/usage") {
      return usageResponse.clone();
    }
    if (urlText === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits") {
      return new Response(JSON.stringify({ credits: [] }), { status: 200 });
    }
    if (urlText === "https://open.feishu.test/im/v1/images") {
      const form = init?.body as FormData;
      const image = form.get("image") as File;
      uploadedNames.push(image.name);
      return new Response(JSON.stringify({ code: 0, data: { image_key: "img_test" } }), { status: 200 });
    }
    if (urlText === "https://open.feishu.test/im/v1/chats/chat_1") {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${urlText}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function mockAvatarUploadOnlyFetch(
  uploadedNames: string[],
  uploadedImages: Buffer[] = [],
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const urlText = String(url);
    if (urlText === "https://open.feishu.test/im/v1/images") {
      const form = init?.body as FormData;
      const image = form.get("image") as File;
      uploadedNames.push(image.name);
      uploadedImages.push(Buffer.from(await image.arrayBuffer()));
      return new Response(JSON.stringify({ code: 0, data: { image_key: "img_test" } }), { status: 200 });
    }
    if (urlText === "https://open.feishu.test/im/v1/chats/chat_1") {
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${urlText}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Plain avatar fallback", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("node:os");
    vi.doUnmock("../config.ts");
    vi.doUnmock("../cursor-usage.ts");
    vi.doUnmock("../antigravity-usage.ts");
    vi.restoreAllMocks();
    getCursorUsageSummaryMock.mockReset();
    mockConfig.cursor.avatarBatteryMode = "apiPercent";
    mockConfig.cursor.onDemandMonthlyBudget = 1000;
  });

  it("uses a status-only avatar for unknown tools instead of falling back to Claude", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    mockAvatarUploadOnlyFetch(uploadedNames);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "ccc", "new");

      expect(uploadedNames).toEqual(["avatar_plain_new.jpg"]);
      const cacheRaw = await readFile(join(userDataDir, "state", "avatar-image-keys.json"), "utf-8");
      const cache = JSON.parse(cacheRaw) as Record<string, string>;
      expect(cache["plain:new"]).toBe("img_test");
      expect(cache["claude:new"]).toBeUndefined();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it.each(["new", "busy", "idle"])("uses the Gemini badge for Antigravity %s without provider usage calls", async (status) => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const names: string[] = [], images: Buffer[] = [];
    const fetchMock = mockAvatarUploadOnlyFetch(names, images);
    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "antigravity", status);
      expect(names).toEqual([`avatar_antigravity_${status}.jpg`]);
      const expected = await sharp(join(process.cwd(), "images", "avatars", "combinations", `avatar_antigravity_${status}.png`)).flatten({ background: "#ffffff" }).jpeg({ quality: 92 }).toBuffer();
      // Compare decoded badge region, not encoder metadata.
      const crop = (input: Buffer) => sharp(input).extract({ left: 162, top: 162, width: 76, height: 76 }).raw().toBuffer();
      const actualPixels = await crop(images[0]), expectedPixels = await crop(expected);
      const mae = actualPixels.reduce((sum, value, index) => sum + Math.abs(value - expectedPixels[index]), 0) / actualPixels.length;
      expect(mae).toBeLessThan(8);
      const cache = JSON.parse(await readFile(join(userDataDir, "state", "avatar-image-keys.json"), "utf-8"));
      expect(cache[`antigravity:${status}:plain`]).toBe("img_test");
      expect(cache[`plain:${status}`]).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("draws weekly battery and five-hour ring independently and caches each balance", async () => {
    const home = await mkdtemp(join(tmpdir(), "anti-avatar-home-"));
    const data = await mkdtemp(join(tmpdir(), "anti-avatar-data-"));
    const names: string[] = [], images: Buffer[] = [];
    mockAvatarUploadOnlyFetch(names, images);
    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(home, data);
      const hints = (weekly: number, five: number) => ({
        antigravityModel: "gemini-4-neon-high",
        antigravityUsage: { queriedAt: 1, groups: [{ name: "Gemini Models", buckets: [
          { name: "weekly", window: "weekly", remainingFraction: weekly },
          { name: "five", window: "5h", remainingFraction: five },
        ] }] },
      });
      await setChatAvatar("t", "chat_1", "antigravity", "busy", hints(.88, .63));
      await setChatAvatar("t", "chat_1", "antigravity", "busy", hints(.88, .12));
      await setChatAvatar("t", "chat_1", "antigravity", "busy", hints(.41, .12));
      await setChatAvatar("t", "chat_1", "antigravity", "busy", hints(.41, .12));
      expect(names).toEqual(["avatar_antigravity_busy_battery_88_ring_63.jpg", "avatar_antigravity_busy_battery_88_ring_12.jpg", "avatar_antigravity_busy_battery_41_ring_12.jpg"]);
      const region = (image: Buffer, area: sharp.Region) => sharp(image).extract(area).raw().toBuffer();
      const battery = { left: 44, top: 54, width: 76, height: 24 };
      const ring = { left: 118, top: 238, width: 20, height: 12 };
      const a = await region(images[0], battery), b = await region(images[1], battery);
      const meanDifference = a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / a.length;
      expect(meanDifference).toBeLessThan(1);
      expect(await region(images[1], battery)).not.toEqual(await region(images[2], battery));
      expect(await region(images[0], ring)).not.toEqual(await region(images[1], ring));
      const cache = JSON.parse(await readFile(join(data, "state", "avatar-image-keys.json"), "utf-8"));
      expect(cache["antigravity:busy:quota-windows-v1:battery:88:ring:63"]).toBe("img_test");
      const { getCachedAntigravityUsageSummary } = await import("../antigravity-usage.ts");
      expect(getCachedAntigravityUsageSummary).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
    }
  });

  it("loads native quotas when absent, uses partner groups, and falls back safely on failure", async () => {
    const home = await mkdtemp(join(tmpdir(), "anti-avatar-home-"));
    const data = await mkdtemp(join(tmpdir(), "anti-avatar-data-"));
    const names: string[] = [];
    mockAvatarUploadOnlyFetch(names);
    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(home, data);
      const { getCachedAntigravityUsageSummary } = await import("../antigravity-usage.ts");
      vi.mocked(getCachedAntigravityUsageSummary).mockResolvedValueOnce({ queriedAt: 1, groups: [
        {name:"Gemini Models", buckets:[{name:"weekly",window:"weekly",remainingFraction:.99}]},
        {name:"Claude and GPT models", buckets:[{name:"five",window:"5h",remainingFraction:0}]},
      ] });
      await setChatAvatar("t", "chat_1", "antigravity", "busy", { antigravityModel: "claude-opus-5-5" });
      expect(names).toEqual(["avatar_antigravity_busy_ring_0.jpg"]);
      vi.mocked(getCachedAntigravityUsageSummary).mockRejectedValueOnce(new Error("private diagnostic must not appear"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await setChatAvatar("t", "chat_1", "antigravity", "idle", { antigravityModel: "gemini-4-neon-high" });
      expect(names[1]).toBe("avatar_antigravity_idle.jpg");
      expect(warn.mock.calls.flat().join(" ")).not.toContain("private diagnostic");
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
    }
  });

  it("uses the DeepSeek badge for DeepSeek Harness sessions", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    mockAvatarUploadOnlyFetch(uploadedNames);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "dsh", "new");

      expect(uploadedNames).toEqual(["avatar_dsh_new.jpg"]);
      const cacheRaw = await readFile(join(userDataDir, "state", "avatar-image-keys.json"), "utf-8");
      const cache = JSON.parse(cacheRaw) as Record<string, string>;
      expect(cache["dsh:new"]).toBe("img_test");
      expect(cache["plain:new"]).toBeUndefined();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });
});

describe("Codex avatar usage battery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("node:os");
    vi.doUnmock("../config.ts");
    vi.doUnmock("../cursor-usage.ts");
    vi.doUnmock("../antigravity-usage.ts");
    vi.restoreAllMocks();
    getCursorUsageSummaryMock.mockReset();
    mockConfig.cursor.avatarBatteryMode = "apiPercent";
    mockConfig.cursor.onDemandMonthlyBudget = 1000;
  });

  it("adds 7-day battery and 5h ring percentages to Codex avatar uploads when both windows exist", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    await writeCodexAuth(homeDir);
    mockAvatarFetch(uploadedNames, new Response(JSON.stringify({
      rate_limit: {
        primary_window: { used_percent: 37, limit_window_seconds: 18000 },
        secondary_window: { used_percent: 12, limit_window_seconds: 604800 },
      },
    }), { status: 200 }));

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "codex", "busy");

      expect(uploadedNames).toEqual(["avatar_codex_busy_7d_88_5h_63.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("uses a 7-day battery without a 5h ring when the API only returns a 7-day window", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    await writeCodexAuth(homeDir);
    const fetchMock = mockAvatarFetch(uploadedNames, new Response(JSON.stringify({
      rate_limit: {
        primary_window: {
          used_percent: 23,
          limit_window_seconds: 604800,
          reset_after_seconds: 500000,
          reset_at: 1784510226,
        },
        secondary_window: null,
      },
    }), { status: 200 }));

    try {
      const { getCodexUsageSummary, setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);

      await expect(getCodexUsageSummary()).resolves.toEqual({
        fiveHour: null,
        weekly: {
          usedPercent: 23,
          remainingPercent: 77,
          resetAfterSeconds: 500000,
          resetAtEpochSeconds: 1784510226,
          limitWindowSeconds: 604800,
        },
        rateLimitResetCreditsAvailable: null,
        rateLimitResetCredits: null,
        rateLimitResetCreditsSource: "unavailable",
        rateLimitResetCreditsQueriedAt: null,
        rateLimitResetCreditsLocallyAdjusted: false,
        rateLimitResetCreditsError: "OpenAI returned no reset-credit data",
      });

      await setChatAvatar("tenant-token", "chat_1", "codex", "busy");

      expect(uploadedNames).toEqual(["avatar_codex_busy_7d_77.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("uses provided Codex usage without fetching usage again", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    const fetchMock = mockAvatarUploadOnlyFetch(uploadedNames);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "codex", "busy", {
        codexUsage: {
          fiveHour: { usedPercent: 37, remainingPercent: 63, resetAtEpochSeconds: null, resetAfterSeconds: null },
          weekly: { usedPercent: 12, remainingPercent: 88, resetAtEpochSeconds: null, resetAfterSeconds: null },
          rateLimitResetCreditsAvailable: null,
          rateLimitResetCredits: null,
          rateLimitResetCreditsSource: "not_requested",
          rateLimitResetCreditsQueriedAt: null,
          rateLimitResetCreditsLocallyAdjusted: false,
          rateLimitResetCreditsError: null,
        },
      });

      expect(uploadedNames).toEqual(["avatar_codex_busy_7d_88_5h_63.jpg"]);
      expect(fetchMock).not.toHaveBeenCalledWith(
        "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        expect.anything(),
      );
      expect(fetchMock).not.toHaveBeenCalledWith("https://chatgpt.com/backend-api/wham/usage", expect.anything());
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("isolates Fast and standard Codex avatars in the upload cache", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    mockAvatarUploadOnlyFetch(uploadedNames);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "codex", "idle", {
        codexUsage: null,
        fastMode: false,
      });
      await setChatAvatar("tenant-token", "chat_1", "codex", "idle", {
        codexUsage: null,
        fastMode: true,
      });

      expect(uploadedNames).toEqual([
        "avatar_codex_idle.jpg",
        "avatar_codex_idle_fast.jpg",
      ]);
      const cacheRaw = await readFile(join(userDataDir, "state", "avatar-image-keys.json"), "utf-8");
      const cache = JSON.parse(cacheRaw) as Record<string, string>;
      expect(cache["codex:idle:plain"]).toBe("img_test");
      expect(cache["codex:idle:plain:fast-champagne-frame-v2"]).toBe("img_test");
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("renders an extra-thick champagne frame above the Codex badge in Fast mode", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    const uploadedImages: Buffer[] = [];
    mockAvatarUploadOnlyFetch(uploadedNames, uploadedImages);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "codex", "idle", {
        codexUsage: null,
        fastMode: true,
      });

      expect(uploadedNames).toEqual(["avatar_codex_idle_fast.jpg"]);
      const { data, info } = await sharp(uploadedImages[0]).raw().toBuffer({ resolveWithObject: true });
      const pixelOffset = (144 * info.width + 200) * info.channels;
      const [red, green, blue] = data.subarray(pixelOffset, pixelOffset + 3);
      expect(red).toBeGreaterThan(220);
      expect(green).toBeGreaterThan(150);
      expect(blue).toBeLessThan(180);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("returns both usage windows and available reset credit expiries", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    await writeCodexAuth(homeDir);
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const urlText = String(url);
      if (urlText === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 37, reset_after_seconds: 10349, reset_at: 1781528212 },
            secondary_window: { used_percent: 12, reset_after_seconds: 325063, reset_at: 1781842926 },
          },
          rate_limit_reset_credits: { available_count: 1 },
        }), { status: 200 });
      }
      if (urlText === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits") {
        return new Response(JSON.stringify({
          available_count: 2,
          credits: [
            {
              status: "available",
              granted_at: "2026-06-12T04:01:47.770016Z",
              expires_at: "2026-07-12T04:01:47.770016Z",
            },
            {
              status: "redeemed",
              granted_at: "2026-06-13T04:01:47.770016Z",
              expires_at: "2026-07-13T04:01:47.770016Z",
            },
            {
              status: "available",
              granted_at: "2026-06-18T00:44:23.904386Z",
              expires_at: "2026-07-18T00:44:23.904386Z",
            },
          ],
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${urlText}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { getCodexUsageSummary } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await expect(getCodexUsageSummary()).resolves.toEqual({
        fiveHour: { usedPercent: 37, remainingPercent: 63, resetAfterSeconds: 10349, resetAtEpochSeconds: 1781528212 },
        weekly: { usedPercent: 12, remainingPercent: 88, resetAfterSeconds: 325063, resetAtEpochSeconds: 1781842926 },
        rateLimitResetCreditsAvailable: 2,
        rateLimitResetCredits: [
          { grantedAt: "2026-06-12T04:01:47.770016Z", expiresAt: "2026-07-12T04:01:47.770016Z" },
          { grantedAt: "2026-06-18T00:44:23.904386Z", expiresAt: "2026-07-18T00:44:23.904386Z" },
        ],
        rateLimitResetCreditsSource: "live",
        rateLimitResetCreditsQueriedAt: expect.any(String),
        rateLimitResetCreditsLocallyAdjusted: false,
        rateLimitResetCreditsError: null,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer codex-access-token",
            "ChatGPT-Account-ID": "codex-account-id",
            "OpenAI-Beta": "codex-1",
            originator: "Codex Desktop",
          }),
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("falls back to the last successful reset-credit snapshot when the live lookup fails", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    await writeCodexAuth(homeDir);
    let resetLookupCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const urlText = String(url);
      if (urlText === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 37, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 12, limit_window_seconds: 604800 },
          },
          rate_limit_reset_credits: null,
        }), { status: 200 });
      }
      if (urlText === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits") {
        resetLookupCount += 1;
        if (resetLookupCount === 1) {
          return new Response(JSON.stringify({
            available_count: 2,
            credits: [{ status: "available", granted_at: null, expires_at: "2026-10-01T00:00:00Z" }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          detail: { type: "connector_rate_limit", message: "Connector rate limit exceeded" },
        }), { status: 429 });
      }
      throw new Error(`unexpected fetch: ${urlText}`);
    }));

    try {
      const { getCodexUsageSummary } = await loadFeishuApiWithHome(homeDir, userDataDir);
      const live = await getCodexUsageSummary();
      const cached = await getCodexUsageSummary();

      expect(live.rateLimitResetCreditsSource).toBe("live");
      expect(cached).toMatchObject({
        rateLimitResetCreditsAvailable: 2,
        rateLimitResetCredits: [{ grantedAt: null, expiresAt: "2026-10-01T00:00:00Z" }],
        rateLimitResetCreditsSource: "cache",
        rateLimitResetCreditsQueriedAt: live.rateLimitResetCreditsQueriedAt,
        rateLimitResetCreditsLocallyAdjusted: false,
      });
      expect(cached.rateLimitResetCreditsError).toContain("HTTP 429");
      const snapshot = JSON.parse(await readFile(
        join(userDataDir, "state", "codex-reset-credits.json"),
        "utf-8",
      ));
      expect(snapshot.accounts["account:codex-account-id"].availableCount).toBe(2);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("uses the Codex account ID when querying usage so the returned quota matches that account", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    await writeCodexAuth(homeDir);
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "https://chatgpt.com/backend-api/wham/usage") throw new Error(`unexpected fetch: ${url}`);
      const scoped = new Headers(init?.headers).get("ChatGPT-Account-ID") === "codex-account-id";
      return new Response(JSON.stringify({
        rate_limit: {
          primary_window: { used_percent: scoped ? 53 : 100, limit_window_seconds: 604800 },
          secondary_window: null,
        },
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { getCodexUsageSummary } = await loadFeishuApiWithHome(homeDir, userDataDir);
      const usage = await getCodexUsageSummary({ includeResetCredits: false });
      expect(usage.fiveHour).toBeNull();
      expect(usage.weekly?.remainingPercent).toBe(47);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://chatgpt.com/backend-api/wham/usage",
        expect.objectContaining({
          headers: expect.objectContaining({
            "ChatGPT-Account-ID": "codex-account-id",
            Authorization: "Bearer codex-access-token",
          }),
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("reports an unavailable reset-credit lookup when no successful snapshot exists", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    await writeCodexAuth(homeDir);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const urlText = String(url);
      if (urlText === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 37, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 12, limit_window_seconds: 604800 },
          },
          rate_limit_reset_credits: null,
        }), { status: 200 });
      }
      if (urlText === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits") {
        return new Response("not found", { status: 404 });
      }
      throw new Error(`unexpected fetch: ${urlText}`);
    }));

    try {
      const { getCodexUsageSummary } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await expect(getCodexUsageSummary()).resolves.toMatchObject({
        rateLimitResetCreditsAvailable: null,
        rateLimitResetCredits: null,
        rateLimitResetCreditsSource: "unavailable",
        rateLimitResetCreditsQueriedAt: null,
        rateLimitResetCreditsLocallyAdjusted: false,
        rateLimitResetCreditsError: expect.stringContaining("HTTP 404"),
      });
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("decrements the cached reset-credit count after a successful consume", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    await writeCodexAuth(homeDir);
    let resetLookupCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const urlText = String(url);
      if (urlText === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 37, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 12, limit_window_seconds: 604800 },
          },
          rate_limit_reset_credits: null,
        }), { status: 200 });
      }
      if (urlText === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits") {
        resetLookupCount += 1;
        if (resetLookupCount === 1) {
          return new Response(JSON.stringify({
            available_count: 2,
            credits: [
              { status: "available", granted_at: null, expires_at: "2026-10-01T00:00:00Z" },
              { status: "available", granted_at: null, expires_at: "2026-11-01T00:00:00Z" },
            ],
          }), { status: 200 });
        }
        return new Response("limited", { status: 429 });
      }
      if (urlText === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume") {
        return new Response(JSON.stringify({ code: "reset", windows_reset: 2 }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${urlText}`);
    }));

    try {
      const { consumeCodexRateLimitResetCredit, getCodexUsageSummary } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await getCodexUsageSummary();
      await consumeCodexRateLimitResetCredit("request-1");
      const cached = await getCodexUsageSummary();

      expect(cached).toMatchObject({
        rateLimitResetCreditsAvailable: 1,
        rateLimitResetCredits: [{ grantedAt: null, expiresAt: "2026-11-01T00:00:00Z" }],
        rateLimitResetCreditsSource: "cache",
        rateLimitResetCreditsLocallyAdjusted: true,
      });
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("consumes a Codex rate-limit reset credit through the WHAM endpoint", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    await writeCodexAuth(homeDir);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      code: "reset",
      windows_reset: 2,
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { consumeCodexRateLimitResetCredit } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await expect(consumeCodexRateLimitResetCredit("request-1")).resolves.toEqual({
        code: "reset",
        windowsReset: 2,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer codex-access-token",
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ redeem_request_id: "request-1" }),
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("falls back to the pre-combined Codex avatar when usage lookup fails", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    await writeCodexAuth(homeDir);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockAvatarFetch(uploadedNames, new Response("fail", { status: 500 }));

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "codex", "idle");

      expect(uploadedNames).toEqual(["avatar_codex_idle.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });
});

describe("Cursor avatar usage battery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("node:os");
    vi.doUnmock("../config.ts");
    vi.doUnmock("../cursor-usage.ts");
    vi.doUnmock("../antigravity-usage.ts");
    vi.restoreAllMocks();
    getCursorUsageSummaryMock.mockReset();
    mockConfig.cursor.avatarBatteryMode = "apiPercent";
    mockConfig.cursor.onDemandMonthlyBudget = 1000;
  });

  it("uses remaining API percentage for Cursor avatar battery", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    getCursorUsageSummaryMock.mockResolvedValue({
      planUsage: { apiPercentUsed: 40 },
    });
    mockAvatarFetch(uploadedNames, new Response("unused", { status: 500 }));

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "cursor", "busy");

      expect(uploadedNames).toEqual(["avatar_cursor_busy_battery_60.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("uses provided Cursor usage without fetching usage again", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    mockAvatarUploadOnlyFetch(uploadedNames);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "cursor", "idle", {
        cursorUsage: {
          planUsage: { apiPercentUsed: 30 },
        },
      });

      expect(uploadedNames).toEqual(["avatar_cursor_idle_battery_70.jpg"]);
      expect(getCursorUsageSummaryMock).not.toHaveBeenCalled();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("uses On-Demand budget for Cursor avatar battery when configured", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    mockConfig.cursor.avatarBatteryMode = "onDemandUse";
    mockConfig.cursor.onDemandMonthlyBudget = 1000;
    getCursorUsageSummaryMock.mockResolvedValue({
      spendLimitUsage: { individualUsed: 25000 },
    });
    mockAvatarFetch(uploadedNames, new Response("unused", { status: 500 }));

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "cursor", "idle");

      expect(uploadedNames).toEqual(["avatar_cursor_idle_battery_75.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("uses the weekly ring and team On demand battery for a team Cursor account", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    mockConfig.cursor.avatarBatteryMode = "apiPercent";
    mockConfig.cursor.onDemandMonthlyBudget = 500;
    mockAvatarUploadOnlyFetch(uploadedNames);

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "cursor", "idle", {
        cursorUsage: {
          accountKind: "team",
          current: { planUsage: { totalPercentUsed: 20 } },
          team: { spendLimitUsage: { individualUsed: 14 } },
          onDemandChargedCents: 25000,
        },
      });

      expect(uploadedNames).toEqual(["avatar_cursor_idle_battery_50_ring_80.jpg"]);
      expect(getCursorUsageSummaryMock).not.toHaveBeenCalled();
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("falls back to total percentage when a personal Cursor plan has no API percentage", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    getCursorUsageSummaryMock.mockResolvedValue({
      planUsage: { totalPercentUsed: 25 },
    });
    mockAvatarFetch(uploadedNames, new Response("unused", { status: 500 }));

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "cursor", "idle");

      expect(uploadedNames).toEqual(["avatar_cursor_idle_battery_75.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  it("falls back to the pre-combined Cursor avatar when usage lookup fails", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-home-"));
    const userDataDir = await mkdtemp(join(tmpdir(), "chatccc-avatar-data-"));
    const uploadedNames: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getCursorUsageSummaryMock.mockRejectedValue(new Error("cursor unavailable"));
    mockAvatarFetch(uploadedNames, new Response("unused", { status: 500 }));

    try {
      const { setChatAvatar } = await loadFeishuApiWithHome(homeDir, userDataDir);
      await setChatAvatar("tenant-token", "chat_1", "cursor", "busy");

      expect(uploadedNames).toEqual(["avatar_cursor_busy.jpg"]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
      await rm(userDataDir, { recursive: true, force: true });
    }
  });
});

describe("Avatar latest-state ordering", () => {
  afterEach(() => {
    vi.unstubAllGlobals(); vi.resetModules();
    for (const m of ["node:os", "../config.ts", "../cursor-usage.ts", "../antigravity-usage.ts"]) vi.doUnmock(m);
  });
  async function fixture() {
    const home = await mkdtemp(join(tmpdir(), "avatar-order-home-"));
    const data = await mkdtemp(join(tmpdir(), "avatar-order-data-"));
    const applied: string[] = [];
    const pending: { busy?: () => void } = {};
    let holdBusy = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string|URL|Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/im/v1/images")) {
        const name = ((init!.body as FormData).get("image") as File).name;
        return new Response(JSON.stringify({code:0,data:{image_key: name.includes("_busy") ? "busy" : "idle"}}));
      }
      if (target.includes("/im/v1/chats/")) {
        const state = JSON.parse(String(init!.body)).avatar;
        if (holdBusy && state === "busy" && target.endsWith("/chat_1")) {
          await new Promise<void>(resolve => { pending.busy = resolve; });
        }
        applied.push(target.split("/").at(-1) + ":" + state);
        return new Response(JSON.stringify({code:0}));
      }
      throw new Error("unexpected network request");
    }));
    const api = await loadFeishuApiWithHome(home, data);
    const quota = await import("../antigravity-usage.ts");
    return { ...api, quota, applied, pending, holdBusy: () => { holdBusy = true; },
      clean: async () => { await rm(home,{recursive:true,force:true}); await rm(data,{recursive:true,force:true}); } };
  }
  it("drops an old idle render that finishes after newer busy", async () => {
    const f = await fixture();
    let release!: (v: any) => void;
    vi.mocked(f.quota.getCachedAntigravityUsageSummary).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    try {
      const idle = f.setChatAvatar("t","chat_1","antigravity","idle",{antigravityModel:"gemini-4-neon-high"});
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      await f.setChatAvatar("t","chat_1","antigravity","busy",{antigravityUsage:null});
      release({queriedAt:1,groups:[]}); await idle;
      expect(f.applied).toEqual(["chat_1:busy"]);
    } finally { await f.clean(); }
  });
  it("serializes PUT completion so an old in-flight request cannot finish last", async () => {
    const f = await fixture(); f.holdBusy();
    try {
      const busy = f.setChatAvatar("t","chat_1","antigravity","busy",{antigravityUsage:null});
      await vi.waitFor(() => expect(f.pending.busy).toBeTypeOf("function"));
      const idle = f.setChatAvatar("t","chat_1","antigravity","idle",{antigravityUsage:null});
      // A separate chat must not wait on chat_1's network request.
      await f.setChatAvatar("t","chat_2","antigravity","idle",{antigravityUsage:null});
      expect(f.applied).toEqual(["chat_2:idle"]);
      f.pending.busy!(); await Promise.all([busy,idle]);
      expect(f.applied).toEqual(["chat_2:idle","chat_1:busy","chat_1:idle"]);
    } finally { f.pending.busy?.(); await f.clean(); }
  });
  it("rechecks turn validity after quota lookup, not only on entry", async () => {
    const f=await fixture(); let valid=true; let release!: (v:any)=>void;
    vi.mocked(f.quota.getCachedAntigravityUsageSummary).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    try {
      const idle=f.setChatAvatar("t","chat_1","antigravity","idle",{antigravityModel:"gemini-4-neon-high", isCurrent:()=>valid});
      await vi.waitFor(()=>expect(release).toBeTypeOf("function"));
      valid=false;release({queriedAt:1,groups:[]});await idle;
      expect(f.applied).toEqual([]);
    } finally { await f.clean(); }
  });
  it("does not fetch quotas or upload for an already-stale session", async () => {
    const f=await fixture();
    try {
      await f.setChatAvatar("t","chat_1","antigravity","idle",{isCurrent:()=>false});
      expect(f.applied).toEqual([]);
      expect(f.quota.getCachedAntigravityUsageSummary).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally { await f.clean(); }
  });
});
