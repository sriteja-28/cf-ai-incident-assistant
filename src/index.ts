import { Hono } from 'hono';
import type { Env } from './env';
import { toPublicError } from './lib/errors';
import { jsonError } from './lib/http';
import { chatRoutes } from './routes/chat';
import { healthRoutes } from './routes/health';
import { sessionRoutes } from './routes/sessions';

export { Conversation } from './durable/conversation';

const app = new Hono<{ Bindings: Env }>();

app.use('*', async (c, next) => {
	const requestId = crypto.randomUUID();
	const startedAt = Date.now();

	c.header('X-Request-Id', requestId);
	c.header('X-Content-Type-Options', 'nosniff');
	c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
	c.header('X-Frame-Options', 'DENY');
	c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

	await next();

	const durationMs = Date.now() - startedAt;
	if (c.req.path.startsWith('/api/')) {
		c.header('Cache-Control', 'no-store');
		console.log(
			JSON.stringify({
				event: 'request',
				requestId,
				method: c.req.method,
				path: c.req.path,
				status: c.res.status,
				durationMs,
			}),
		);
	}
});

app.route('/api', healthRoutes);
app.route('/api', sessionRoutes);
app.route('/api', chatRoutes);

app.notFound((c) => {
	if (c.req.path.startsWith('/api/')) {
		return jsonError(c, 404, 'not_found', 'No such API route.');
	}
	return c.text('Not Found', 404);
});

app.onError((error, c) => {
	console.error(
		JSON.stringify({
			event: 'unhandled_error',
			method: c.req.method,
			path: c.req.path,
			error: error instanceof Error ? error.message : String(error),
		}),
	);

	if (c.req.path.startsWith('/api/')) {
		const publicError = toPublicError(error);
		return jsonError(c, 500, publicError.code, publicError.message);
	}
	return c.text('Internal Server Error', 500);
});

export default app;
