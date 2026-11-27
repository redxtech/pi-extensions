import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverAndLoadExtensions, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROXY_ORIGIN = "https://proxy.example.test";
const PROXY_MODEL = "gpt-6.2-sol";
const PROXY_KEY = "test-proxy-key";
const OAUTH_TOKEN = "test-oauth-token";
const SEARCH_PARAMS = { query: "HTTP semantics", domains: ["rfc-editor.org"] };
const SEARCH_RESULT = { ref_id: "turn0search0", title: "HTTP Semantics", url: "https://www.rfc-editor.org/rfc/rfc9110" };
const PACKAGE_DIR = join(import.meta.dirname, "..");

interface FixtureOptions {
  config?: string | false;
  key?: string | false;
  fetch?: typeof fetch;
}

async function fixture(options: FixtureOptions, run: (fixture: {
  requests: Array<{ url: string; headers: Headers; body: Record<string, unknown>; redirect?: RequestRedirect }>;
  invoke: (name: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-gpt-search-"));
  const cwd = process.cwd();
  const originalFetch = globalThis.fetch;
  const env = {
    PI_CODING_AGENT_DIR: dir,
    CLIPROXYAPI_API_KEY: options.key === false ? undefined : options.key ?? PROXY_KEY,
    CODEX_ACCESS_TOKEN: OAUTH_TOKEN,
    CODEX_ACCOUNT_ID: "test-account",
    PI_WEB_SEARCH_DEBUG: undefined,
  };
  const originalEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const setEnv = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const requests: Parameters<typeof run>[0]["requests"] = [];
  try {
    process.chdir(dir);
    setEnv(env);
    if (options.config !== false) {
      writeFileSync(join(dir, "gpt-search.json"), options.config ?? JSON.stringify({ origin: PROXY_ORIGIN, model: PROXY_MODEL }));
    }
    writeFileSync(join(dir, ".env"), "CLIPROXYAPI_API_KEY=must-not-read-project-env\n");
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)), redirect: init?.redirect });
      return options.fetch ? options.fetch(url, init) : Response.json({ results: [SEARCH_RESULT] });
    };

    const loaded = await discoverAndLoadExtensions([PACKAGE_DIR], dir, dir);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const extension = loaded.extensions[0];
    assert.deepEqual([...extension.tools.keys()].sort(), ["codex-research", "codex-search", "web"]);
    assert.ok(extension.commands.has("gpt-search"));
    await run({ requests, invoke: async (name, params, signal) => {
      const tool = extension.tools.get(name);
      assert.ok(tool);
      return tool.definition.execute("test-call", params, signal, undefined, {} as ExtensionContext);
    } });
  } finally {
    globalThis.fetch = originalFetch;
    setEnv(originalEnv);
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("registered tools use the proxy key and keep research references in one session", async () => {
  await fixture({}, async ({ requests, invoke }) => {
    assert.match((await invoke("codex-search", SEARCH_PARAMS)).content[0].text ?? "", /HTTP Semantics/);
    for (const tool of ["codex-research", "web"]) {
      const result = await invoke(tool, { open: [{ ref_id: SEARCH_RESULT.ref_id }] });
      assert.equal(result.isError, undefined);
      assert.match(JSON.stringify(result.content), /HTTP Semantics/);
    }
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.url, `${PROXY_ORIGIN}/v1/alpha/search`);
      assert.equal(request.headers.get("authorization"), `Bearer ${PROXY_KEY}`);
      assert.equal(request.headers.has("chatgpt-account-id"), false);
      assert.equal(request.redirect, "error");
      assert.equal(request.body.model, PROXY_MODEL);
      assert.equal(request.body.id, requests[0].body.id);
    }
    assert.deepEqual(requests[0].body.commands, {
      search_query: [{ q: SEARCH_PARAMS.query, domains: SEARCH_PARAMS.domains }], response_length: "short",
    });
    assert.deepEqual(requests[1].body.commands, {
      open: [{ ref_id: SEARCH_RESULT.ref_id }], response_length: "long",
    });
  });
});

