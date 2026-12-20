import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { authenticate } from "./auth.ts";
import type { Config, KeyCfg } from "./config.ts";
import { type Scope as _S, isRejection, Limiter, type Rejection } from "./limits.ts";
import { defaultLogDir, type LogRow, writeLog } from "./log.ts";
import { type Route, retryable, upstreamHeaders, upstreamUrl } from "./proxy.ts";
import { Cooldowns, order, prefer } from "./router.ts";
import { absorb, empty, UsageSniffer } from "./usage.ts";

type J = Record<string, unknown>;
const MAX_BODY = 20 * 1024 * 1024;
const CONNECT_MS = 10_000;
const TOTAL_MS = 600_000;
const ROUTES: Record<string, Route> = {
  "/v1/chat/completions": "chat",
  "/v1/responses": "responses",
  "/v1/messages": "messages",
  "/v1/embeddings": "embeddings",
};

export interface ServerOpts {
  getConfig: () => Config;
  fetchImpl?: typeof fetch;
  logDir?: string;
  now?: () => number;
  rng?: () => number;
}

export function createGateway(opts: ServerOpts): Server {
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const limiter = new Limiter(now);
  const cooldowns = new Cooldowns(now);

  const errBody = (anthropic: boolean, status: number, code: string, message: string): J =>
    anthropic
      ? {
          type: "error",
          error: {
            type: status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : "api_error",
            message,
            code,
          },
        }
      : { error: { message, type: status === 429 ? "rate_limit_error" : "gateway_error", code } };

  const send = (
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void => {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(raw),
      ...headers,
    });
    res.end(raw);
  };

  async function readBody(req: IncomingMessage): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > MAX_BODY) return null;
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cfg = opts.getConfig();
    const logDir = opts.logDir ?? cfg.log_dir ?? defaultLogDir();
    const url = (req.url ?? "/").split("?")[0] ?? "/";
    if (url === "/healthz") return send(res, 200, { ok: true });
    const route = ROUTES[url];
    const anthropicRoute = route === "messages";
    const key = authenticate(req.headers, cfg.keys);
    if (!key)
      return send(
        res,
        401,
        errBody(anthropicRoute, 401, "gateway_invalid_key", "missing or unknown API key"),
      );
    if (req.method === "GET" && url === "/v1/models") {
      const data = key.aliases.map((a) => ({
        id: a,
        object: "model",
        type: "model",
        created: 0,
        owned_by: "tiny-ai-gateway",
      }));
      return send(res, 200, { object: "list", data, has_more: false });
    }
    if (req.method !== "POST" || !route)
      return send(res, 404, errBody(false, 404, "gateway_not_found", `no route ${req.method} ${url}`));
    const started = now();
    const raw = await readBody(req);
    if (raw === null)
      return send(
        res,
        413,
        errBody(anthropicRoute, 413, "gateway_body_too_large", `body over ${MAX_BODY} bytes`),
      );
    let body: J;
    try {
      body = JSON.parse(raw.toString("utf8")) as J;
    } catch {
      return send(
        res,
        400,
        errBody(anthropicRoute, 400, "gateway_invalid_json", "the body is not valid JSON"),
      );
    }
    const aliasName = String(body.model ?? "");
    const alias = cfg.aliases[aliasName];
    const row: LogRow = {
      ts: new Date(started).toISOString(),
      key: key.name,
      alias: aliasName,
      upstream: null,
      model: null,
      status: 0,
      stream: Boolean(body.stream),
      ms: 0,
      ttfb_ms: null,
      in: null,
      out: null,
      cached: null,
      retries: 0,
      usd: null,
    };
    const finish = (status: number, extra: Partial<LogRow> = {}): void => {
      Object.assign(row, { status, ms: now() - started }, extra);
      if (row.in !== null && row.out !== null) {
        const p = cfg.prices[aliasName];
        if (p) row.usd = (row.in * p.in_per_m + row.out * p.out_per_m) / 1e6;
      }
      writeLog(logDir, row);
    };
    const fail = (
      status: number,
      code: string,
      message: string,
      headers: Record<string, string> = {},
    ): void => {
      finish(status, { error: code });
      send(res, status, errBody(anthropicRoute, status, code, message), headers);
    };
    if (!alias) return fail(404, "gateway_unknown_alias", `unknown model alias "${aliasName}"`);
    if (!key.aliases.includes(aliasName))
      return fail(403, "gateway_alias_not_allowed", `this key may not use "${aliasName}"`);
    const proto = cfg.upstreams.find((u) => u.name === alias.targets[0]?.upstream)?.protocol;
    if ((route === "messages") !== (proto === "anthropic"))
      return fail(
        400,
        "gateway_protocol_mismatch",
        `alias "${aliasName}" serves ${proto} routes, not ${url}`,
      );
    const maxTok = Number(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? 0) || 0;
    const est = Math.ceil(raw.length / 4) + maxTok;
    const scopes = (k: KeyCfg): _S[] => [
      { id: `key:${k.name}`, rpm: k.rpm, tpm: k.tpm, concurrency: k.concurrency },
      { id: `alias:${aliasName}`, rpm: alias.rpm, tpm: alias.tpm, concurrency: alias.concurrency },
    ];
    const first = limiter.admit(scopes(key), est);
    if (isRejection(first)) return rejected(res, first, anthropicRoute, fail);
    let tried = 0;
    let last = "";
    const ups = new Map(cfg.upstreams.map((u) => [u.name, u]));
    for (const t of prefer(order(alias, opts.rng), cooldowns)) {
      const u = ups.get(t.upstream);
      if (!u) continue;
      const adm = limiter.admit(
        [{ id: `up:${u.name}`, rpm: u.rpm, tpm: u.tpm, concurrency: u.concurrency }],
        est,
      );
      if (isRejection(adm)) {
        last = `upstream ${u.name} is at its ${adm.kind} limit`;
        row.retries++;
        continue;
      }
      tried++;
      const ac = new AbortController();
      const connect = setTimeout(() => ac.abort(), CONNECT_MS);
      const total = setTimeout(() => ac.abort(), TOTAL_MS);
      let r: Response;
      try {
        r = await doFetch(upstreamUrl(u, route), {
          method: "POST",
          headers: upstreamHeaders(u, req.headers),
          body: JSON.stringify({ ...body, model: t.model }),
          signal: ac.signal,
        });
      } catch (error) {
        clearTimeout(connect);
        clearTimeout(total);
        adm.release(null);
        cooldowns.fail(u.name, cfg.cooldown_seconds);
        row.retries++;
        last = `${u.name}: ${(error as Error).message}`;
        continue;
      }
      clearTimeout(connect);
      if (retryable(r.status)) {
        clearTimeout(total);
        await r.arrayBuffer().catch(() => null);
        adm.release(null);
        cooldowns.fail(u.name, cfg.cooldown_seconds);
        row.retries++;
        last = `${u.name} answered ${r.status}`;
        continue;
      }
      row.upstream = u.name;
      row.model = t.model;
      const head: Record<string, string> = { "x-gateway-upstream": u.name, "x-gateway-alias": aliasName };
      for (const h of ["content-type", "x-request-id", "request-id"]) {
        const v = r.headers.get(h);
        if (v) head[h] = v;
      }
      const tokens = empty();
      if (!row.stream || !r.body) {
        let buf: Buffer;
        try {
          buf = Buffer.from(await r.arrayBuffer());
        } catch (error) {
          clearTimeout(total);
          adm.release(null);
          cooldowns.fail(u.name, cfg.cooldown_seconds);
          row.retries++;
          last = `${u.name}: body read failed (${(error as Error).message})`;
          continue;
        }
        clearTimeout(total);
        try {
          absorb(tokens, JSON.parse(buf.toString("utf8")) as J);
        } catch {
          // not JSON: no usage
        }
        res.writeHead(r.status, { ...head, "content-length": buf.length });
        res.end(buf);
        adm.release(tokens.in !== null && tokens.out !== null ? tokens.in + tokens.out : null);
        first.release(tokens.in !== null && tokens.out !== null ? tokens.in + tokens.out : null);
        return finish(r.status, {
          in: tokens.in,
          out: tokens.out,
          cached: tokens.cached,
          ttfb_ms: now() - started,
        });
      }
      res.writeHead(r.status, { ...head, "cache-control": "no-cache" });
      const sniff = new UsageSniffer();
      let ttfb: number | null = null;
      try {
        const reader = r.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          ttfb ??= now() - started;
          res.write(value);
          sniff.push(value);
        }
      } catch {
        // mid-stream failure: never retried, the stream just ends
      }
      clearTimeout(total);
      res.end();
      const tk = sniff.tokens;
      adm.release(tk.in !== null && tk.out !== null ? tk.in + tk.out : null);
      first.release(tk.in !== null && tk.out !== null ? tk.in + tk.out : null);
      return finish(r.status, { in: tk.in, out: tk.out, cached: tk.cached, ttfb_ms: ttfb });
    }
    first.release(null);
    const wait = String(cooldowns.soonest(alias.targets.map((t) => t.upstream)));
    row.retries = Math.max(row.retries, tried);
    fail(
      503,
      "gateway_all_upstreams_failed",
      `every target for "${aliasName}" failed${last ? `; last: ${last}` : ""}`,
      { "retry-after": wait },
    );
  }

  function rejected(
    res: ServerResponse,
    r: Rejection,
    anthropic: boolean,
    fail: (s: number, c: string, m: string, h?: Record<string, string>) => void,
  ): void {
    void res;
    void anthropic;
    fail(429, "gateway_rate_limited", `${r.scope} is over its ${r.kind} limit; retry in ${r.retryAfter}s`, {
      "retry-after": String(r.retryAfter),
    });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: Error) => {
      if (!res.headersSent) send(res, 500, errBody(false, 500, "gateway_internal_error", error.message));
      else res.end();
    });
  });
}
