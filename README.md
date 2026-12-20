# tiny-ai-gateway: a self-hosted AI gateway with per-key limits, fallback and usage logs in one small process

```
npx tiny-ai-gateway init                 # writes gateway.json (upstreams, aliases, keys, limits, prices)
npx tiny-ai-gateway keygen --name alice  # prints a client key once, and the sha256 to put in gateway.json
export OPENAI_API_KEY=...                # secrets come from $ENV references in gateway.json
npx tiny-ai-gateway check && npx tiny-ai-gateway serve --watch
curl http://127.0.0.1:8787/v1/chat/completions -H "Authorization: Bearer <client key>" -d '{"model":"fast","messages":[...]}'
npx tiny-ai-gateway usage --since 7d --by key
```

- **Limits in v0.1:** RPM, TPM and concurrency at three levels (client key, model alias, upstream). Over-limit gives 429 with `Retry-After` (`gateway_rate_limited`). TPM reserves an estimate (bytes/4 of the body plus `max_tokens`) at admit and reconciles with the real usage when the answer ends.
- **Streams are piped, not rebuilt.** SSE bytes go to the client as they arrive; usage is read from a side copy (OpenAI chat and Responses, Anthropic Messages). `response.completed` reaches the client unchanged.
- **Config as code.** One `gateway.json` with `$ENV` / `${ENV}` substitution; client keys are stored only as SHA-256 hashes; `check` names the JSON path of each problem; `--watch` reloads on change and keeps the old config when the new one is invalid.
- **Fallback with safe retries.** Ordered or weighted targets per alias; the next target is tried on connect error, 429 or 5xx only before the first byte reaches the client, never mid-stream; failed upstreams cool down for `cooldown_seconds`. All targets down gives 503 `gateway_all_upstreams_failed` with `Retry-After`.
- **No protocol conversion:** OpenAI-shape routes (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`) go to `openai` upstreams and `/v1/messages` to `anthropic` upstreams; an alias that mixes them is a config error. Gateway errors carry a `gateway_*` code.
- **Safe defaults:** binds 127.0.0.1; 20 MB body cap; 10 s connect and 600 s total upstream timeouts; only allowlisted headers are forwarded and the client's key is never sent upstream; the JSONL usage log (daily files, `usage` report) holds names and numbers, never prompt or response text.

Exit codes: 0 ok, 2 usage, 3 invalid config, 4 port in use. A `Dockerfile` is included (mount `/config` and `/data`).

## Limits

- Limits are per process (no Redis, no multi-node sharing); there is no web console, user accounts, billing, or image/audio/realtime endpoints.
- Not run against real OpenAI or Anthropic endpoints; checked with local fake upstreams only.
- Streaming chat usage is only reported by upstreams that send it (OpenAI needs `stream_options.include_usage` from the client); otherwise tokens are logged as null and the TPM estimate stands.

MIT licensed.
