import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  adapterForProvider,
  formatUsageReport,
  formatUsageStatusline,
  normalizeGoogleAiUltraUsagePayload,
  queryProviderUsage,
  resolveUsageAuth,
  SUPPORTED_ADAPTERS,
} from "../src/index.ts";
import type { ResolvedUsageAuth } from "../src/types.ts";
import usageExtension from "../src/usage.ts";
import { createMockContext, createMockPi } from "./support.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const googleAiUltraModel = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  provider: "google-ai-ultra",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};

function googleAdapter() {
  const adapter = SUPPORTED_ADAPTERS.find((candidate) => candidate.id === "google-ai-ultra");
  assert.ok(adapter, "google-ai-ultra adapter must be registered");
  return adapter;
}

function oauth(access = "ya29.ultra-access", refresh = "1//ultra-refresh", includeDpop = true) {
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + 60_000,
    ...(includeDpop
      ? {
          dpopKey: {
            kty: "EC",
            crv: "P-256",
            x: "public-x",
            y: "public-y",
            d: "dpop-private-secret",
          },
        }
      : {}),
  } as const;
}

function googleContext(
  resolved = "ya29.ultra-access",
  options: { model?: typeof googleAiUltraModel; baseUrl?: string; providerBaseUrl?: string; asApiKey?: boolean } = {},
) {
  const model = options.model ?? googleAiUltraModel;
  const auth = options.asApiKey
    ? { apiKey: resolved }
    : { headers: { Authorization: `Bearer ${resolved}` } };
  return createMockContext({
    model,
    modelRegistry: {
      getProvider: () => (options.providerBaseUrl ? { baseUrl: options.providerBaseUrl } : undefined),
      getProviderDisplayName: () => "Google AI Ultra plan",
      getApiKeyAndHeaders: async () => ({ ok: true as const, ...auth }),
      getProviderAuth: async () => ({
        auth: { ...auth, ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}) },
      }),
      getAvailable: () => [model],
      getAll: () => [model],
    },
  });
}

function candidateReader(candidates: readonly unknown[], offeredCount = 0) {
  return () => ({ ok: true as const, candidates: candidates as never[], offeredCount });
}

function resolvedAuth(): ResolvedUsageAuth {
  return {
    apiKey: "ya29.ultra-access",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer ya29.ultra-access",
    },
    fingerprint: "fingerprint",
    secrets: ["ya29.ultra-access", "1//ultra-refresh", "dpop-private-secret", "Bearer ya29.ultra-access"],
    model: googleAiUltraModel as never,
  };
}

test("Google AI Ultra adapter is registered in SUPPORTED_ADAPTERS", () => {
  const adapter = googleAdapter();
  assert.equal(adapterForProvider("google-ai-ultra"), adapter);
  assert.equal(adapter.displayName, "Google AI Ultra");
  assert.equal(adapter.publishesStatusline, undefined);
});

test("normalizes shared monthly allowance, reset time, and sorted model usage shares", () => {
  const report = normalizeGoogleAiUltraUsagePayload(
    {
      remainingPercentage: 94.9,
      resetTime: "2027-01-01T08:00:00Z",
      modelUsages: [
        { modelId: "gemini-4-hydrogen", usedPercentage: 30 },
        { modelId: "gemini-4-neon", usedPercentage: 70 },
        { modelId: "gemini-4-carbon", usedPercentage: 0 },
        { modelId: "gemini-3.5-flash-lite" },
      ],
    },
    123,
  );

  assert.equal(report.providerId, "google-ai-ultra");
  assert.equal(report.providerName, "Google AI Ultra");
  assert.equal(report.source, "google-ai-ultra-per-user-quota");
  assert.deepEqual(report.semantics, {
    kind: "consumer-subscription",
    label: "Shared monthly Google AI Ultra allowance",
  });
  assert.deepEqual(report.buckets, [
    {
      id: "monthly",
      label: "Monthly allowance",
      used: 5.1,
      remaining: 94.9,
      limit: 100,
      unit: "percent",
      period: "Monthly",
      resetsAt: Date.parse("2027-01-01T08:00:00Z") / 1000,
    },
  ]);
  assert.deepEqual(report.metrics, [
    { id: "model-share:gemini-4-neon", label: "gemini-4-neon", value: 70, unit: "percent" },
    { id: "model-share:gemini-4-hydrogen", label: "gemini-4-hydrogen", value: 30, unit: "percent" },
  ]);

  const formatted = formatUsageReport(report, "current");
  assert.match(formatted, /^Google AI Ultra Usage · Current/u);
  assert.match(formatted, /Monthly allowance:\s+\[█{19}░{1}\] 94\.9% left \(resets /u);
  assert.match(formatted, /Usage share so far:\ngemini-4-neon:\s+70%\ngemini-4-hydrogen:\s+30%/u);

  const now = Date.parse("2026-12-20T04:00:00Z");
  assert.equal(formatUsageStatusline(report, googleAiUltraModel, now), "google ultra 94.9% ↻ 12d4h");
});

test("handles untouched 100%, exhausted 0%, absent resetTime, and edge slivers without rounding into 0% or 100%", () => {
  const untouched = normalizeGoogleAiUltraUsagePayload(
    {
      remainingPercentage: 100,
      resetTime: "",
      modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 50 }],
    },
    100,
  );
  assert.equal(untouched.buckets[0]?.remaining, 100);
  assert.equal(untouched.buckets[0]?.used, 0);
  assert.equal(untouched.buckets[0]?.resetsAt, undefined);
  assert.deepEqual(untouched.metrics, []);
  assert.equal(formatUsageStatusline(untouched, googleAiUltraModel), "google ultra 100% mo");
  assert.doesNotMatch(formatUsageReport(untouched, "current"), /Usage share so far/);

  const exhausted = normalizeGoogleAiUltraUsagePayload({ remainingPercentage: 0 }, 200);
  assert.equal(exhausted.buckets[0]?.remaining, 0);
  assert.equal(exhausted.buckets[0]?.used, 100);
  assert.equal(formatUsageStatusline(exhausted, googleAiUltraModel), "google ultra 0% mo");

  const lowSliver = normalizeGoogleAiUltraUsagePayload({ remainingPercentage: 0.02 }, 300);
  assert.equal(formatUsageStatusline(lowSliver, googleAiUltraModel), "google ultra <0.1% mo");
  assert.match(formatUsageReport(lowSliver, "current"), /<0\.1% left/);

  const highSliver = normalizeGoogleAiUltraUsagePayload({ remainingPercentage: 99.98 }, 400);
  assert.equal(formatUsageStatusline(highSliver, googleAiUltraModel), "google ultra 99.9% mo");
  assert.match(formatUsageReport(highSliver, "current"), /99\.9% left/);
});

