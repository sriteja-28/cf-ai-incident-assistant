import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			remoteBindings: false,
			wrangler: { configPath: './wrangler.jsonc' },
			miniflare: {
				bindings: {
					AI_PROVIDER: 'workers-ai',
				},
			},
		}),
	],
	test: {
		include: ['test/**/*.spec.ts'],
	},
});
