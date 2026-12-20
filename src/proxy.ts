import type { UpstreamCfg } from "./config.ts";

const PASS = [
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
  "openai-organization",
  "accept",
  "user-agent",
];

/** A small allowlist of the client's headers plus the upstream's own key. The client's key never leaves the gateway. */
export function upstreamHeaders(
  u: UpstreamCfg,
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  for (const k of PASS) {
    const v = incoming[k];
    if (typeof v === "string") h[k] = v;
  }
  if (u.protocol === "anthropic") {
    if (u.api_key) h["x-api-key"] = u.api_key;
    h["anthropic-version"] ??= "2023-06-01";
  } else {
    delete h["anthropic-version"];
    delete h["anthropic-beta"];
    if (u.api_key) h.authorization = `Bearer ${u.api_key}`;
  }
  return h;
}

export type Route = "chat" | "responses" | "messages" | "embeddings";

export function upstreamUrl(u: UpstreamCfg, route: Route): string {
  const base = u.base_url.replace(/\/+$/, "");
  const v1 = /\/v\d+$/.test(base) ? base : `${base}/v1`;
  return `${v1}/${route === "chat" ? "chat/completions" : route}`;
}

export const retryable = (status: number): boolean => status === 429 || status >= 500;
