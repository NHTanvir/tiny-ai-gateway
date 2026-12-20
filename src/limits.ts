export interface Scope {
  id: string;
  rpm?: number;
  tpm?: number;
  concurrency?: number;
}

class Bucket {
  level: number;
  last: number;
  constructor(
    public capacity: number,
    now: number,
  ) {
    this.level = capacity;
    this.last = now;
  }
  private refill(now: number): void {
    this.level = Math.min(this.capacity, this.level + ((now - this.last) / 60000) * this.capacity);
    this.last = now;
  }
  /** Take n if there is room. Otherwise the seconds until there will be. */
  take(n: number, now: number): number {
    this.refill(now);
    if (this.level >= n) {
      this.level -= n;
      return 0;
    }
    return Math.ceil(((Math.min(n, this.capacity) - this.level) / this.capacity) * 60);
  }
  give(n: number, now: number): void {
    this.refill(now);
    this.level = Math.min(this.capacity, this.level + n);
  }
  adjust(delta: number, now: number): void {
    this.refill(now);
    this.level = Math.max(-this.capacity, Math.min(this.capacity, this.level - delta));
  }
}

export interface Rejection {
  scope: string;
  kind: "rpm" | "tpm" | "concurrency";
  retryAfter: number;
}
export interface Admission {
  /** Frees the concurrency slots and reconciles the token estimate with what was really used (null keeps the estimate). */
  release: (actualTokens: number | null) => void;
}

/** Per-process limits at any number of scopes (client key, alias, upstream). Admission is all-or-nothing. */
export class Limiter {
  private rpm = new Map<string, Bucket>();
  private tpm = new Map<string, Bucket>();
  private active = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}

  private bucket(map: Map<string, Bucket>, id: string, cap: number | undefined): Bucket | null {
    if (!cap) return null;
    const b = map.get(id);
    if (b && b.capacity === cap) return b;
    const nb = new Bucket(cap, this.now());
    map.set(id, nb);
    return nb;
  }

  admit(scopes: Scope[], estTokens: number): Admission | Rejection {
    const t = this.now();
    const done: (() => void)[] = [];
    const undo = (): void => {
      for (const d of done.reverse()) d();
    };
    for (const s of scopes) {
      const r = this.bucket(this.rpm, s.id, s.rpm);
      if (r) {
        const wait = r.take(1, t);
        if (wait) {
          undo();
          return { scope: s.id, kind: "rpm", retryAfter: wait };
        }
        done.push(() => r.give(1, t));
      }
      const k = this.bucket(this.tpm, s.id, s.tpm);
      if (k) {
        const wait = k.take(Math.min(estTokens, k.capacity), t);
        if (wait) {
          undo();
          return { scope: s.id, kind: "tpm", retryAfter: wait };
        }
        done.push(() => k.give(Math.min(estTokens, k.capacity), t));
      }
      if (s.concurrency) {
        const n = this.active.get(s.id) ?? 0;
        if (n >= s.concurrency) {
          undo();
          return { scope: s.id, kind: "concurrency", retryAfter: 1 };
        }
        this.active.set(s.id, n + 1);
        done.push(() => this.active.set(s.id, Math.max(0, (this.active.get(s.id) ?? 1) - 1)));
      }
    }
    let released = false;
    return {
      release: (actual: number | null): void => {
        if (released) return;
        released = true;
        const now = this.now();
        for (const s of scopes) {
          if (s.concurrency) this.active.set(s.id, Math.max(0, (this.active.get(s.id) ?? 1) - 1));
          const k = s.tpm ? this.tpm.get(s.id) : undefined;
          if (k && actual !== null) k.adjust(actual - Math.min(estTokens, k.capacity), now);
        }
      },
    };
  }
}

export const isRejection = (x: Admission | Rejection): x is Rejection => "retryAfter" in x;
