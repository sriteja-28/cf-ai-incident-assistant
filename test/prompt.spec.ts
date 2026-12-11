import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { resolveProvider } from '../src/lib/ai';
import {
	buildChatMessages,
	deriveTitle,
	parseMaxOutputTokens,
	parseSeverity,
	truncateMiddle,
} from '../src/lib/prompt';

const baseEnv = {
	AI: {},
	CONVERSATION: {},
} as unknown as Env;

describe('truncateMiddle', () => {
	it('leaves short text untouched', () => {
		expect(truncateMiddle('hello', 20)).toBe('hello');
	});

	it('keeps both the beginning and end of long logs', () => {
		const text = `START ${'x'.repeat(5_000)} END`;
		const result = truncateMiddle(text, 500);
		expect(result).toContain('START');
		expect(result).toContain('END');
		expect(result).toContain('truncated');
		expect(result.length).toBeLessThanOrEqual(500);
	});
});

describe('buildChatMessages', () => {
	it('puts the system prompt first and the current turn last', () => {
		const messages = buildChatMessages(
			[
				{ role: 'user', content: 'The API is timing out' },
				{ role: 'assistant', content: '## Severity\nSEV2' },
			],
			'New log line',
			new Date('2026-12-11T12:00:00Z'),
		);

		expect(messages[0]?.role).toBe('system');
		expect(messages[0]?.content).toContain('SevPilot');
		expect(messages[0]?.content).toContain('2026-12-11T12:00:00.000Z');
		expect(messages.at(-1)).toEqual({ role: 'user', content: 'New log line' });
		expect(messages.some((message) => message.role === 'assistant')).toBe(true);
	});

	it('drops old history instead of blowing the context budget', () => {
		const history = Array.from({ length: 40 }, (_, index) => ({
			role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
			content: `message-${index} ${'y'.repeat(3_000)}`,
		}));

		const messages = buildChatMessages(history, 'current incident', new Date('2026-12-11T12:00:00Z'));
		const system = messages[0]?.content ?? '';

		expect(system).toContain('omitted');
		expect(messages.length).toBeLessThan(20);
		expect(messages.at(-1)?.content).toBe('current incident');
	});
});

describe('deriveTitle', () => {
	it('prefers the first error-looking line and strips timestamps', () => {
		const log = `2026-12-11T10:22:33Z INFO booting\n2026-12-11T10:22:34Z ERROR connection pool exhausted on api-gateway`;
		expect(deriveTitle(log)).toBe('connection pool exhausted on api-gateway');
	});

	it('falls back to the first line for a description', () => {
		expect(deriveTitle('High latency on checkout')).toBe('High latency on checkout');
	});

	it('skips alert summary fields that happen to mention errors', () => {
		const log = `Alert: checkout p99 breach
Service: checkout-api · error rate 11.8%
2026-12-11T09:42:18Z ERROR HikariPool-1 exhausted after 30000ms`;
		expect(deriveTitle(log)).toBe('HikariPool-1 exhausted after 30000ms');
	});

	it('only strips real log-level prefixes', () => {
		expect(deriveTitle('SLOW incident: checkout pool exhaustion')).toBe('SLOW incident: checkout pool exhaustion');
	});

	it('strips a timestamp, log level, and bracketed thread prefix together', () => {
		const log =
			'2026-12-11T09:42:18Z ERROR [http-nio-8080-exec-42] HikariPool-1 - Connection is not available';
		expect(deriveTitle(log)).toBe('HikariPool-1 - Connection is not available');
	});
});

describe('parseSeverity', () => {
	it('reads SEV levels from the severity section', () => {
		expect(parseSeverity('## Severity\n**SEV1** — customer-facing outage')).toBe('SEV1');
	});

	it('maps P-levels to SEV levels', () => {
		expect(parseSeverity('## Severity\nP2 — degraded checkout')).toBe('SEV2');
	});

	it('returns null when no severity is present', () => {
		expect(parseSeverity('No severity here')).toBeNull();
	});
});

describe('resolveProvider', () => {
	it('defaults to Workers AI when the binding exists', () => {
		const provider = resolveProvider(baseEnv);
		expect(provider.id).toBe('workers-ai');
		expect(provider.model).toContain('gemma');
	});

	it('uses OpenAI when explicitly configured', () => {
		const provider = resolveProvider({
			...baseEnv,
			AI_PROVIDER: 'openai',
			OPENAI_API_KEY: 'test-key',
			OPENAI_MODEL: 'gpt-test',
		} as Env);
		expect(provider.id).toBe('openai');
		expect(provider.model).toBe('gpt-test');
	});

	it('fails with a helpful message when OpenAI is selected without a key', () => {
		expect(() => resolveProvider({ ...baseEnv, AI_PROVIDER: 'openai' } as Env)).toThrow(/OPENAI_API_KEY/);
	});
});

describe('parseMaxOutputTokens', () => {
	it('falls back to the default for bad values', () => {
		expect(parseMaxOutputTokens(undefined)).toBe(1800);
		expect(parseMaxOutputTokens('nope')).toBe(1800);
		expect(parseMaxOutputTokens('10')).toBe(1800);
	});

	it('caps very large values', () => {
		expect(parseMaxOutputTokens('999999')).toBe(8000);
	});
});
