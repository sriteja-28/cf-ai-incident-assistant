/** An error that is safe to map onto a public HTTP response. */
export class AppError extends Error {
	readonly status: number;
	readonly code: string;
	readonly retryable: boolean;

	constructor(status: number, code: string, message: string, retryable = false) {
		super(message);
		this.name = 'AppError';
		this.status = status;
		this.code = code;
		this.retryable = retryable;
	}
}

/** The AI binding or provider credentials are missing or invalid. */
export class ConfigurationError extends AppError {
	constructor(message: string) {
		super(503, 'ai_not_configured', message);
		this.name = 'ConfigurationError';
	}
}

/** The upstream model provider failed. */
export class ProviderError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = 'ProviderError';
		this.status = status;
	}
}

export interface PublicError {
	code: string;
	message: string;
	retryable: boolean;
}

/** Convert any failure into a short, non-leaky message for the UI. */
export function toPublicError(error: unknown): PublicError {
	if (error instanceof ProviderError) {
		if (error.status === 429) {
			return {
				code: 'provider_rate_limited',
				message: 'The AI provider is rate limiting requests right now. Try again in a minute.',
				retryable: true,
			};
		}
		if (error.status === 401 || error.status === 403) {
			return {
				code: 'provider_auth_failed',
				message: 'The AI provider rejected its credentials. Check the deployment secrets.',
				retryable: false,
			};
		}
		return {
			code: 'provider_error',
			message: 'The AI provider could not finish this analysis. Try again, or paste a shorter log.',
			retryable: true,
		};
	}

	if (error instanceof ConfigurationError) {
		return { code: error.code, message: error.message, retryable: false };
	}

	return {
		code: 'internal_error',
		message: 'Something went wrong while analyzing this incident. Please try again.',
		retryable: true,
	};
}
