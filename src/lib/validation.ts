import { z } from 'zod';
import { MAX_MESSAGE_CHARS } from './prompt';

export const sessionIdSchema = z.uuid();

export const chatSchema = z.object({
	sessionId: sessionIdSchema,
	message: z
		.string()
		.trim()
		.min(2, 'Add a log or describe the incident.')
		.max(MAX_MESSAGE_CHARS, `Messages are limited to ${MAX_MESSAGE_CHARS.toLocaleString()} characters.`),
});

export type ChatInput = z.infer<typeof chatSchema>;

/** Turn a Zod error into one readable sentence for the UI. */
export function formatValidationError(error: z.ZodError): string {
	const first = error.issues[0];
	if (!first) return 'The request was invalid.';
	return first.message;
}
