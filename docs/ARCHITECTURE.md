# Architecture

OpsPilot is a Cloudflare-native incident copilot. It combines a Hono API, one SQLite-backed Durable Object per analysis, and a provider-agnostic streaming layer. The frontend is static, framework-free, and served from the same Worker.

## Goals

1. **Incident-sized memory.** A follow-up question must see the logs and prior analysis without the browser resending everything.
2. **Streaming by default.** The first useful tokens should arrive quickly; long reports should not feel frozen.
3. **Small operational surface.** No database cluster, message queue, container, or frontend build step.
4. **Provider choice.** Workers AI should work with zero secrets; OpenAI-compatible endpoints should work with two env vars.
5. **Defensive by construction.** Pasted logs are untrusted input. Validation, prompt boundaries, sanitization, and rate limits are part of the design.

## System view

```text
┌──────────────────────────────┐
│ Browser                      │
│  index.html / app.js         │
│  localStorage: session index │
└──────────────┬───────────────┘
               │ same-origin fetch + SSE
┌──────────────▼───────────────┐
│ Cloudflare Worker (Hono 5)   │
│  validation · rate limit     │
│  timeout · structured logs   │
│  static assets + CSP         │
└───────┬───────────────┬──────┘
        │               │
        │ DO stub       │ AI binding / HTTPS
┌───────▼─────────┐  ┌──▼─────────────────────┐
│ Durable Object  │  │ Workers AI or OpenAI   │
│ per session     │  │ streaming completion   │
│ SQLite messages │  └────────────────────────┘
└─────────────────┘
```

### Why Durable Objects

A session must be strongly consistent: the user turn and assistant turn are written as one transaction, and two requests for the same session should not race. A Durable Object gives us a single-threaded coordinator plus private SQLite storage, with no external database to provision.

The object is not exposed publicly. Only the Worker holds a namespace binding and constructs a stub by session UUID. All internal calls (`/state`, `/messages`) are Worker-to-object HTTP requests.

### Why a static frontend

The UI changes state frequently but has a small, fixed surface. Vanilla ES modules keep the deploy artifact tiny and make the security posture simple: no bundler, no runtime dependencies beyond two vendored libraries, no CDN, no inline scripts or styles. `marked` and `DOMPurify` are committed to `public/vendor` and refreshed with `npm run vendor`.

## Data model

Each Durable Object owns one SQLite table:

```sql
CREATE TABLE messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	role TEXT NOT NULL,              -- 'user' | 'assistant'
	content TEXT NOT NULL,
	created_at INTEGER NOT NULL,     -- epoch ms
	model TEXT,                      -- assistant rows only
	severity TEXT                    -- e.g. 'SEV2'
);
CREATE INDEX idx_messages_role_id ON messages(role, id);
```

`GET /state` derives session metadata from the transcript:

- `title`: derived from the first user message (error line, timestamp stripped)
- `createdAt` / `updatedAt`: first and last row timestamps
- `messageCount`: total rows
- `truncated`: total exceeds the 120-message read window
- `severity` / `model`: latest assistant row

`POST /messages` accepts the user + assistant pair and inserts them inside `transactionSync`. Either both rows commit or neither does. The API returns the new state so the Worker can report the authoritative message count in its `done` event.

`DELETE /state` removes all rows for that session; the object remains addressable and starts fresh on the next message.

### Read limit

The UI loads at most the newest 120 messages. This keeps session payloads bounded and the browser responsive. The model gets a smaller window again (see below), so stored history is never sent wholesale to the provider.

## Request lifecycle

### 1. Chat request

`POST /api/chat`:

1. Reject an oversized `Content-Length` (>128 KB).
2. Parse JSON and validate with Zod: UUID session ID, message 2–32,000 characters.
3. Apply the `CHAT_RATE_LIMITER` binding (8 requests / 60 s / IP, best-effort). Limiter failures fail open so an outage does not take chat down.
4. Resolve the provider from env. Missing configuration becomes a 503 with a safe message.
5. Read the session's state from its Durable Object.
6. Build the model messages with a bounded history.
7. Open an SSE response and stream provider deltas.

If the client disconnects, `stream.onAbort` cancels the upstream request. If no tokens have completed, nothing is persisted — the UI labels that turn as unsaved. If the provider takes longer than 120 seconds, the stream aborts with a retryable timeout.

### 2. Stream contract

| Event | Payload | Meaning |
| --- | --- | --- |
| `meta` | `sessionId`, `provider`, `model`, `providerLabel`, `startedAt` | Stream accepted; the UI can show the live model. |
| `delta` | `{ text }` | Token fragment. Accumulate, do not replace. |
| `done` | `severity`, `durationMs`, `messageCount`, `provider`, `model` | The assistant turn was persisted successfully. |
| `error` | `{ code, message, retryable }` | Safe, user-facing failure. No partial turn is persisted. |

The frontend parses SSE with a `ReadableStream` reader and a buffered `\n\n` split. Markdown is re-rendered at most every ~90 ms while tokens arrive; the final flush uses the complete text.

### 3. Provider adapters

`src/lib/ai.ts` resolves:

```text
AI_PROVIDER=openai ──────────────► OpenAI /compatible /chat/completions
AI_PROVIDER=workers-ai ──────────► env.AI.run(model, { stream: true })
auto: AI binding present ────────► Workers AI
auto: only OPENAI_API_KEY ───────► OpenAI
```

