import type { AliasCfg, TargetCfg } from "./config.ts";

/** Ordered targets for an alias. `fallback` keeps file order; `weighted` draws the first by weight, the rest likewise. */
export function order(alias: AliasCfg, rng: () => number = Math.random): TargetCfg[] {
  if (alias.strategy === "fallback") return [...alias.targets];
  const pool = [...alias.targets];
  const out: TargetCfg[] = [];
  while (pool.length) {
    const total = pool.reduce((s, t) => s + (t.weight ?? 1), 0);
    let r = rng() * total;
    let i = 0;
    for (; i < pool.length - 1; i++) {
      r -= pool[i]?.weight ?? 1;
      if (r < 0) break;
    }
    out.push(pool.splice(i, 1)[0] as TargetCfg);
  }
  return out;
}

export class Cooldowns {
  private until = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}
  fail(upstream: string, seconds: number): void {
    this.until.set(upstream, this.now() + seconds * 1000);
  }
  cooling(upstream: string): boolean {
    return (this.until.get(upstream) ?? 0) > this.now();
  }
  /** Seconds until the soonest of these upstreams is usable again. */
  soonest(upstreams: string[]): number {
    const waits = upstreams.map((u) => Math.max(0, (this.until.get(u) ?? 0) - this.now()));
    return Math.max(1, Math.ceil(Math.min(...(waits.length ? waits : [1000])) / 1000));
  }
}

/** Targets not cooling down first, then the cooling ones: a request still goes somewhere when everything is down. */
export const prefer = (targets: TargetCfg[], cd: Cooldowns): TargetCfg[] => [
  ...targets.filter((t) => !cd.cooling(t.upstream)),
  ...targets.filter((t) => cd.cooling(t.upstream)),
];
