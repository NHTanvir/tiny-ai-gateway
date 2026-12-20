import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LogRow {
  ts: string;
  key: string;
  alias: string;
  upstream: string | null;
  model: string | null;
  status: number;
  stream: boolean;
  ms: number;
  ttfb_ms: number | null;
  in: number | null;
  out: number | null;
  cached: number | null;
  retries: number;
  usd: number | null;
  error?: string;
}

export const defaultLogDir = (): string =>
  process.env.TAG_LOG_DIR ??
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "tiny-ai-gateway");

/** One JSON line per request in a daily file: names and numbers only, never prompt or response text. */
export function writeLog(dir: string, row: LogRow): void {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `usage-${row.ts.slice(0, 10)}.jsonl`), `${JSON.stringify(row)}\n`);
  } catch {
    // logging must never fail a request
  }
}
