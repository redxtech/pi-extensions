import { readFileSync } from "node:fs";
import { CLIProxySearchError } from "./errors.js";

export interface CLIProxySearchConfig {
  endpoint: string;
  model: string;
}

export function loadCLIProxySearchConfig(configPath: string): CLIProxySearchConfig | undefined {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CLIProxySearchError("Pi cannot read gpt-search.json.");
  }

  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    throw new CLIProxySearchError("gpt-search.json must contain valid JSON.");
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new CLIProxySearchError("gpt-search.json must contain origin and model fields.");
  }

  const { origin, model } = config as Record<string, unknown>;
  if (Object.keys(config).length !== 2 || typeof origin !== "string" ||
    typeof model !== "string" || !model.trim()) {
    throw new CLIProxySearchError("gpt-search.json must contain only origin and model strings.");
  }

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new CLIProxySearchError("Set origin in gpt-search.json to a CLIProxyAPI HTTPS origin.");
  }
  if (url.protocol !== "https:" || url.href !== `${url.origin}/` ||
    /(^|\.)chatgpt\.com\.?$/i.test(url.hostname)) {
    throw new CLIProxySearchError("Set origin in gpt-search.json to a CLIProxyAPI HTTPS origin.");
  }
  return { endpoint: `${url.origin}/v1/alpha/search`, model: model.trim() };
}

export function loadCLIProxyClientKey(): string {
  const key = process.env.CLIPROXYAPI_API_KEY;
  if (!key || !/^[\x21-\x7e]+$/.test(key)) {
    throw new CLIProxySearchError("Set CLIPROXYAPI_API_KEY to a CLIProxyAPI client key without spaces.");
  }
  return key;
}
