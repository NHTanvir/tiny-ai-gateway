export interface SseEvent {
  event?: string;
  data: string;
}

/** Server-sent events from any chunking of the byte stream: a split in the middle of a line or an event changes nothing. */
export async function* parseSse(
  body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent> {
  const dec = new TextDecoder();
  let buf = "";
  const emit = function* (): Generator<SseEvent> {
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buf);
      if (!m) return;
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      let event: string | undefined;
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length || event) yield { event, data: data.join("\n") };
    }
  };
  const iter = body instanceof ReadableStream ? streamIter(body) : body;
  for await (const chunk of iter) {
    buf += dec.decode(chunk, { stream: true });
    yield* emit();
  }
  buf += dec.decode();
  if (buf.trim()) buf += "\n\n";
  yield* emit();
}

async function* streamIter(s: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const r = s.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) return;
    yield value;
  }
}

export const frame = (data: unknown, event?: string): string =>
  `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
