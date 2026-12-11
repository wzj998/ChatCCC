import { normalizeOptionalConfigField } from "./config-utils.ts";

export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon";
export const ANTIGRAVITY_DEFAULT_ALTERNATIVE = "gemini-4-carbon";

/** Missing fields receive defaults; explicit empty strings retain CLI/disable semantics. */
export function normalizeAntigravityModels(raw: { model?: unknown; alternativeModel?: unknown }) {
  return {
    model: raw.model === undefined ? ANTIGRAVITY_DEFAULT_MODEL : normalizeOptionalConfigField(raw.model, {label:"antigravity.model"}).trim(),
    alternativeModel: raw.alternativeModel === undefined ? ANTIGRAVITY_DEFAULT_ALTERNATIVE : normalizeOptionalConfigField(raw.alternativeModel, {label:"antigravity.alternativeModel"}).trim(),
  };
}

/** Only explicit provider admission rejection is retryable; transport ambiguity is not. */
export function isAntigravityAdmissionFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown; data?: {status?: unknown; statusCode?: unknown; code?: unknown} };
  const message = typeof value.message === "string" ? value.message : "";
  const description = (typeof value.name === "string" ? value.name : "") + " " + message;
  if (value.name === "AbortError" || /abort|cancel|time(?:d)?[\s_-]*out|deadline|econnreset|epipe|socket|connection closed|fetch failed|unauth|forbidden|permission|invalid|unsupported|not found/i.test(description)) return false;
  const codes = [value.status, value.statusCode, value.code, value.data?.status, value.data?.statusCode, value.data?.code];
  // An explicit non-admission HTTP failure overrides misleading quota/capacity prose.
  if (codes.some(code => Number(code) >= 400 && Number(code) < 600 && ![429,503,529].includes(Number(code)))) return false;
  if (codes.some(code => [429,503,529].includes(Number(code)))) return true;
  return /resource[_ -]?exhausted|rate[_ -]?limit|quota.{0,60}(?:exceed|exhaust|deplet)|overloaded|capacity.{0,30}exhaust|(?:model|service)[_ -]unavailable|(?:http|status(?:code)?|code)["\s:=]+(?:429|503|529)\b/i.test(message);
}

export function isSameAntigravityModel(primary: string, alternative: string): boolean {
  return primary === alternative || primary.startsWith(alternative + "-");
}
