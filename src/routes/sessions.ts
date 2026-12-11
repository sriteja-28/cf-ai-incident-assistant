import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from '../env';
import { AppError, toPublicError } from '../lib/errors';
import { jsonError } from '../lib/http';
import { clearSession, readSessionState, sessionStub } from '../lib/session';
import { sessionIdSchema } from '../lib/validation';

export const sessionRoutes = new Hono<{ Bindings: Env }>();

sessionRoutes.get('/sessions/:id', async (c) => {
	const parsed = sessionIdSchema.safeParse(c.req.param('id'));
	if (!parsed.success) {
		return jsonError(c, 400, 'invalid_session_id', 'Session IDs must be UUIDs.');
	}

	try {
		const state = await readSessionState(sessionStub(c.env, parsed.data));
		return c.json({ sessionId: parsed.data, ...state });
	} catch (error) {
		const publicError = toPublicError(error);
		console.error('Failed to load session', error);
		return jsonError(c, (error instanceof AppError ? error.status : 502) as ContentfulStatusCode, publicError.code, publicError.message);
	}
});

sessionRoutes.delete('/sessions/:id', async (c) => {
	const parsed = sessionIdSchema.safeParse(c.req.param('id'));
	if (!parsed.success) {
		return jsonError(c, 400, 'invalid_session_id', 'Session IDs must be UUIDs.');
	}

	try {
		await clearSession(sessionStub(c.env, parsed.data));
		return c.json({ ok: true });
	} catch (error) {
		const publicError = toPublicError(error);
		console.error('Failed to delete session', error);
		return jsonError(c, (error instanceof AppError ? error.status : 502) as ContentfulStatusCode, publicError.code, publicError.message);
	}
});
