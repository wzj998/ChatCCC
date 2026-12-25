export const DEFAULT_RESPONSE_STALL_TIMEOUT_MINUTES = 10;
export const DEFAULT_RESPONSE_STALL_TIMEOUT_MS = DEFAULT_RESPONSE_STALL_TIMEOUT_MINUTES * 60 * 1000;

export function normalizeResponseStallTimeoutMinutes(
  raw: unknown,
  fallback = DEFAULT_RESPONSE_STALL_TIMEOUT_MINUTES,
): number {
  const value = typeof raw === "string" ? Number(raw.trim()) : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** ChatCCC's streamed-response watchdog; not a provider or tool-execution timeout. */
export function getDefaultResponseStallTimeoutMs(
  _tool?: string,
  configuredMinutes?: number,
): number {
  const minutes = normalizeResponseStallTimeoutMinutes(
    configuredMinutes,
    DEFAULT_RESPONSE_STALL_TIMEOUT_MINUTES,
  );
  return minutes * 60_000;
}

function formatMinutesNumber(timeoutMs: number): string {
  const minutes = timeoutMs / 60_000;
  return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(1).replace(/\.0$/, "");
}

export function formatResponseStallRecoveryExhaustedNotice(
  tool?: string,
  configuredMinutes?: number,
): string {
  const minutes = formatMinutesNumber(getDefaultResponseStallTimeoutMs(tool, configuredMinutes));
  return `⚠️ 自动续跑仍连续 ${minutes} 分钟没有生成新回复，本次不再自动继续。`;
}

export function formatResponseStallAutoEndedTitle(
  timeoutMs = DEFAULT_RESPONSE_STALL_TIMEOUT_MS,
): string {
  return `已自动结束 · ${formatMinutesNumber(timeoutMs)}分钟无新内容`;
}

export function formatResponseStallAutoEndedReason(
  timeoutMs = DEFAULT_RESPONSE_STALL_TIMEOUT_MS,
): string {
  return `⚠️ 已自动结束：生成回复阶段连续 ${formatMinutesNumber(timeoutMs)} 分钟没有字符变化。`;
}

/** A snapshot of visible output progress while the Agent is starting or replying. */
export interface ResponseProgressObservation {
  totalChars: number;
  unchangedSince: number;
}

/**
 * Tracks how long the displayed output character count has remained unchanged.
 * Leaving a monitored phase clears the window; returning starts a fresh one.
 */
export function observeResponseProgress(
  previous: ResponseProgressObservation | undefined,
  isMonitoredPhase: boolean,
  totalChars: number,
  now = Date.now(),
  heartbeat = false,
): ResponseProgressObservation | undefined {
  if (!isMonitoredPhase) return undefined;
  if (!heartbeat && previous?.totalChars === totalChars) return previous;
  return { totalChars, unchangedSince: now };
}

export function hasResponseStalled(
  observation: ResponseProgressObservation | undefined,
  now: number,
  timeoutMs: number,
): boolean {
  return observation !== undefined && now - observation.unchangedSince >= timeoutMs;
}
