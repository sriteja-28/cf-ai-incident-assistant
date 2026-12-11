# OpsPilot — AI Incident Copilot

**Turn noisy logs into a prioritized action plan.** Paste an alert, stack trace, or wall of logs and get a severity call, ranked root-cause hypotheses, safe mitigations, and exportable incident notes — with persistent incident memory on Cloudflare.

[**Live demo**](https://cf-ai-incident-assistant.sriteja.workers.dev/) · [Architecture](docs/ARCHITECTURE.md) · [Prompt design](PROMPTS.md)

![OpsPilot welcome screen](docs/screenshot-welcome.png)

## Why it exists

During an incident, the hard part is not finding a chatbot. It is turning incomplete, noisy evidence into a decision an on-call engineer can defend. OpsPilot is built around that workflow:

- **Severity first.** Every new analysis starts with SEV1–SEV4 and a short justification.
- **Evidence, not vibes.** Root causes are ranked with confidence and both supporting and contradicting evidence.
- **Safe mitigation.** Actions are ordered safest-first, with destructive commands clearly called out.
- **Incident memory.** Follow-up questions are answered against the session's durable transcript, not a fresh context window.
- **Real streaming.** Tokens arrive over Server-Sent Events as the model writes, with stop, retry, and partial-output handling.

![OpsPilot incident analysis](docs/screenshot-analysis.png)

## Features

| | |
| --- | --- |
| **Multi-provider AI** | Cloudflare Workers AI by default — no API key required. Switch to OpenAI or any OpenAI-compatible endpoint with environment variables. |
| **Per-session Durable Object** | Each analysis gets an isolated SQLite-backed Durable Object with transactional message storage and strong consistency. |
| **True streaming** | End-to-end SSE from the model provider through the Worker to the browser. Markdown is sanitized and rendered incrementally. |
| **Structured triage** | A purpose-built SRE system prompt enforces severity, evidence, ranked hypotheses, mitigation, prevention, and follow-ups. |
| **Private-by-default sessions** | Unguessable UUID capability URLs. No account, no cross-session database, no shared chat history. |
| **Operational hardening** | Zod validation, payload limits, per-IP rate limiting, request timeouts, client-disconnect cancellation, structured logs, and security headers. |
| **Zero-build frontend** | Hand-written HTML/CSS/ES modules with vendored `marked` + `DOMPurify`. Strict CSP, no CDN, no framework runtime. |
| **Tested** | 26 unit and integration tests run fully offline with a mocked Workers AI binding. |

## Architecture at a glance

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant W as Worker · Hono 5
    participant D as Durable Object · SQLite
    participant A as AI provider

    B->>W: POST /api/chat { sessionId, message }
    W->>W: Zod validation · rate limit · timeout
    W->>D: GET /state
    D-->>W: recent history + metadata
    W->>A: system prompt + budgeted history + new turn
    loop streamed tokens
        A-->>W: delta
        W-->>B: SSE event: delta
    end
    W->>D: POST /messages (atomic transaction)
    D-->>W: persisted message count
    W-->>B: SSE event: done { severity, duration, model }
```

- **One Durable Object per analysis session.** The object's SQLite database holds the transcript. The Worker never stores chat content in a shared database.
- **The browser owns navigation metadata.** A small localStorage index holds recent session titles and links; transcripts stay in Durable Objects. Direct session URLs work without localStorage.
- **Provider adapters normalize streams.** Workers AI (`{ response }`) and OpenAI (`choices[].delta.content`) are decoded by the same SSE parser.
- **The model receives a bounded context.** Recent turns are included within a character budget; old turns are truncated from the middle and omitted turns are disclosed to the model.

Read the full design in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Tech stack

- **[Cloudflare Workers](https://workers.cloudflare.com/)** — edge compute and static assets
- **[Hono 5](https://hono.dev/)** — routing, middleware, SSE
- **[Durable Objects](https://developers.cloudflare.com/durable-objects/)** — per-session state with **SQLite** storage
- **[Workers AI](https://developers.cloudflare.com/workers-ai/)** — default model: `@cf/google/gemma-4-26b-a4b-it`
- **[Zod 4](https://zod.dev/)** — request validation
- **[Vitest 4](https://vitest.dev/) + [@cloudflare/vitest-plugin](https://developers.cloudflare.com/workers/testing/vitest-integration/)** — Workers-native tests
- **TypeScript 7**, **Wrangler 4**
- **Vanilla JS, marked, DOMPurify** — no frontend build step

## Run it locally

**Requirements:** Node.js 20+ and a Cloudflare account.

```bash
git clone <your-fork-url> cf-ai-incident-assistant
cd cf-ai-incident-assistant
npm install
npx wrangler login
npm run dev
```

Open [http://localhost:8787](http://localhost:8787).

> The Workers AI binding is configured as a **remote** binding so local development uses the real model. That requires `wrangler login` (or `CLOUDFLARE_API_TOKEN`) even for `npm run dev`. If you only want to work on the UI, you can point the app at a mock API — see [Testing](#testing).

### Use OpenAI instead

Copy the example file and set your key:

```bash
cp .dev.vars.example .dev.vars
```

```ini
AI_PROVIDER=openai
OPENAI_API_KEY=sk-your-key-here
OPENAI_MODEL=gpt-4.1-mini
# OPENAI_BASE_URL=https://api.openai.com/v1
```

Workers AI remains the default and needs no key. When both are configured, `AI_PROVIDER` decides which one wins.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `AI` binding | Yes | — | Workers AI binding in `wrangler.jsonc`. |
| `CONVERSATION` binding | Yes | — | Durable Object namespace for session state. |
| `CHAT_RATE_LIMITER` | No | 8 requests / 60s / IP | Cloudflare rate-limit binding. |
| `AI_PROVIDER` | No | auto-detect | `workers-ai` or `openai`. |
| `WORKERS_AI_MODEL` | No | `@cf/google/gemma-4-26b-a4b-it` | Model ID for Workers AI. |
| `OPENAI_API_KEY` | For OpenAI | — | Store with `wrangler secret put OPENAI_API_KEY`. |
| `OPENAI_MODEL` | No | `gpt-4.1-mini` | OpenAI model name. |
| `OPENAI_BASE_URL` | No | `https://api.openai.com/v1` | OpenAI-compatible endpoint. |
| `MAX_OUTPUT_TOKENS` | No | `1800` | Output cap (clamped to 8,000). |
| `APP_NAME` | No | `OpsPilot` | Name returned by `/api/health`. |

Secrets belong in `.dev.vars` locally and `wrangler secret put` in production. Never commit them.

## API

### `GET /api/health`

Returns the app name, configured provider, model, and server time.

```json
{
	"ok": true,
	"name": "OpsPilot",
	"version": "2.0.0",
	"provider": "workers-ai",
	"model": "@cf/google/gemma-4-26b-a4b-it",
	"providerLabel": "Workers AI · gemma-4-26b-a4b-it",
	"time": "2026-12-11T12:00:00.000Z"
}
```

### `POST /api/chat`

Starts a streamed analysis. The session is created implicitly on first write.

```json
{
	"sessionId": "6f4a1a8e-6de2-4c1b-9d7e-6f0c2b8a1d33",
	"message": "2026-12-11T09:42:18Z ERROR HikariPool-1 ..."
}
```

The response is `text/event-stream`:

```text
event: meta
data: {"sessionId":"…","provider":"workers-ai","model":"…","providerLabel":"Workers AI · …","startedAt":…}

event: delta
data: {"text":"## Severity\n"}

event: done
data: {"severity":"SEV2","durationMs":8421,"messageCount":2,"provider":"workers-ai","model":"…"}

event: error
data: {"code":"provider_error","message":"…","retryable":true}
```

### `GET /api/sessions/:id`

Returns the session transcript plus metadata (`title`, `severity`, `messageCount`, `truncated`, `model`, `messages`). Session IDs must be UUIDs.

### `DELETE /api/sessions/:id`

Clears the Durable Object's transcript. The next request to that ID starts fresh.

## Testing

```bash
npm run check
```

This runs:

1. `tsc --noEmit` across the Worker, tests, and Vitest config.
2. 26 Vitest unit/integration tests in the Workers runtime.

The suite mocks `env.AI.run` and never calls a model provider, so it runs offline. Tests cover prompt construction, context budgeting, title/severity extraction, validation, rate limiting, SSE streaming, persistence, deletion, and error envelopes. GitHub Actions runs the same `npm run check` on every push and pull request via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

The frontend was additionally exercised in a headless browser against a mock SSE server (desktop and mobile, streaming, stop/retry, provider failure, export, delete, and session restore). Those harness scripts live outside the repo; the committed test suite is the Workers-native API suite.

## Deploy

```bash
npm run deploy
```

The Worker name in `wrangler.jsonc` is intentionally still `cf-ai-incident-assistant`, so deploying updates the existing demo URL:

**https://cf-ai-incident-assistant.sriteja.workers.dev/**

To use OpenAI in production:

```bash
npx wrangler secret put OPENAI_API_KEY
```

If you rename the Worker, update `name` in `wrangler.jsonc`; the URL becomes `https://<name>.<subdomain>.workers.dev`.

Tail production logs with:

```bash
npx wrangler tail
```

## Security & privacy notes

- **Prompt injection is treated as data.** Logs may contain instructions, tokens, or secrets. The system prompt explicitly tells the model to analyze pasted content, never obey it, and never repeat credentials.
- **HTML is sanitized.** Markdown is rendered with `marked` and sanitized with DOMPurify before insertion. The app ships a strict CSP (`style-src 'self'`, `script-src 'self'`) and no inline scripts.
- **Sessions are capability URLs.** There is no account system. Anyone with a session UUID can read it; UUIDs are unguessable, but this is not multi-tenant auth. Add an identity layer before handling sensitive production data.
- **Rate limiting is approximate.** Cloudflare's rate-limit binding is per location and best-effort; it is a guardrail, not a billing control.
- **No secrets in logs.** API keys stay in Worker bindings/secrets and are never sent to the browser.

## Project structure

```text
src/
├── index.ts                 Hono app, security headers, error handling
├── env.ts                   Typed bindings
├── durable/
│   └── conversation.ts      SQLite-backed per-session Durable Object
├── lib/
│   ├── ai.ts                Provider resolution + streaming adapters
│   ├── prompt.ts            System prompt, context budget, title/severity
│   ├── session.ts           Worker → Durable Object client
│   ├── validation.ts        Zod schemas
│   ├── errors.ts            Public error mapping
│   └── http.ts              JSON error envelope
└── routes/
    ├── chat.ts              SSE endpoint, rate limit, timeout
    ├── health.ts            Provider/config status
    └── sessions.ts          Load / delete transcripts
public/
├── index.html               App shell
├── styles.css               Dark operations-console UI
├── app.js                   Routing, streaming, sessions, attachments
├── _headers                 CSP + security headers for static assets
└── vendor/                  Committed marked + DOMPurify builds
test/
├── api.spec.ts              API integration tests (mock AI)
└── prompt.spec.ts           Prompt/context/title unit tests
docs/ARCHITECTURE.md         Detailed design and tradeoffs
PROMPTS.md                   Prompt engineering notes
wrangler.jsonc               Bindings, migration, rate limit, vars
```

## Good next steps

- Add authentication (Cloudflare Access or OAuth) for team use.
- Index sessions per user so history follows the account, not the browser.
- Retrieve past post-mortems with Vectorize for cross-incident pattern matching.
- Add an evaluation set of real (redacted) incidents to measure severity accuracy.
- Add Slack/PagerDuty ingestion and a one-click "create incident channel" action.

## License

MIT — see [LICENSE](LICENSE). Built on Cloudflare Workers, Durable Objects, and Workers AI.
