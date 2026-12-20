import { existsSync, readFileSync } from "node:fs";

export interface Limits {
  rpm?: number;
  tpm?: number;
  concurrency?: number;
}
export interface UpstreamCfg extends Limits {
  name: string;
  protocol: "openai" | "anthropic";
  base_url: string;
  api_key?: string;
}
export interface TargetCfg {
  upstream: string;
  model: string;
  weight?: number;
}
export interface AliasCfg extends Limits {
  strategy: "fallback" | "weighted";
  targets: TargetCfg[];
}
export interface KeyCfg extends Limits {
  name: string;
  sha256: string;
  aliases: string[];
}
export interface Config {
  listen: string;
  cooldown_seconds: number;
  log_dir?: string;
  upstreams: UpstreamCfg[];
  aliases: Record<string, AliasCfg>;
  keys: KeyCfg[];
  prices: Record<string, { in_per_m: number; out_per_m: number }>;
}

export class ConfigError extends Error {}

type J = Record<string, unknown>;

/** `$NAME` or `${NAME}` become the environment value; a missing variable is reported at its JSON path. */
function substitute(v: unknown, path: string, env: NodeJS.ProcessEnv, errs: string[]): unknown {
  if (typeof v === "string") {
    return v.replace(/\$\{(\w+)\}|^\$(\w+)$/g, (_m, a: string | undefined, b: string | undefined) => {
      const name = (a ?? b) as string;
      const val = env[name];
      if (val === undefined) {
        errs.push(`${path}: environment variable ${name} is not set`);
        return "";
      }
      return val;
    });
  }
  if (Array.isArray(v)) return v.map((x, i) => substitute(x, `${path}[${i}]`, env, errs));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as J).map(([k, x]) => [k, substitute(x, `${path}.${k}`, env, errs)]),
    );
  return v;
}

const limits = (o: J, path: string, errs: string[]): void => {
  for (const k of ["rpm", "tpm", "concurrency"])
    if (o[k] !== undefined && !(typeof o[k] === "number" && (o[k] as number) > 0))
      errs.push(`${path}.${k}: must be a positive number`);
};

export function validate(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const errs: string[] = [];
  const o = substitute(raw, "$", env, errs) as J;
  if (typeof o !== "object" || o === null || Array.isArray(o))
    throw new ConfigError("$: the config must be a JSON object");
  const listen = typeof o.listen === "string" ? o.listen : "127.0.0.1:8787";
  if (!/^[\w.-]+:\d+$/.test(listen)) errs.push("$.listen: must look like 127.0.0.1:8787");
  const ups = (Array.isArray(o.upstreams) ? o.upstreams : []) as J[];
  if (!ups.length) errs.push("$.upstreams: at least one upstream is required");
  const names = new Map<string, "openai" | "anthropic">();
  ups.forEach((u, i) => {
    const p = `$.upstreams[${i}]`;
    if (typeof u.name !== "string" || !u.name) errs.push(`${p}.name: required`);
    else if (names.has(u.name)) errs.push(`${p}.name: "${u.name}" is used twice`);
    if (u.protocol !== "openai" && u.protocol !== "anthropic")
      errs.push(`${p}.protocol: must be "openai" or "anthropic"`);
    else if (typeof u.name === "string") names.set(u.name, u.protocol);
    if (typeof u.base_url !== "string" || !/^https?:\/\//.test(u.base_url))
      errs.push(`${p}.base_url: must be an http(s) URL`);
    limits(u, p, errs);
  });
  const aliases = (o.aliases ?? {}) as Record<string, J>;
  if (!Object.keys(aliases).length) errs.push("$.aliases: at least one alias is required");
  for (const [name, a] of Object.entries(aliases)) {
    const p = `$.aliases.${name}`;
    if (a.strategy !== "fallback" && a.strategy !== "weighted")
      errs.push(`${p}.strategy: must be "fallback" or "weighted"`);
    const targets = (Array.isArray(a.targets) ? a.targets : []) as J[];
    if (!targets.length) errs.push(`${p}.targets: at least one target is required`);
    const protos = new Set<string>();
    targets.forEach((t, i) => {
      const proto = names.get(String(t.upstream));
      if (!proto) errs.push(`${p}.targets[${i}].upstream: "${String(t.upstream)}" is not a defined upstream`);
      else protos.add(proto);
      if (typeof t.model !== "string" || !t.model) errs.push(`${p}.targets[${i}].model: required`);
    });
    if (protos.size > 1)
      errs.push(
        `${p}: targets mix openai and anthropic upstreams; there is no protocol conversion, so split it into two aliases`,
      );
    limits(a, p, errs);
  }
  const keys = (Array.isArray(o.keys) ? o.keys : []) as J[];
  const kn = new Set<string>();
  keys.forEach((k, i) => {
    const p = `$.keys[${i}]`;
    if (typeof k.name !== "string" || !k.name) errs.push(`${p}.name: required`);
    else if (kn.has(k.name)) errs.push(`${p}.name: "${k.name}" is used twice`);
    else kn.add(k.name);
    if (typeof k.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(k.sha256))
      errs.push(`${p}.sha256: must be 64 hex characters (run: tiny-ai-gateway keygen)`);
    const al = Array.isArray(k.aliases) ? (k.aliases as unknown[]) : [];
    for (const a of al)
      if (!aliases[String(a)]) errs.push(`${p}.aliases: "${String(a)}" is not a defined alias`);
    limits(k, p, errs);
  });
  if (!keys.length) errs.push("$.keys: at least one client key is required");
  if (errs.length) throw new ConfigError(errs.join("\n"));
  return {
    listen,
    cooldown_seconds: typeof o.cooldown_seconds === "number" ? o.cooldown_seconds : 30,
    log_dir: typeof o.log_dir === "string" ? o.log_dir : undefined,
    upstreams: ups as unknown as UpstreamCfg[],
    aliases: aliases as unknown as Record<string, AliasCfg>,
    keys: keys as unknown as KeyCfg[],
    prices: (o.prices ?? {}) as Config["prices"],
  };
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Config {
  if (!existsSync(path)) throw new ConfigError(`${path} not found. Run: tiny-ai-gateway init`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON (${(error as Error).message})`);
  }
  try {
    return validate(raw, env);
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(`${path}:\n${error.message}`);
    throw error;
  }
}
