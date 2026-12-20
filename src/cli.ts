import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { newKey } from "./auth.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { defaultLogDir } from "./log.ts";
import { readRows, report, sinceDate } from "./report.ts";
import { createGateway } from "./server.ts";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

const HELP = `tiny-ai-gateway: a small self-hosted AI gateway

  init [--config FILE]                 write an example gateway.json
  keygen [--name NAME]                 make a client key and print its hash for gateway.json (the key is shown once)
  check [--config FILE]                validate the config
  serve [--config FILE] [--watch] [--port N]
  usage [--since 7d|2026-12-01] [--by key|model|upstream] [--csv]

Exit codes: 0 ok, 2 usage error, 3 invalid config, 4 port in use. Default config: ./gateway.json or $TAG_CONFIG.`;

export async function run(argv: string[], io: Io, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let v: { values: Record<string, string | boolean | undefined>; positionals: string[] };
  try {
    v = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string" },
        watch: { type: "boolean" },
        port: { type: "string" },
        name: { type: "string" },
        since: { type: "string" },
        by: { type: "string" },
        csv: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`error: ${(error as Error).message}\n${HELP}`);
    return 2;
  }
  const cmd = v.positionals[0];
  if (!cmd || v.values.help) {
    io.out(HELP);
    return cmd || v.values.help ? 0 : 2;
  }
  const path = (v.values.config as string | undefined) ?? env.TAG_CONFIG ?? "gateway.json";
  if (cmd === "keygen") {
    const k = newKey();
    io.out(
      `key (give it to the client, it is not stored): ${k.key}\nsha256 for gateway.json:                      ${k.sha256}\nentry: { "name": "${(v.values.name as string | undefined) ?? "alice"}", "sha256": "${k.sha256}", "aliases": ["fast"], "rpm": 60 }`,
    );
    return 0;
  }
  if (cmd === "init") {
    if (existsSync(path)) {
      io.err(`error: ${path} already exists; not overwriting it`);
      return 2;
    }
    const example = join(dirname(new URL(import.meta.url).pathname), "..", "gateway.example.json");
    writeFileSync(path, existsSync(example) ? readFileSync(example, "utf8") : "{}\n");
    io.out(`wrote ${path}. Edit the upstreams and aliases, run keygen, then: tiny-ai-gateway check`);
    return 0;
  }
  if (cmd === "usage") {
    const rows = readRows(
      env.TAG_LOG_DIR ?? defaultLogDir(),
      sinceDate(v.values.since as string | undefined),
    );
    const by = ((v.values.by as string | undefined) ?? "key") as "key" | "model" | "upstream";
    if (!["key", "model", "upstream"].includes(by)) {
      io.err("error: --by must be key, model or upstream");
      return 2;
    }
    io.out(rows.length ? report(rows, by, Boolean(v.values.csv)) : "no usage logged yet");
    return 0;
  }
  let cfg: Config;
  try {
    cfg = loadConfig(path, env);
  } catch (error) {
    io.err(`error: ${error instanceof ConfigError ? error.message : String(error)}`);
    return 3;
  }
  if (cmd === "check") {
    io.out(
      `${path}: ok (${cfg.upstreams.length} upstream(s), ${Object.keys(cfg.aliases).length} alias(es), ${cfg.keys.length} key(s))`,
    );
    return 0;
  }
  if (cmd === "serve") {
    let current = cfg;
    const [host, portText] = cfg.listen.split(":");
    const port = v.values.port ? Number(v.values.port) : Number(portText);
    if (v.values.watch) {
      let timer: NodeJS.Timeout | undefined;
      watch(path, () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          try {
            current = loadConfig(path, env);
            io.err("config reloaded");
          } catch (error) {
            io.err(`config reload rejected, keeping the previous one:\n${(error as Error).message}`);
          }
        }, 150);
      });
    }
    const server = createGateway({ getConfig: () => current });
    return new Promise<number>((resolve) => {
      server.once("error", (e: NodeJS.ErrnoException) => {
        io.err(
          e.code === "EADDRINUSE"
            ? `error: port ${port} is in use; change "listen" or pass --port`
            : `error: ${e.message}`,
        );
        resolve(4);
      });
      server.listen(port, host, () =>
        io.out(
          `tiny-ai-gateway on http://${host}:${port}  (${cfg.keys.length} key(s), ${Object.keys(cfg.aliases).length} alias(es)${v.values.watch ? ", watching config" : ""})`,
        ),
      );
      process.once("SIGINT", () => {
        server.close();
        resolve(0);
      });
    });
  }
  io.err(`error: unknown command "${cmd}"\n${HELP}`);
  return 2;
}
