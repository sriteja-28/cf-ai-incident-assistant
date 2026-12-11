import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Env } from '../env';
import { resolveProvider, streamCompletion } from '../lib/ai';
import { ProviderError, toPublicError } from '../lib/errors';
import { jsonError } from '../lib/http';
import { buildChatMessages, parseMaxOutputTokens, parseSeverity } from '../lib/prompt';
import { appendSessionMessages, readSessionState, sessionStub } from '../lib/session';
import { chatSchema, formatValidationError } from '../lib/validation';

export const chatRoutes = new Hono<{ Bindings: Env }>();

const MAX_BODY_BYTES = 128_000;
const STREAM_TIMEOUT_MS = 120_000;

chatRoutes.post('/chat', async (c) => {
	const contentLength = Number.parseInt(c.req.header('content-length') ?? '0', 10);
	if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
		return jsonError(c, 413, 'payload_too_large', 'The request body is too large. Keep logs under 32,000 characters.');
	}

	const rawBody = await c.req.json().catch(() => null);
	const parsed = chatSchema.safeParse(rawBody);
	if (!parsed.success) {
		return jsonError(c, 400, 'invalid_request', formatValidationError(parsed.error));
	}

	if (!(await withinRateLimit(c))) {
		return jsonError(c, 429, 'rate_limited', 'You are sending analyses too quickly. Try again in a minute.', {
			retryAfterSeconds: 60,
		});
	}

	let provider: ReturnType<typeof resolveProvider>;
	try {
		provider = resolveProvider(c.env);
	} catch (error) {
		const publicError = toPublicError(error);
		return jsonError(c, 503, publicError.code, publicError.message);
	}

	const { sessionId, message } = parsed.data;
	const stub = sessionStub(c.env, sessionId);

	let state;
	try {
		state = await readSessionState(stub);
	} catch (error) {
		const publicError = toPublicError(error);
		return jsonError(c, 502, publicError.code, publicError.message);
	}

	const modelMessages = buildChatMessages(
		state.messages.map((entry) => ({ role: entry.role, content: entry.content })),
		message,
	);

	const maxTokens = parseMaxOutputTokens(c.env.MAX_OUTPUT_TOKENS);

	return streamSSE(
		c,
		async (stream) => {
			const abortController = new AbortController();
			let clientGone = false;

			const timeout = setTimeout(() => {
				abortController.abort(new DOMException('The analysis timed out.', 'TimeoutError'));
			}, STREAM_TIMEOUT_MS);

			stream.onAbort(() => {
				clientGone = true;
				abortController.abort();
			});

			const startedAt = Date.now();
			let fullText = '';

			try {
				await stream.writeSSE({
					event: 'meta',
					data: JSON.stringify({
						sessionId,
						provider: provider.id,
						model: provider.model,
						providerLabel: provider.label,
						startedAt,
					}),
				});

				for await (const delta of streamCompletion(c.env, provider, modelMessages, {
					signal: abortController.signal,
					maxTokens,
				})) {
					if (clientGone) return;
					fullText += delta;
					await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: delta }) });
				}

				if (!fullText.trim()) {
					throw new ProviderError(502, 'The AI provider returned an empty response.');
				}

				const severity = parseSeverity(fullText);
				const durationMs = Date.now() - startedAt;

				const saved = await appendSessionMessages(stub, [
					{ role: 'user', content: message },
					{ role: 'assistant', content: fullText, model: provider.model, severity },
				]);

				await stream.writeSSE({
					event: 'done',
					data: JSON.stringify({
						severity,
						durationMs,
						messageCount: saved.messageCount,
						provider: provider.id,
						model: provider.model,
					}),
				});

				console.log(
					JSON.stringify({
						event: 'chat_complete',
						sessionId,
						provider: provider.id,
						model: provider.model,
						chars: fullText.length,
						durationMs,
						severity,
					}),
				);
			} catch (error) {
				// A client disconnect is expected, not an incident.
				if (clientGone) return;

				const timedOut = abortController.signal.aborted && abortController.signal.reason?.name === 'TimeoutError';
				const publicError = timedOut
					? {
							code: 'timeout',
							message: 'The analysis took too long. Try a shorter log, or try again.',
							retryable: true,
						}
					: toPublicError(error);

				console.error(
					JSON.stringify({
						event: 'chat_error',
						sessionId,
						provider: provider.id,
						model: provider.model,
						timedOut,
						error: error instanceof Error ? error.message : String(error),
					}),
				);

				try {
					await stream.writeSSE({ event: 'error', data: JSON.stringify(publicError) });
				} catch {
					// The connection is already gone.
				}
			} finally {
				clearTimeout(timeout);
			}
		},
		(error, stream) => {
			console.error('SSE stream failed', error);
			void stream.writeSSE({
				event: 'error',
				data: JSON.stringify({
					code: 'stream_failed',
					message: 'The connection to the analysis stream failed. Please try again.',
					retryable: true,
				}),
			});
		},
	);
});

async function withinRateLimit(c: Context<{ Bindings: Env }>): Promise<boolean> {
	const limiter = c.env.CHAT_RATE_LIMITER;
	if (!limiter) return true;

	const key = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'anonymous';

	try {
		const result = await limiter.limit({ key: `chat:${key}` });
		return result.success;
	} catch (error) {
		// Never take the app down because the limiter is unavailable.
		console.error('Rate limiter error', error);
		return true;
	}
}
