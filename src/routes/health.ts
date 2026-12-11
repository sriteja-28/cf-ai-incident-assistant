import { Hono } from 'hono';
import type { Env } from '../env';
import { resolveProvider } from '../lib/ai';

export const healthRoutes = new Hono<{ Bindings: Env }>();

healthRoutes.get('/health', (c) => {
	let provider: ReturnType<typeof resolveProvider> | null = null;
	try {
		provider = resolveProvider(c.env);
	} catch {
		provider = null;
	}

	return c.json(
		{
			ok: true,
			name: c.env.APP_NAME ?? 'SevPilot',
			version: '2.0.0',
			provider: provider?.id ?? 'unconfigured',
			model: provider?.model ?? null,
			providerLabel: provider?.label ?? 'AI not configured',
			time: new Date().toISOString(),
		},
		200,
		{
			'Cache-Control': 'no-store',
		},
	);
});
