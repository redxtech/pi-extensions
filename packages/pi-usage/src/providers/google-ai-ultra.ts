import { sanitizeDisplayText } from "../core.ts";
import type { GoogleAiUltraUsagePayload, UsageMetric, UsageReport } from "../types.ts";

const MAX_MODEL_USAGES = 64;

/**
 * Normalizes `GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota`.
 *
 * The endpoint reports one shared monthly allowance pool (`remainingPercentage` in 0..100),
 * an optional RFC 3339 `resetTime`, and optional `modelUsages` showing each model's share of
 * allowance consumed so far (not independent per-model limits).
 */
export function normalizeGoogleAiUltraUsagePayload(
  payload: GoogleAiUltraUsagePayload,
  capturedAt: number,
): UsageReport {
  const root = asObject(payload);
  if (!root) throw new Error("Google AI Ultra usage response was not an object.");

  const remaining = parseRequiredPercent(root.remainingPercentage, "remainingPercentage");
  const used = roundPercent(100 - remaining);
  const resetsAt = parseOptionalResetTime(root.resetTime);
  const metrics = remaining < 100 ? parseModelShares(root.modelUsages) : [];

  return {
    providerId: "google-ai-ultra",
    providerName: "Google AI Ultra",
    capturedAt,
    source: "google-ai-ultra-per-user-quota",
    semantics: {
      kind: "consumer-subscription",
      label: "Shared monthly Google AI Ultra allowance",
    },
    buckets: [
      {
        id: "monthly",
        label: "Monthly allowance",
        used,
        remaining,
        limit: 100,
        unit: "percent",
        period: "Monthly",
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      },
    ],
    metrics,
  };
}

function parseRequiredPercent(value: unknown, field: string): number {
  if (value === undefined || value === null) {
    throw new Error(`Google AI Ultra usage endpoint returned no ${field}.`);
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`Google AI Ultra usage ${field} was outside 0–100.`);
  }
  return roundPercent(value);
}

function parseOptionalResetTime(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 80) {
    throw new Error("Google AI Ultra usage resetTime was invalid.");
  }
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u.exec(value);
  if (!match) throw new Error("Google AI Ultra usage resetTime was invalid.");
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetHour, offsetMinute] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    (offsetHour !== undefined && Number(offsetHour) > 23) ||
    (offsetMinute !== undefined && Number(offsetMinute) > 59)
  ) {
    throw new Error("Google AI Ultra usage resetTime was invalid.");
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || millis < 0) {
    throw new Error("Google AI Ultra usage resetTime was invalid.");
  }
  return Math.floor(millis / 1000);
}

function parseModelShares(value: unknown): UsageMetric[] {
  if (!Array.isArray(value)) return [];
  const shares = new Map<string, number>();
  for (const raw of value.slice(0, MAX_MODEL_USAGES)) {
    const item = asObject(raw);
    if (!item || typeof item.modelId !== "string") continue;
    const modelId = sanitizeDisplayText(item.modelId, 80);
    if (!modelId) continue;
    const rawPercent = item.usedPercentage === undefined ? 0 : item.usedPercentage;
    if (typeof rawPercent !== "number" || !Number.isFinite(rawPercent) || rawPercent < 0 || rawPercent > 100) {
      continue;
    }
    const share = roundPercent(rawPercent);
    if (share <= 0) continue;
    const existing = shares.get(modelId);
    shares.set(modelId, existing === undefined ? share : roundPercent(Math.min(100, existing + share)));
  }
  return [...shares.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([modelId, share]) => ({
      id: `model-share:${modelId}`,
      label: modelId,
      value: share,
      unit: "percent",
    }));
}

function roundPercent(value: number): number {
  const clamped = Math.min(100, Math.max(0, value));
  const rounded = Math.round(clamped * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
