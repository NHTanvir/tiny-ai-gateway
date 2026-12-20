import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogRow } from "./log.ts";

export function sinceDate(v: string | undefined, now = Date.now()): string {
  if (!v) return "0000-00-00";
  const m = /^(\d+)d$/.exec(v);
  return m ? new Date(now - Number(m[1]) * 86400000).toISOString().slice(0, 10) : v;
}

export function readRows(dir: string, since: string): LogRow[] {
  if (!existsSync(dir)) return [];
  const rows: LogRow[] = [];
  for (const f of readdirSync(dir)
    .filter((x) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(x))
    .sort()) {
    if (f.slice(6, 16) < since) continue;
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as LogRow);
      } catch {
        // skip a damaged line
      }
    }
  }
  return rows;
}

export function report(rows: LogRow[], by: "key" | "model" | "upstream", csv: boolean): string {
  const g = new Map<
    string,
    { n: number; err: number; inT: number; outT: number; usd: number; ms: number[] }
  >();
  for (const r of rows) {
    const k = String((by === "upstream" ? r.upstream : by === "model" ? r.model : r.key) ?? "-");
    const x = g.get(k) ?? { n: 0, err: 0, inT: 0, outT: 0, usd: 0, ms: [] };
    x.n++;
    if (r.status >= 400) x.err++;
    x.inT += r.in ?? 0;
    x.outT += r.out ?? 0;
    x.usd += r.usd ?? 0;
    x.ms.push(r.ms);
    g.set(k, x);
  }
  const head = [by, "requests", "errors", "in_tokens", "out_tokens", "usd", "p50_ms"];
  const body = [...g.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .map(([k, x]) =>
      [
        k,
        x.n,
        x.err,
        x.inT,
        x.outT,
        x.usd.toFixed(4),
        x.ms.sort((a, b) => a - b)[Math.floor(x.ms.length / 2)] ?? 0,
      ].map(String),
    );
  if (csv) return [head, ...body].map((r) => r.join(",")).join("\n");
  const w = head.map((h, i) => Math.max(h.length, ...body.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]): string =>
    r.map((c, i) => (i === 0 ? c.padEnd(w[i] ?? 0) : c.padStart(w[i] ?? 0))).join("  ");
  return [line(head), ...body.map(line)].join("\n");
}