test("sanitizes hostile model IDs, ignores malformed model share entries, and bounds modelUsages", () => {
  const many = Array.from({ length: 80 }, (_, index) => ({
    modelId: `gemini-model-${String(index).padStart(2, "0")}`,
    usedPercentage: 1,
  }));
  const bounded = normalizeGoogleAiUltraUsagePayload({ remainingPercentage: 50, modelUsages: many }, 500);
  assert.equal(bounded.metrics.length, 64);

  const sanitized = normalizeGoogleAiUltraUsagePayload(
    {
      remainingPercentage: 50,
      modelUsages: [
        { modelId: "gemini-4-neon\x1b[31m\r\n", usedPercentage: 60 },
        { modelId: "", usedPercentage: 20 },
        { modelId: "bad-negative", usedPercentage: -5 },
        { modelId: "bad-over", usedPercentage: 101 },
        "not-an-object",
      ],
    },
    501,
  );
  assert.deepEqual(sanitized.metrics, [
    { id: "model-share:gemini-4-neon", label: "gemini-4-neon", value: 60, unit: "percent" },
  ]);
});

test("rejects empty, missing, out-of-range, or malformed Google AI Ultra payloads", () => {
  for (const payload of [
    {},
    { resetTime: "2027-01-01T08:00:00Z" },
    { remainingPercentage: null },
    { remainingPercentage: -0.1 },
    { remainingPercentage: 100.1 },
    { remainingPercentage: Number.NaN },
    { remainingPercentage: "50" },
    { remainingPercentage: 50, resetTime: "not-a-date" },
    { remainingPercentage: 50, resetTime: "2027-99-01T00:00:00Z" },
    { remainingPercentage: 50, resetTime: "2027-01-01T08:00:00" },
    { remainingPercentage: 50, resetTime: 1_798_790_400 },
  ]) {
    assert.throws(() => normalizeGoogleAiUltraUsagePayload(payload, 123), /Google AI Ultra usage/);
  }
});

