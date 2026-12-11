import type { Env } from '../env';
import { deriveTitle, parseSeverity } from '../lib/prompt';

/**
 * One Durable Object instance per analysis session.
 *
 * Messages live in the object's private SQLite database, which gives each
 * session strong consistency, real transactions, and zero cross-session
 * leakage. The Worker talks to this object over a tiny internal HTTP API.
 */

interface StoredMessage {
	id: number;
	role: 'user' | 'assistant';
	content: string;
	createdAt: number;
	model: string | null;
	severity: string | null;
}

interface MessageRow {
	id: number;
	role: string;
	content: string;
	created_at: number;
	model: string | null;
	severity: string | null;
}

interface IncomingMessage {
	role: string;
	content: string;
	model?: string | null;
	severity?: string | null;
}

const MAX_STORED_MESSAGE_CHARS = 64_000;
const MAX_MESSAGES_RETURNED = 120;
const MAX_MESSAGES_PER_WRITE = 4;

export class Conversation {
	private readonly ctx: DurableObjectState;
	private readonly env: Env;

	constructor(ctx: DurableObjectState, env: Env) {
		this.ctx = ctx;
		this.env = env;

		// Run schema setup before any request can be delivered. SQLite DDL is
		// synchronous, so this is cheap and safe to repeat on every cold start.
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS messages (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					role TEXT NOT NULL,
					content TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					model TEXT,
					severity TEXT
				);
				CREATE INDEX IF NOT EXISTS idx_messages_role_id ON messages(role, id);
			`);
		});
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		try {
			if (url.pathname === '/state' && request.method === 'GET') {
				return this.getState();
			}
			if (url.pathname === '/messages' && request.method === 'POST') {
				return await this.appendMessages(request);
			}
			if (url.pathname === '/state' && request.method === 'DELETE') {
				return this.clear();
			}
			return json({ error: 'not_found' }, 404);
		} catch (error) {
			console.error('Conversation DO error', error);
			return json({ error: 'internal_error' }, 500);
		}
	}

	private getState(): Response {
		return json(this.readState());
	}

	private readState() {
		const sql = this.ctx.storage.sql;

		const total = toNumber(sql.exec('SELECT COUNT(*) AS count FROM messages').one()?.count);
		const firstUser = sql.exec("SELECT content FROM messages WHERE role = 'user' ORDER BY id ASC LIMIT 1").toArray()[0] as
			| { content: string }
			| undefined;
		const lastAssistant = sql
			.exec("SELECT severity, model, created_at FROM messages WHERE role = 'assistant' ORDER BY id DESC LIMIT 1")
			.toArray()[0] as { severity: string | null; model: string | null; created_at: number } | undefined;
		const last = sql.exec('SELECT created_at FROM messages ORDER BY id DESC LIMIT 1').toArray()[0] as
			| { created_at: number }
			| undefined;

		const rows = sql
			.exec(
				`SELECT id, role, content, created_at, model, severity
				 FROM messages
				 ORDER BY id DESC
				 LIMIT ?`,
				MAX_MESSAGES_RETURNED,
			)
			.toArray() as unknown as MessageRow[];

		const messages: StoredMessage[] = rows
			.reverse()
			.map((row) => ({
				id: row.id,
				role: row.role === 'assistant' ? 'assistant' : 'user',
				content: row.content,
				createdAt: row.created_at,
				model: row.model,
				severity: row.severity,
			}));

		return {
			title: firstUser?.content ? deriveTitle(firstUser.content) : null,
			createdAt: messages[0]?.createdAt ?? null,
			updatedAt: last?.created_at ?? null,
			messageCount: total,
			truncated: total > messages.length,
			severity: lastAssistant?.severity ?? null,
			model: lastAssistant?.model ?? null,
			messages,
		};
	}

	private async appendMessages(request: Request): Promise<Response> {
		const body = (await request.json().catch(() => null)) as { messages?: unknown } | null;
		const incoming = body?.messages;

		if (!Array.isArray(incoming) || incoming.length === 0 || incoming.length > MAX_MESSAGES_PER_WRITE) {
			return json({ error: 'invalid_messages' }, 400);
		}

		const now = Date.now();
		let appended = 0;

		// transactionSync guarantees the user + assistant pair is committed
		// atomically. A crash can never leave half a turn behind.
		this.ctx.storage.transactionSync(() => {
			for (const candidate of incoming as IncomingMessage[]) {
				if (!candidate || (candidate.role !== 'user' && candidate.role !== 'assistant')) continue;
				if (typeof candidate.content !== 'string') continue;

				const content = candidate.content.slice(0, MAX_STORED_MESSAGE_CHARS).trim();
				if (!content) continue;

				const severity = candidate.role === 'assistant' ? candidate.severity ?? parseSeverity(content) : null;

				this.ctx.storage.sql.exec(
					'INSERT INTO messages (role, content, created_at, model, severity) VALUES (?, ?, ?, ?, ?)',
					candidate.role,
					content,
					now + appended,
					candidate.model ?? null,
					severity,
				);
				appended += 1;
			}
		});

		if (appended === 0) {
			return json({ error: 'empty_messages' }, 400);
		}

		return json({ ...this.readState(), appended });
	}

	private clear(): Response {
		this.ctx.storage.transactionSync(() => {
			this.ctx.storage.sql.exec('DELETE FROM messages');
		});
		return json({ ok: true });
	}
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
		},
	});
}

function toNumber(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0;
}