test("missing or invalid proxy keys do not read project .env or use Codex OAuth", async () => {
  for (const key of [false, "bad key", "bad\nkey"] as const) {
    await fixture({ key }, async ({ requests, invoke }) => {
      const result = await invoke("codex-search", SEARCH_PARAMS);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text ?? "", /Set CLIPROXYAPI_API_KEY/);
      assert.equal(requests.length, 0);
    });
  }
});

test("unsafe or malformed proxy settings stop the search before authentication", async () => {
  const origins = ["http://proxy.example.test", "https://proxy.example.test/v1", "https://user@example.test", "https://proxy.example.test/?", "https://chatgpt.com."];
  const configs = [...origins.map((origin) => JSON.stringify({ origin, model: PROXY_MODEL })), "{}", "null", "not-json"];
  for (const config of configs) {
    await fixture({ config }, async ({ requests, invoke }) => {
      const result = await invoke("codex-search", SEARCH_PARAMS);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text ?? "", /gpt-search\.json/);
      assert.equal(requests.length, 0);
    });
  }
});

test("proxy HTTP errors do not expose bodies or fall back to ChatGPT", async () => {
  for (const status of [302, 401, 403, 429, 500]) {
    await fixture({ fetch: async () => new Response(PROXY_KEY, { status }) }, async ({ requests, invoke }) => {
      const result = await invoke("codex-search", SEARCH_PARAMS);
      assert.equal(result.isError, true);
      assert.equal(JSON.stringify(result).includes(PROXY_KEY), false);
      assert.equal(JSON.stringify(result).includes("codex login"), false);
      assert.match(result.content[0].text ?? "", new RegExp(`HTTP ${status}`));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, `${PROXY_ORIGIN}/v1/alpha/search`);
    });
  }
});

test("proxy transport and invalid JSON errors do not expose credential data", async () => {
  for (const fetch of [async () => { throw new Error(PROXY_KEY); }, async () => new Response(PROXY_KEY)]) {
    await fixture({ fetch }, async ({ requests, invoke }) => {
      const result = await invoke("codex-search", SEARCH_PARAMS);
      assert.equal(result.isError, true);
      assert.equal(JSON.stringify(result).includes(PROXY_KEY), false);
      assert.match(result.content[0].text ?? "", /Pi could not complete the CLIProxyAPI search request/);
      assert.equal(requests.length, 1);
    });
  }
});

test("transient proxy failures retry on the same route with the same research ID", async () => {
  let attempt = 0;
  await fixture({ fetch: async () => ++attempt === 1 ? new Response(null, { status: 503 }) : Response.json({ results: [SEARCH_RESULT] }) }, async ({ requests, invoke }) => {
    assert.match((await invoke("codex-search", SEARCH_PARAMS)).content[0].text ?? "", /HTTP Semantics/);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
  });
});

test("abort interrupts proxy retries", async () => {
  const controller = new AbortController();
  await fixture({ fetch: async () => {
    controller.abort();
    return new Response(null, { status: 502 });
  } }, async ({ requests, invoke }) => {
    const result = await invoke("codex-search", SEARCH_PARAMS, controller.signal);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text ?? "", /cancelled/);
    assert.equal(requests.length, 1);
  });
});

test("without proxy settings, the original direct route uses only Codex credentials", async () => {
  await fixture({ config: false }, async ({ requests, invoke }) => {
    assert.match((await invoke("codex-search", SEARCH_PARAMS)).content[0].text ?? "", /HTTP Semantics/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://chatgpt.com/backend-api/codex/alpha/search");
    assert.equal(requests[0].headers.get("authorization"), `Bearer ${OAUTH_TOKEN}`);
    assert.equal(requests[0].headers.get("chatgpt-account-id"), "test-account");
    assert.equal(requests[0].body.model, "gpt-4o");
  });
});