test("Google AI Ultra auth requires an official origin and matching OAuth credential without DPoP headers", async () => {
  const adapter = googleAdapter();
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("auth validation must not fetch");
  };

  const auth = await resolveUsageAuth(
    googleContext().ctx,
    adapter,
    new Uint8Array(32),
    () => undefined,
    candidateReader([oauth(), oauth()]),
  );
  assert.deepEqual(auth?.headers, {
    Accept: "application/json",
    Authorization: "Bearer ya29.ultra-access",
  });
  assert.equal("DPoP" in (auth?.headers ?? {}), false);
  assert.ok(auth?.secrets.includes("1//ultra-refresh"));
  assert.ok(auth?.secrets.includes("dpop-private-secret"));

  const failures: Array<{ candidates: readonly unknown[]; pattern: RegExp }> = [
    { candidates: [], pattern: /OAuth account configured through Pi \/login/ },
    { candidates: [oauth("ya29.other")], pattern: /does not match/ },
    {
      candidates: [{ type: "oauth", access: "ya29.ultra-access", expires: Date.now() + 60_000 }],
      pattern: /incomplete/,
    },
    { candidates: [oauth(), oauth("ya29.ultra-access", "1//other-refresh")], pattern: /Conflicting OAuth/ },
  ];
  for (const failure of failures) {
    await assert.rejects(
      () =>
        resolveUsageAuth(
          googleContext().ctx,
          adapter,
          new Uint8Array(32),
          () => undefined,
          candidateReader(failure.candidates),
        ),
      failure.pattern,
    );
  }

  await assert.rejects(
    () =>
      resolveUsageAuth(
        googleContext("AIzaSyFakeGeminiApiKey", { asApiKey: true }).ctx,
        adapter,
        new Uint8Array(32),
        () => undefined,
        candidateReader([]),
      ),
    /not a Gemini API key/,
  );

  await assert.rejects(
    () =>
      resolveUsageAuth(
        googleContext("ya29.ultra-access", {
          model: { ...googleAiUltraModel, baseUrl: "https://proxy.example.test/v1beta" },
        }).ctx,
        adapter,
      ),
    /custom.*base URL|official/iu,
  );
  await assert.rejects(
    () =>
      resolveUsageAuth(
        googleContext("ya29.ultra-access", { providerBaseUrl: "https://proxy.example.test/v1beta" }).ctx,
        adapter,
      ),
    /overridden provider credential/iu,
  );
  await assert.rejects(
    () =>
      resolveUsageAuth(
        googleContext("ya29.ultra-access", { baseUrl: "https://proxy.example.test/v1beta" }).ctx,
        adapter,
      ),
    /proxy-resolved/iu,
  );
  assert.equal(fetches, 0);
});

test("Google AI Ultra auth reads selected-model auth after provider auth so refreshes stay consistent", async () => {
  const adapter = googleAdapter();
  let currentToken = "ya29.stale-access";
  const order: string[] = [];
  const { ctx } = createMockContext({
    model: googleAiUltraModel,
    modelRegistry: {
      getProviderAuth: async () => {
        order.push("provider");
        currentToken = "ya29.fresh-access";
        return { auth: { headers: { Authorization: `Bearer ${currentToken}` } } };
      },
      getApiKeyAndHeaders: async () => {
        order.push("model");
        return { ok: true as const, headers: { Authorization: `Bearer ${currentToken}` } };
      },
      getAvailable: () => [googleAiUltraModel],
      getAll: () => [googleAiUltraModel],
    },
  });

  const auth = await resolveUsageAuth(
    ctx,
    adapter,
    new Uint8Array(32),
    () => oauth("ya29.fresh-access"),
  );
  assert.deepEqual(order, ["provider", "model"]);
  assert.equal(auth?.headers.Authorization, "Bearer ya29.fresh-access");
});

test("transport queries v1alpha:getUsagePerUserQuota with plain Bearer, guards, no redirects, and secret redaction", async () => {
  const adapter = googleAdapter();
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return new Response(
      JSON.stringify({
        remainingPercentage: 82.5,
        resetTime: "2027-01-01T08:00:00Z",
        modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
      }),
      { status: 200 },
    );
  };

  let guards = 0;
  const report = await queryProviderUsage(
    adapter,
    resolvedAuth(),
    new AbortController().signal,
    1_000,
    async () => {
      guards += 1;
    },
  );
  assert.equal(guards, 2);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota");
  assert.equal(requests[0]?.init?.method, "GET");
  assert.equal(requests[0]?.init?.redirect, "error");
  assert.deepEqual(Object.fromEntries(new Headers(requests[0]?.init?.headers)), {
    accept: "application/json",
    authorization: "Bearer ya29.ultra-access",
    "user-agent": "pi-usage",
  });
  assert.equal(report.buckets[0]?.remaining, 82.5);

  await assert.rejects(
    () => queryProviderUsage(adapter, resolvedAuth(), new AbortController().signal, 1_000),
    /request-boundary revalidation/,
  );

  globalThis.fetch = async () =>
    new Response("Bearer ya29.ultra-access 1//ultra-refresh dpop-private-secret", {
      status: 401,
      statusText: "Unauthorized",
    });
  await assert.rejects(
    () => queryProviderUsage(adapter, resolvedAuth(), new AbortController().signal, 1_000, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /ya29\.ultra-access|1\/\/ultra-refresh|dpop-private-secret/);
      assert.match(error.message, /<redacted>/);
      return true;
    },
  );
});

test("extension publishes Google AI Ultra statusline on session start", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        remainingPercentage: 91.2,
        resetTime: new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000).toISOString(),
      }),
      { status: 200 },
    );

  const mockPi = createMockPi();
  usageExtension(mockPi.pi as never, {
    credentialReader: (providerId) => (providerId === "google-ai-ultra" ? oauth() : undefined),
  });

  const { ctx, statuses } = googleContext();
  for (const handler of mockPi.events.get("session_start") ?? []) {
    await handler({}, ctx);
  }
  await new Promise((resolve) => setTimeout(resolve, 25));

  const value = statuses.get("usage");
  assert.ok(value, "expected usage statusline to be published");
  assert.match(value, /^google ultra 91\.2% ↻ /u);

  for (const handler of mockPi.events.get("session_shutdown") ?? []) {
    await handler({}, ctx);
  }
});
