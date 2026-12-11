import type { Env } from '../env';
import { ConfigurationError, ProviderError } from './errors';
import type { ChatMessage } from './prompt';

export type ProviderId = 'workers-ai' | 'openai';

export interface ProviderInfo {
	id: ProviderId;
	model: string;
	label: string;
}

export interface CompletionOptions {
	signal?: AbortSignal;
	maxTokens: number;
	temperature?: number;
}

const DEFAULT_WORKERS_AI_MODEL = '@cf/google/gemma-4-26b-a4b-it';
const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

/** Choose a provider from config, falling back to whatever is available. */
export function resolveProvider(env: Env): ProviderInfo {
	const explicit = env.AI_PROVIDER?.trim().toLowerCase();
	const hasWorkersAI = Boolean(env.AI);
	const hasOpenAI = Boolean(env.OPENAI_API_KEY);

	let id: ProviderId;
	if (explicit === 'openai') id = 'openai';
	else if (explicit === 'workers-ai') id = 'workers-ai';
	else if (hasWorkersAI) id = 'workers-ai';
	else if (hasOpenAI) id = 'openai';
	else id = 'workers-ai';

	if (id === 'workers-ai' && !hasWorkersAI) {
		throw new ConfigurationError(
			'Workers AI is not bound. Add the AI binding in wrangler.jsonc, or set AI_PROVIDER=openai and OPENAI_API_KEY.',
		);
	}

	if (id === 'openai' && !hasOpenAI) {
		throw new ConfigurationError('OPENAI_API_KEY is not set. Add it with `wrangler secret put OPENAI_API_KEY`, or use Workers AI.');
	}

	const model =
		id === 'workers-ai'
			? env.WORKERS_AI_MODEL?.trim() || DEFAULT_WORKERS_AI_MODEL
			: env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;

	return {
		id,
		model,
		label: `${id === 'workers-ai' ? 'Workers AI' : 'OpenAI'} · ${shortModelName(model)}`,
	};
}

/** Stream text deltas from the configured provider. */
export async function* streamCompletion(
	env: Env,
	provider: ProviderInfo,
	messages: ChatMessage[],
	options: CompletionOptions,
): AsyncGenerator<string> {
	if (provider.id === 'workers-ai') {
		yield* streamWorkersAI(env, provider, messages, options);
		return;
	}
	yield* streamOpenAI(env, provider, messages, options);
}

async function* streamWorkersAI(
	env: Env,
	provider: ProviderInfo,
	messages: ChatMessage[],
	options: CompletionOptions,
): AsyncGenerator<string> {
	if (!env.AI) throw new ConfigurationError('The Workers AI binding is not available.');

	const result = (await env.AI.run(
		provider.model as never,
		{
			messages,
			stream: true,
			max_tokens: options.maxTokens,
			temperature: options.temperature ?? 0.25,
		} as never,
	)) as unknown;

	if (isReadableStream(result)) {
		yield* decodeProviderStream(result, options.signal);
		return;
	}

	// Some models may return a complete response instead of a stream.
	const text = (result as { response?: unknown })?.response;
	if (typeof text === 'string' && text.trim()) {
		yield text;
		return;
	}

	throw new ProviderError(502, 'The AI provider returned an empty response.');
}

async function* streamOpenAI(
	env: Env,
	provider: ProviderInfo,
	messages: ChatMessage[],
	options: CompletionOptions,
): AsyncGenerator<string> {
	if (!env.OPENAI_API_KEY) throw new ConfigurationError('OPENAI_API_KEY is not set.');

	const baseUrl = (env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
	const response = await fetch(`${baseUrl}/chat/completions`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${env.OPENAI_API_KEY}`,
		},
		body: JSON.stringify({
			model: provider.model,
			messages,
			stream: true,
			max_tokens: options.maxTokens,
			temperature: options.temperature ?? 0.25,
		}),
		signal: options.signal,
	});

	if (!response.ok) {
		const details = await response.text().catch(() => '');
		throw new ProviderError(response.status, extractErrorMessage(details) || `OpenAI request failed with status ${response.status}.`);
	}

	if (!response.body) {
		throw new ProviderError(502, 'The AI provider returned an empty stream.');
	}

	yield* decodeProviderStream(response.body, options.signal);
}

/**
 * Decode an SSE stream from either Workers AI or OpenAI.
 *
 * Workers AI normally emits `data: {"response":"..."}`; OpenAI and some newer
 * Workers AI models emit `data: {"choices":[{"delta":{"content":"..."}}]}`.
 * Handle both, plus `[DONE]`, and ignore reasoning-only chunks.
 */
async function* decodeProviderStream(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let emitted = false;

	try {
		while (true) {
			if (signal?.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new DOMException('The request was aborted.', 'AbortError');
			}

			const { done, value } = await reader.read();
			if (done) break;

			buffer += decoder.decode(value, { stream: true });

			let newlineIndex = buffer.indexOf('\n');
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
				buffer = buffer.slice(newlineIndex + 1);
				newlineIndex = buffer.indexOf('\n');

				const payload = parseSseDataLine(line);
				if (!payload) continue;

				const text = extractDeltaText(payload);
				if (text) {
					emitted = true;
					yield text;
				}
			}
		}

		// Flush a final line that was not newline-terminated.
		const trailing = parseSseDataLine(buffer);
		if (trailing) {
			const text = extractDeltaText(trailing);
			if (text) {
				emitted = true;
				yield text;
			}
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// The stream may already be closed.
		}
	}

	if (!emitted) {
		throw new ProviderError(502, 'The AI provider returned an empty response.');
	}
}

function parseSseDataLine(line: string): string | null {
	if (!line.startsWith('data:')) return null;
	const payload = line.slice(5).trim();
	if (!payload || payload === '[DONE]') return null;
	return payload;
}

function extractDeltaText(payload: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		// Some providers stream raw text after `data:`. Ignore non-JSON noise
		// rather than showing protocol errors to the engineer.
		return '';
	}

	if (!parsed || typeof parsed !== 'object') return '';
	const record = parsed as Record<string, unknown>;

	const error = record.error;
	if (error) {
		const message =
			typeof error === 'string'
				? error
				: typeof (error as { message?: unknown }).message === 'string'
					? (error as { message: string }).message
					: 'The AI provider reported an error.';
		throw new ProviderError(502, message);
	}

	if (typeof record.response === 'string') return record.response;

	const choices = record.choices;
	if (!Array.isArray(choices) || choices.length === 0) return '';
	const choice = choices[0] as Record<string, unknown> | undefined;
	if (!choice) return '';

	const delta = choice.delta as Record<string, unknown> | undefined;
	const message = choice.message as Record<string, unknown> | undefined;
	return normalizeContent(delta?.content ?? message?.content ?? choice.text);
}

function normalizeContent(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content
		.map((part) => {
			if (typeof part === 'string') return part;
			if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
				return (part as { text: string }).text;
			}
			return '';
		})
		.join('');
}

function extractErrorMessage(raw: string): string {
	try {
		const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string };
		if (typeof parsed.error === 'string') return parsed.error;
		if (parsed.error && typeof parsed.error.message === 'string') return parsed.error.message;
	} catch {
		// Not JSON.
	}
	return raw.slice(0, 400);
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
	return Boolean(value) && typeof (value as { getReader?: unknown }).getReader === 'function';
}

function shortModelName(model: string): string {
	const parts = model.split('/');
	return parts[parts.length - 1] || model;
}
