type J = Record<string, unknown>;

export interface Tokens {
  in: number | null;
  out: number | null;
  cached: number | null;
}

const n = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** Folds one JSON object (a body, or one SSE event) into the running token counts: OpenAI chat and Responses, Anthropic. */
export function absorb(t: Tokens, o: J): void {
  const u = (o.usage ?? (o.message as J | undefined)?.usage ?? (o.response as J | undefined)?.usage) as
    | J
    | undefined;
  if (!u) return;
  const inT = n(u.prompt_tokens) ?? n(u.input_tokens);
  const outT = n(u.completion_tokens) ?? n(u.output_tokens);
  if (inT !== null) t.in = inT;
  if (outT !== null && (outT > 0 || t.out === null)) t.out = outT;
  const cached =
    n((u.prompt_tokens_details as J | undefined)?.cached_tokens) ??
    n((u.input_tokens_details as J | undefined)?.cached_tokens) ??
    n(u.cache_read_input_tokens);
  if (cached !== null) t.cached = cached;
}

export const empty = (): Tokens => ({ in: null, out: null, cached: null });

/** Reads usage from a side copy of the stream. It only looks; the bytes sent to the client are never touched. */
export class UsageSniffer {
  tokens = empty();
  private buf = "";
  private dec = new TextDecoder();
  push(chunk: Uint8Array): void {
    this.buf += this.dec.decode(chunk, { stream: true });
    for (;;) {
      const m = /\r?\n\r?\n/.exec(this.buf);
      if (!m) break;
      const block = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      for (const line of block.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim();
        if (!d || d === "[DONE]") continue;
        try {
          absorb(this.tokens, JSON.parse(d) as J);
        } catch {
          // not JSON: ignore
        }
      }
    }
    if (this.buf.length > 4_000_000) this.buf = "";
  }
}
