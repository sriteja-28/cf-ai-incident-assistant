import type { Env } from '../env';
import { AppError } from './errors';

export interface StoredMessage {
	id: number;
	role: 'user' | 'assistant';
	content: string;
	createdAt: number;
	model: string | null;
	severity: string | null;
}

export interface SessionState {
	title: string | null;
	createdAt: number | null;
	updatedAt: number | null;
	messageCount: number;
	truncated: boolean;
	severity: string | null;
	model: string | null;
	messages: StoredMessage[];
	appended?: number;
}

/** A stable Durable Object stub for a browser-generated session UUID. */
export function sessionStub(env: Env, sessionId: string): DurableObjectStub {
	return env.CONVERSATION.get(env.CONVERSATION.idFromName(`incident:${sessionId}`));
}

export async function readSessionState(stub: DurableObjectStub): Promise<SessionState> {
	const response = await stub.fetch('https://conversation.internal/state', { method: 'GET' });
	if (!response.ok) {
		throw new AppError(502, 'session_unavailable', 'Could not load this analysis. Please try again.', true);
	}
	return (await response.json()) as SessionState;
}

export async function appendSessionMessages(
	stub: DurableObjectStub,
	messages: Array<{ role: 'user' | 'assistant'; content: string; model?: string | null; severity?: string | null }>,
): Promise<SessionState> {
	const response = await stub.fetch('https://conversation.internal/messages', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ messages }),
	});
	if (!response.ok) {
		throw new AppError(502, 'session_write_failed', 'The analysis was generated but could not be saved. Please retry.', true);
	}
	return (await response.json()) as SessionState;
}

export async function clearSession(stub: DurableObjectStub): Promise<void> {
	const response = await stub.fetch('https://conversation.internal/state', { method: 'DELETE' });
	if (!response.ok) {
		throw new AppError(502, 'session_delete_failed', 'Could not delete this analysis. Please try again.', true);
	}
}
