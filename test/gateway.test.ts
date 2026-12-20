import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "../src/auth.ts";
import { ConfigError, validate } from "../src/config.ts";
import { isRejection, Limiter } from "../src/limits.ts";
import { createGateway } from "../src/server.ts";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});
const listen = (s: Server): Promise<number> =>
  new Promise((r) => {
    s.listen(0, "127.0.0.1", () => {
      open.push(s);
      r((s.address() as AddressInfo).port);
    });
  });
const upstream = (h: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<number> =>
  listen(
    createServer((req, res) => {
      let b = "";
      req.on("data", (c) => {
        b += c;
      });
      req.on("end", () => h(req, b, res));
    }),
  );
const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const chat = {
  id: "c",
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: 6, completion_tokens: 4 },
};

const gateway = async (
  ups: { name: string; port: number; extra?: object }[],
  keyOpts: object = {},
  aliasOpts: object = {},
  strategy = "fallback",
) => {
  const logDir = mkdtempSync(join(tmpdir(), "tag-"));
  const cfg = validate({
    upstreams: ups.map((u) => ({
      name: u.name,
      protocol: "openai",
      base_url: `http://127.0.0.1:${u.port}/v1`,
      api_key: "UP-KEY",
      ...u.extra,
    })),
    aliases: {
      fast: { strategy, targets: ups.map((u) => ({ upstream: u.name, model: `m-${u.name}` })), ...aliasOpts },
      other: { strategy: "fallback", targets: [{ upstream: ups[0]?.name, model: "z" }] },
    },
    keys: [{ name: "alice", sha256: sha256("client-key"), aliases: ["fast"], ...keyOpts }],
    prices: { fast: { in_per_m: 1, out_per_m: 2 } },
  });
  const port = await listen(createGateway({ getConfig: () => cfg, logDir }));
  return { base: `http://127.0.0.1:${port}`, logDir };
};
const call = (base: string, key: string | null, body: object, path = "/v1/chat/completions") =>
  fetch(base + path, {
    method: "POST",
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const msg = (content = "hello secret prompt") => ({ model: "fast", messages: [{ role: "user", content }] });

describe("tiny-ai-gateway", () => {
  it("401 for an unknown key, 403 for a disallowed alias, client key never forwarded", async () => {
    let seenAuth = "";
    const up = await upstream((req, _b, res) => {
      seenAuth = String(req.headers.authorization);
      json(res, 200, chat);
    });
    const { base } = await gateway([{ name: "a", port: up }]);
    expect((await call(base, "wrong", msg())).status).toBe(401);
    expect((await call(base, null, msg())).status).toBe(401);
    const r = await call(base, "client-key", { ...msg(), model: "other" });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("gateway_alias_not_allowed");
    expect((await call(base, "client-key", msg())).status).toBe(200);
    expect(seenAuth).toBe("Bearer UP-KEY");
  });

  it("rpm limit returns 429 with Retry-After", async () => {
    const up = await upstream((_r, _b, res) => json(res, 200, chat));
    const { base } = await gateway([{ name: "a", port: up }], { rpm: 2 });
    expect((await call(base, "client-key", msg())).status).toBe(200);
    expect((await call(base, "client-key", msg())).status).toBe(200);
    const r = await call(base, "client-key", msg());
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("gateway_rate_limited");
  });

  it("falls back on 500 before the first byte, and the log has no prompt text", async () => {
    const bad = await upstream((_r, _b, res) => json(res, 500, { error: "boom" }));
    const good = await upstream((_r, _b, res) => json(res, 200, chat));
    const { base, logDir } = await gateway([
      { name: "a", port: bad },
      { name: "b", port: good },
    ]);
    const r = await call(base, "client-key", msg("TOP-SECRET-PROMPT"));
    expect(r.status).toBe(200);
    expect(r.headers.get("x-gateway-upstream")).toBe("b");
    const file = readdirSync(logDir)[0] as string;
    const log = readFileSync(join(logDir, file), "utf8");
    expect(log).not.toContain("TOP-SECRET-PROMPT");
    expect(JSON.parse(log.trim().split("\n")[0] as string)).toMatchObject({
      key: "alice",
      alias: "fast",
      upstream: "b",
      retries: 1,
      in: 6,
      out: 4,
    });
    expect(JSON.parse(log.trim().split("\n")[0] as string).usd).toBeCloseTo(0.000014, 8);
  });

  it("streams are byte-identical, and a Responses completed event arrives unchanged", async () => {
    const payload = `event: response.created\ndata: {"type":"response.created"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"message"}],"usage":{"input_tokens":8,"output_tokens":3}}}\n\n`;
    const up = await upstream((_r, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(payload.slice(0, 40));
      setTimeout(() => res.end(payload.slice(40)), 20);
    });
    const { base, logDir } = await gateway([{ name: "a", port: up }]);
    const r = await call(base, "client-key", { model: "fast", input: "hi", stream: true }, "/v1/responses");
    expect(await r.text()).toBe(payload);
    await new Promise((r2) => setTimeout(r2, 50));
    const row = JSON.parse(readFileSync(join(logDir, readdirSync(logDir)[0] as string), "utf8").trim()) as {
      in: number;
      out: number;
      stream: boolean;
    };
    expect(row).toMatchObject({ in: 8, out: 3, stream: true });
  });

  it("no retry once the first byte was sent", async () => {
    let hits = 0;
    const up = await upstream((_r, _b, res) => {
      hits++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"a":1}\n\n');
      setTimeout(() => res.destroy(), 20);
    });
    const alt = await upstream((_r, _b, res) => json(res, 200, chat));
    const { base } = await gateway([
      { name: "a", port: up },
      { name: "b", port: alt },
    ]);
    await call(base, "client-key", { ...msg(), stream: true })
      .then((r) => r.text())
      .catch(() => "");
    expect(hits).toBe(1);
  });

  it("limiter: all-or-nothing admission and TPM reconcile", () => {
    const t = 0;
    const l = new Limiter(() => t);
    const a = l.admit(
      [
        { id: "k", tpm: 1000 },
        { id: "u", concurrency: 1 },
      ],
      600,
    );
    expect(isRejection(a)).toBe(false);
    const b = l.admit(
      [
        { id: "k", tpm: 1000 },
        { id: "u", concurrency: 1 },
      ],
      100,
    );
    expect(isRejection(b) && b.kind).toBe("concurrency");
    if (!isRejection(a)) a.release(100);
    const c = l.admit([{ id: "k", tpm: 1000 }], 800);
    expect(isRejection(c)).toBe(false);
  });

  it("config errors name the JSON path and mixed protocols are refused", () => {
    expect(() =>
      validate({ upstreams: [{ name: "a", protocol: "openai", base_url: "x" }], aliases: {}, keys: [] }),
    ).toThrow(/\$\.upstreams\[0\]\.base_url/);
    try {
      validate({
        upstreams: [
          { name: "a", protocol: "openai", base_url: "http://x" },
          { name: "b", protocol: "anthropic", base_url: "http://y" },
        ],
        aliases: {
          m: {
            strategy: "fallback",
            targets: [
              { upstream: "a", model: "1" },
              { upstream: "b", model: "2" },
            ],
          },
        },
        keys: [{ name: "k", sha256: "0".repeat(64), aliases: ["m"] }],
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toContain("no protocol conversion");
    }
    expect(() =>
      validate(
        {
          upstreams: [{ name: "a", protocol: "openai", base_url: "http://x", api_key: "$NOPE_NOT_SET" }],
          aliases: {},
          keys: [],
        },
        {},
      ),
    ).toThrow(/NOPE_NOT_SET/);
  });
});
