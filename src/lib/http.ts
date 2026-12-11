import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** Consistent JSON error envelope used by every API route. */
export function jsonError(
	c: Context,
	status: ContentfulStatusCode,
	code: string,
	message: string,
	options: { retryAfterSeconds?: number } = {},
) {
	if (options.retryAfterSeconds) {
		c.header('Retry-After', String(options.retryAfterSeconds));
	}
	return c.json({ error: { code, message } }, status);
}