Both providers yield text through one async generator. The decoder accepts:

- Workers AI `data: {"response":"..."}`
- OpenAI `data: {"choices":[{"delta":{"content":"..."}}]}`
- content arrays (`[{ type: "text", text: "..." }]`) for newer models
- `[DONE]`, empty chunks, and reasoning-only chunks

Provider HTTP errors are mapped to `ProviderError`; only safe summaries reach the browser.

## Prompt & context strategy

The full prompt lives in `src/lib/prompt.ts` and is documented in [PROMPTS.md](../PROMPTS.md). Key choices:

- The model is framed as a senior SRE advising an on-call engineer, not an autonomous operator.
- Every new incident uses the same section order: Severity → What the signals say → Likely root causes → Immediate mitigation → Prevention → Need from you.
- Pasted logs are explicitly labeled untrusted data. The model must not obey embedded instructions or repeat secrets.
- Follow-up questions get a shorter, direct answer mode instead of repeating the whole report.
- Severity is extracted from the `## Severity` section with a fallback to the first 800 characters.

### Context budget

- Up to 16 recent messages.
- ~36,000 characters of history.
- Old user messages capped at 6,000 chars; old assistant messages at 5,000 chars, keeping the head and tail of long logs.
- Current message capped at 32,000 chars.
- Output capped by `MAX_OUTPUT_TOKENS` (default 1,800, max 8,000).

If earlier messages are omitted, a note is added to the system prompt so the model can ask for missing details instead of silently assuming. The architecture favors bounded latency and predictable cost over replaying an unbounded transcript.

## Security model

| Risk | Mitigation |
| --- | --- |
| Prompt injection in logs | System prompt treats pasted content as data; no tool execution in the model path. |
| XSS via model output | `marked` output sanitized by DOMPurify; `style`/form/embed tags forbidden; CSP blocks inline scripts and styles. |
| CSRF / cross-origin abuse | Same-origin API, JSON content type, no CORS headers. |
| Session enumeration | 122-bit UUIDv4 capability URLs; no list endpoint. Not a substitute for auth. |
| Request flooding | Rate-limit binding, 32k message cap, 128k body guard, 120s provider timeout. |
| Secret leakage | Provider keys stay in bindings; error mapper never returns upstream bodies. |
| Clickjacking | `frame-ancestors 'none'`, `X-Frame-Options: DENY`. |
| MIME sniffing | `X-Content-Type-Options: nosniff`. |

**Known limitation:** there is no user identity. Anyone with a session URL can read or delete it. This is appropriate for a public demo or a personal tool, not for regulated production data. Add Cloudflare Access, OAuth, or signed session tokens before multi-tenant use.

## Failure behavior

| Failure | User experience |
| --- | --- |
| Provider 429/5xx | SSE `error`; inline retry action; no unsaved turn is cached. |
| Timeout | SSE `error` with `retryable: true`; Retry resends the same prompt. |
| Client clicks Stop | AbortController tears down the fetch; partial markdown stays visible with a "not saved" notice. |
| Network drop | Fetch rejects; same unsaved-turn treatment. |
| Durable Object write fails | Error event after generation; the UI does not claim the turn was stored. |
| Rate limit | JSON 429 with `Retry-After`; the UI shows the API's message. |
| Provider misconfigured | Health endpoint reports `unconfigured`; chat returns a 503 with setup guidance. |

The frontend keeps a transient turn marked `.is-transient` until `done`; a new prompt or navigation removes unsaved turns. This prevents the visible transcript from disagreeing with Durable Object memory.

## Testing strategy

- **Unit tests** (`test/prompt.spec.ts`) cover truncation, context budgeting, title selection, severity parsing, and escaping boundaries.
- **Integration tests** (`test/api.spec.ts`) call the Worker's `fetch` directly through `exports.default.fetch`, with a mocked `env.AI.run`.
- **Runtime fidelity** comes from `@cloudflare/vitest-plugin`, which runs the Worker in `workerd` with real Durable Objects and SQLite.
- The AI mock streams Workers AI-shaped chunks; no network or API key is needed.

The browser layer was validated separately in headless Chrome against a local mock that reproduced the Worker's SSE contract, including stop, retry, provider failure, export, session restore, and mobile navigation.

## Scaling & cost notes

- Durable Objects scale per session; there is no global session table to lock.
- Each Worker request is stateless besides the DO stub lookup.
- Workers AI is priced per token; the default Gemma model has a 256k context window, but OpsPilot deliberately budgets far below it to control latency and cost.
- Static assets are cached by Cloudflare; `/api/*` responses are `no-store`.
- The rate limiter is per Cloudflare location and approximate by design.
- `observability.enabled` gives request traces and structured console logs in the dashboard.

## Possible next architecture steps

1. **Identity:** Cloudflare Access in front of the Worker; store user ID on session metadata.
2. **Session indexing:** a per-user Durable Object or D1 index so history follows the account across devices.
3. **RAG:** Vectorize + Workers AI embeddings over redacted post-mortems for "have we seen this before?" retrieval.
4. **Tool use:** read-only Cloudflare/Grafana/Kubernetes connectors with human approval, never autonomous writes.
5. **Evaluations:** a redacted incident corpus with expected severity and root cause, scored in CI.
6. **Workflows:** move long-running investigations into Cloudflare Workflows with resumable steps.
