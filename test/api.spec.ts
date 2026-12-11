import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';

const testEnv = env as unknown as Env;
const worker = (exports as unknown as { default: { fetch: (request: Request | string, init?: RequestInit) => Promise<Response> } }).default;

const ASSISTANT_REPLY = `## Severity
**SEV2** — checkout latency is degraded but traffic is still being served.

## What the signals say
- Postgres pool is exhausted.
- Requests are waiting ~4s for a connection.

## Likely root causes
**High confidence:** connection leak in the latest deploy.

## Immediate mitigation
1. Roll back the latest checkout deploy.
2. Raise the pool size temporarily.

## Prevention
Add pool saturation alerting.

## Need from you
Is the leak visible in \`pg_stat_activity\`?`;

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify({ response: chunk })}\n\n`));
			}
			controller.enqueue(encoder.encode('data: [DONE]\n\n'));
			controller.close();
		},
	});
}

function parseSse(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
	return raw
		.split('\n\n')
		.map((block) => block.trim())
		.filter(Boolean)
		.map((block) => {
			const lines = block.split('\n');
			const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() ?? 'message';
			const data = lines
				.filter((line) => line.startsWith('data:'))
				.map((line) => line.slice(5).trim())
				.join('\n');
			return { event, data: JSON.parse(data) as Record<string, unknown> };
		});
}

async function postChat(sessionId: string, message: string): Promise<Response> {
	return worker.fetch('https://example.com/api/chat', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ sessionId, message }),
	});
}

beforeEach(() => {
	vi.spyOn(testEnv.AI, 'run').mockResolvedValue(sseStream([ASSISTANT_REPLY.slice(0, 80), ASSISTANT_REPLY.slice(80)]) as never);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('health', () => {
	it('reports the configured provider', async () => {
		const response = await worker.fetch('https://example.com/api/health');
		expect(response.status).toBe(200);

		const body = (await response.json()) as Record<string, unknown>;
		expect(body.ok).toBe(true);
		expect(body.provider).toBe('workers-ai');
		expect(String(body.model)).toContain('gemma-4');
	});
});

describe('POST /api/chat', () => {
	it('streams meta, delta, and done events', async () => {
		const sessionId = crypto.randomUUID();
		const response = await postChat(sessionId, 'ERROR: connection pool exhausted on checkout');

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('text/event-stream');

		const events = parseSse(await response.text());
		expect(events[0]?.event).toBe('meta');
		expect(events.some((event) => event.event === 'delta')).toBe(true);

		const done = events.find((event) => event.event === 'done');
		expect(done?.data.severity).toBe('SEV2');
		expect(done?.data.messageCount).toBe(2);
	});

	it('persists the turn and serves it back as a session', async () => {
		const sessionId = crypto.randomUUID();
		const chatResponse = await postChat(sessionId, 'ERROR: connection pool exhausted on checkout');
		await chatResponse.text();

		const response = await worker.fetch(`https://example.com/api/sessions/${sessionId}`);
		expect(response.status).toBe(200);

		const state = (await response.json()) as {
			title: string;
			messageCount: number;
			severity: string;
			messages: Array<{ role: string; content: string }>;
		};

		expect(state.messageCount).toBe(2);
		expect(state.title).toContain('connection pool exhausted');
		expect(state.severity).toBe('SEV2');
		expect(state.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
		expect(state.messages[1]?.content).toContain('Immediate mitigation');
	});

	it('rejects malformed input', async () => {
		const response = await postChat('not-a-uuid', 'hello');
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe('invalid_request');
	});

	it('rejects oversized message bodies', async () => {
		const response = await postChat(crypto.randomUUID(), 'x'.repeat(33_000));
		expect(response.status).toBe(400);
	});

	it('rejects extremely large request bodies before parsing', async () => {
		const response = await worker.fetch('https://example.com/api/chat', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ sessionId: crypto.randomUUID(), message: 'x'.repeat(130_000) }),
		});
		expect(response.status).toBe(413);
	});
});

describe('DELETE /api/sessions/:id', () => {
	it('clears the conversation', async () => {
		const sessionId = crypto.randomUUID();
		const chatResponse = await postChat(sessionId, 'ERROR: disk full on db-1');
		await chatResponse.text();

		const deleteResponse = await worker.fetch(`https://example.com/api/sessions/${sessionId}`, { method: 'DELETE' });
		expect(deleteResponse.status).toBe(200);

		const stateResponse = await worker.fetch(`https://example.com/api/sessions/${sessionId}`);
		const state = (await stateResponse.json()) as { messageCount: number; messages: unknown[] };
		expect(state.messageCount).toBe(0);
		expect(state.messages).toEqual([]);
	});
});

describe('routing', () => {
	it('returns JSON for unknown API routes', async () => {
		const response = await worker.fetch('https://example.com/api/nope');
		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toContain('application/json');
	});

	it('rejects invalid session IDs', async () => {
		const response = await worker.fetch('https://example.com/api/sessions/nope');
		expect(response.status).toBe(400);
	});
});
