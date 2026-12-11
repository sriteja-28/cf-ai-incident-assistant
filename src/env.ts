/**
 * Bindings available to the Worker and its Durable Objects.
 *
 * Keep this in sync with `wrangler.jsonc`. Secrets are optional so the app can
 * run entirely on Cloudflare Workers AI with no API key.
 */
export interface Env {
	/** Workers AI binding. */
	AI: Ai;
	/** One Durable Object per analysis session. */
	CONVERSATION: DurableObjectNamespace;
	/** Approximate per-location rate limiter. Optional in local tests. */
	CHAT_RATE_LIMITER?: RateLimit;
	/** "workers-ai" or "openai". Auto-detected when omitted. */
	AI_PROVIDER?: string;
	/** Workers AI model ID. */
	WORKERS_AI_MODEL?: string;
	/** OpenAI (or OpenAI-compatible) API key. */
	OPENAI_API_KEY?: string;
	/** OpenAI model name. */
	OPENAI_MODEL?: string;
	/** OpenAI-compatible base URL, without a trailing slash. */
	OPENAI_BASE_URL?: string;
	/** Upper bound for generated tokens, as a string env var. */
	MAX_OUTPUT_TOKENS?: string;
	/** Product name shown by the health endpoint. */
	APP_NAME?: string;
}
