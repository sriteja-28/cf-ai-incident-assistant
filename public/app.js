/* ==========================================================================
   SevPilot — AI Incident Copilot (frontend)
   No frameworks, no build step. Talks to the Hono API with SSE streaming.
   ========================================================================== */

'use strict';

const MAX_CHARS = 32000;
const STORAGE_KEY = 'sevpilot.sessions.v1';
const LEGACY_STORAGE_KEY = 'opspilot.sessions.v1';
const MAX_STORED_SESSIONS = 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ASSISTANT_ICON =
	'<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M3 17h6l2.5-7.5L16 25l3.5-11 2 3H29" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const COPY_ICON =
	'<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="7" y="7" width="9" height="9" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" stroke="currentColor" stroke-width="1.5"/></svg>';

const SAMPLE_INCIDENTS = {
	database: `Alert: checkout-api p99 latency breached SLO for 18 minutes
Service: checkout-api (prod / us-east-1) · SLO 800ms · current p99 6.4s · error rate 11.8%
Impact: card authorizations are timing out for roughly 1 in 9 customers.

2026-12-11T09:42:18Z ERROR [http-nio-8080-exec-42] HikariPool-1 - Connection is not available, request timed out after 30000ms.
2026-12-11T09:42:19Z ERROR [http-nio-8080-exec-17] java.sql.SQLTransientConnectionException: checkout-pool - Connection is not available, request timed out after 30000ms.
2026-12-11T09:42:23Z WARN  [metrics] postgres primary: active_connections=198/200, idle_in_transaction=61, longest_idle_txn=412s
2026-12-11T09:42:31Z ERROR [payments] GET /v1/authorize 504 elapsed=30014ms pool_wait=29981ms
2026-12-11T09:43:02Z FATAL [postgres] remaining connection slots are reserved for non-replication superuser connections

Change log: checkout-api v2.41.0 rolled out at 09:31Z (5% canary -> 100% at 09:36Z). It added a new inventory lookup on the authorization path. No database migration was run.`,
	kubernetes: `Alert: payments-worker availability below 80% in prod-us-east-1
kubectl get pods -n payments
NAME                              READY   STATUS             RESTARTS      AGE
payments-worker-7d9c8f5b6-2xk4p   0/1     CrashLoopBackOff   9 (2m ago)    26m
payments-worker-7d9c8f5b6-9m2qv   0/1     CrashLoopBackOff   8 (3m ago)    26m
payments-worker-7d9c8f5b6-t7w6r   1/1     Running            0             26m

kubectl describe pod payments-worker-7d9c8f5b6-2xk4p
  Last State:   Terminated
  Reason:       OOMKilled
  Exit Code:    137
  Limits:       memory: 512Mi
  Requests:     memory: 256Mi

Events:
  Warning  BackOff  3m (x21 over 24m)  kubelet  Back-off restarting failed container

Recent change: the nightly reconciliation job was enabled on all replicas at 08:05Z. Heap dump from a survived pod shows 430Mi retained by the settlement cache.`,
	gateway: `Alert: edge 5xx rate jumped from 0.2% to 9.4% at 14:03Z
Scope: production / global, concentrated in eu-west and us-east
Customer impact: checkout and login requests intermittently return 502.

envoy access log samples:
[2026-12-11T14:04:11Z] "POST /v1/checkout HTTP/2" 502 UF 0 0 30001 - "upstream connect error or disconnect/reset before headers. reset reason: connection termination"
[2026-12-11T14:04:12Z] "GET /v1/login HTTP/2" 503 UH 0 0 30000 - "no healthy upstream"
[2026-12-11T14:04:13Z] "POST /v1/checkout HTTP/2" 502 UF 0 0 30000 - "upstream request timeout"

Control plane: edge-proxy v3.18.2 was deployed at 13:58Z to all regions. The release changed upstream connection pool settings (max_pending_requests 1024 -> 32) and enabled HTTP/2 keepalive. Backend pods report healthy and are serving direct requests with normal latency.`,
	dns: `Alert: intermittent DNS resolution failures inside prod-us-east-1
Symptom: services cannot resolve payments.internal; retries sometimes succeed.

2026-12-11T11:12:04Z ERROR [orders] lookup payments.internal on 10.96.0.10:53: server misbehaving
2026-12-11T11:12:05Z WARN  [coredns] plugin/forward: no upstream reachable, SERVFAIL for payments.internal.
2026-12-11T11:12:07Z ERROR [checkout] dial tcp: lookup inventory.internal: i/o timeout
2026-12-11T11:12:19Z INFO  [coredns] 10.96.0.10:53 - [SERVFAIL] payments.internal. udp 56 false 512

Cluster context:
  - CoreDNS pods restarted 14 minutes ago during a node pool upgrade.
  - NodeLocal DNSCache DaemonSet shows 3/12 pods ready.
  - resolv.conf options ndots:5 timeout:2 attempts:5
  - External DNS lookups (example.com) are also failing from 2 of 3 test pods.`,
};

/* --------------------------------------------------------------------------
   DOM & state
   -------------------------------------------------------------------------- */

const $ = (id) => document.getElementById(id);

const els = {
	app: document.querySelector('.app'),
	sidebar: $('sidebar'),
	scrim: $('scrim'),
	menuBtn: $('menuBtn'),
	newSessionBtn: $('newSessionBtn'),
	sessionList: $('sessionList'),
	emptySessions: $('emptySessions'),
	sessionCount: $('sessionCount'),
	providerName: $('providerName'),
	modelName: $('modelName'),
	runtimeDot: $('runtimeDot'),
	sessionTitle: $('sessionTitle'),
	sessionMeta: $('sessionMeta'),
	severityBadge: $('severityBadge'),
	exportBtn: $('exportBtn'),
	deleteBtn: $('deleteBtn'),
	chat: $('chat'),
	welcome: $('welcome'),
	messages: $('messages'),
	prompt: $('prompt'),
	composer: $('composer'),
	attachBtn: $('attachBtn'),
	fileInput: $('fileInput'),
	charCount: $('charCount'),
	sendBtn: $('sendBtn'),
	dropOverlay: $('dropOverlay'),
	toasts: $('toasts'),
	srStatus: $('srStatus'),
	deleteDialog: $('deleteDialog'),
	deleteCancel: $('deleteCancel'),
	deleteConfirm: $('deleteConfirm'),
	deleteCopy: $('deleteCopy'),
};

const markdown = window.marked;
const purifier = window.DOMPurify;
if (markdown && typeof markdown.use === 'function') {
	markdown.use({ gfm: true, breaks: true });
}

const sanitizeConfig = {
	USE_PROFILES: { html: true },
	ADD_ATTR: ['target', 'rel'],
	FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'option', 'iframe', 'object', 'embed', 'video', 'audio', 'source'],
	FORBID_ATTR: ['style', 'srcset', 'formaction'],
};

let currentSessionId = null;
let currentMessages = [];
let currentMessageCount = 0;
let currentTitle = null;
let currentSeverity = null;
let currentModel = null;
let currentUpdatedAt = null;
let currentTruncated = false;

let streaming = false;
let loadingSession = false;
let activeController = null;
let activeTurn = null;
let loadToken = 0;
let stickToBottom = true;
let dragDepth = 0;
let announceTimer = 0;

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/* --------------------------------------------------------------------------
   Small utilities
   -------------------------------------------------------------------------- */

function createUuid() {
	if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function shortModel(model) {
	if (!model) return '';
	return String(model).split('/').filter(Boolean).pop().replace(/^@/, '') || String(model);
}

function formatRelative(ts) {
	if (!ts || !Number.isFinite(ts)) return 'just now';
	const diff = ts - Date.now();
	const abs = Math.abs(diff);
	if (abs < 45_000) return 'just now';
	if (abs < 3_600_000) return relativeTime.format(Math.round(diff / 60_000), 'minute');
	if (abs < 86_400_000) return relativeTime.format(Math.round(diff / 3_600_000), 'hour');
	return relativeTime.format(Math.round(diff / 86_400_000), 'day');
}

function formatClock(ts) {
	const date = new Date(ts || Date.now());
	return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDuration(ms) {
	const total = Math.max(0, Math.round(ms / 1000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const SUMMARY_LINE =
	/^(alert|service|impact|summary|scope|customer impact|change log|symptom|symptoms|cluster context|recent change|events|control plane|envoy access|name|last state|reason|exit code|limits|requests|status|time|deployment)\b/i;
const LOG_LEVEL_PREFIX = /^(trace|debug|info|warn|warning|error|fatal|critical|panic|notice)\b\s*/i;

function deriveTitle(text) {
	const lines = String(text || '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const errorLine = lines.find(
		(line) =>
			!SUMMARY_LINE.test(line) &&
			/\b(fatal|panic|error|exception|critical|out of memory|oomkilled|timeout|refused|unavailable|crashloop)\b/i.test(line),
	);
	const candidate = errorLine ?? lines[0] ?? 'Untitled analysis';
	const cleaned = candidate
		.replace(/^\d{4}-\d{2}-\d{2}[T ][\d:.+-]+Z?\s*/, '')
		.replace(LOG_LEVEL_PREFIX, '')
		.replace(/^\[[^\]]{0,48}\]\s*/, '')
		.replace(LOG_LEVEL_PREFIX, '')
		.replace(/\s+/g, ' ')
		.trim();
	return (cleaned || 'Untitled analysis').slice(0, 72);
}

function severityNumber(value) {
	const match = /\bSEV[\s-]?([1-4])\b/i.exec(String(value || ''));
	return match ? Number(match[1]) : null;
}

function setSeverityBadge(element, severity) {
	const level = severityNumber(severity);
	if (!element) return;
	if (!level) {
		element.hidden = true;
		element.className = 'sev-badge';
		element.textContent = '';
		return;
	}
	element.hidden = false;
	element.className = `sev-badge sev-${level}`;
	element.textContent = `SEV${level}`;
}

function scrollToLatest(force = false) {
	if (!force && !stickToBottom) return;
	els.chat.scrollTop = els.chat.scrollHeight;
}

function announce(message) {
	window.clearTimeout(announceTimer);
	els.srStatus.textContent = '';
	announceTimer = window.setTimeout(() => {
		els.srStatus.textContent = message;
	}, 30);
}

function toast(message, type = 'info', duration = 4200) {
	const node = document.createElement('div');
	node.className = `toast toast--${type}`;
	node.setAttribute('role', type === 'error' ? 'alert' : 'status');

	const dot = document.createElement('span');
	dot.className = 'toast__dot';
	dot.setAttribute('aria-hidden', 'true');

	const text = document.createElement('span');
	text.className = 'toast__text';
	text.textContent = message;

	node.append(dot, text);
	els.toasts.append(node);

	while (els.toasts.children.length > 3) {
		els.toasts.firstElementChild?.remove();
	}

	window.setTimeout(() => {
		node.classList.add('is-leaving');
		window.setTimeout(() => node.remove(), 180);
	}, duration);
}

async function copyText(text, successMessage = 'Copied to clipboard.') {
	if (!text) return;
	try {
		await navigator.clipboard.writeText(text);
		toast(successMessage, 'success', 2400);
	} catch {
		const area = document.createElement('textarea');
		area.value = text;
		area.setAttribute('readonly', '');
		area.className = 'sr-only';
		document.body.append(area);
		area.select();
		let copied = false;
		try {
			copied = document.execCommand('copy');
		} catch {
			copied = false;
		}
		area.remove();
		toast(copied ? successMessage : 'Could not copy to the clipboard.', copied ? 'success' : 'error', 2400);
	}
}

/* --------------------------------------------------------------------------
   Session index (local metadata only; transcripts live in Durable Objects)
   -------------------------------------------------------------------------- */

function readIndex() {
	try {
		const stored = localStorage.getItem(STORAGE_KEY);
		const legacy = stored === null ? localStorage.getItem(LEGACY_STORAGE_KEY) : null;
		const parsed = JSON.parse(stored ?? legacy ?? '[]');
		if (!Array.isArray(parsed)) return [];

		const entries = parsed
			.filter((item) => item && typeof item.id === 'string' && UUID_RE.test(item.id))
			.map((item) => ({
				id: item.id,
				title: typeof item.title === 'string' && item.title.trim() ? item.title.slice(0, 100) : 'Untitled analysis',
				severity: typeof item.severity === 'string' ? item.severity : null,
				updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
				messageCount: Number.isFinite(item.messageCount) ? item.messageCount : 0,
			}))
			.slice(0, MAX_STORED_SESSIONS);

		if (legacy !== null) {
			writeIndex(entries);
			try {
				localStorage.removeItem(LEGACY_STORAGE_KEY);
			} catch {
				// The legacy key is only a migration convenience.
			}
		}

		return entries;
	} catch {
		return [];
	}
}

function writeIndex(entries) {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_STORED_SESSIONS)));
	} catch {
		// Private browsing or a full quota: history is a convenience, not a requirement.
	}
}

function removeFromIndex(id) {
	writeIndex(readIndex().filter((entry) => entry.id !== id));
}

function cacheCurrentSession() {
	if (!currentSessionId || currentMessageCount < 1) return;
	const entry = {
		id: currentSessionId,
		title: currentTitle || 'Untitled analysis',
		severity: currentSeverity,
		updatedAt: currentUpdatedAt || Date.now(),
		messageCount: currentMessageCount,
	};
	const rest = readIndex().filter((item) => item.id !== currentSessionId);
	writeIndex([entry, ...rest]);
}

/* --------------------------------------------------------------------------
   Markdown rendering
   -------------------------------------------------------------------------- */

function renderMarkdown(container, text) {
	if (!container) return;
	if (!text) {
		container.replaceChildren();
		return;
	}

	if (!markdown || typeof markdown.parse !== 'function' || !purifier || typeof purifier.sanitize !== 'function') {
		container.textContent = text;
		return;
	}

	let html;
	try {
		html = markdown.parse(text);
	} catch {
		container.textContent = text;
		return;
	}
	if (typeof html !== 'string') {
		container.textContent = text;
		return;
	}

	container.innerHTML = purifier.sanitize(html, sanitizeConfig);
	decorateMarkdown(container);
}

function decorateMarkdown(container) {
	for (const link of container.querySelectorAll('a[href]')) {
		const href = link.getAttribute('href') || '';
		if (/^https?:/i.test(href)) {
			link.target = '_blank';
			link.rel = 'noopener noreferrer';
		}
	}

	for (const table of container.querySelectorAll('table')) {
		const wrap = document.createElement('div');
		wrap.className = 'md-table';
		table.replaceWith(wrap);
		wrap.append(table);
	}

	for (const pre of container.querySelectorAll('pre')) {
		const code = pre.querySelector('code');
		if (!code) continue;
		const languageClass = Array.from(code.classList).find((name) => name.startsWith('language-'));
		const language = languageClass ? languageClass.slice('language-'.length) : '';
		if (language) pre.dataset.lang = language;
		pre.classList.add('has-toolbar');

		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'code-copy';
		button.textContent = 'Copy';
		button.setAttribute('aria-label', language ? `Copy ${language} code` : 'Copy code');
		button.addEventListener('click', () => {
			void copyText(code.textContent || '', 'Code copied.');
		});
		pre.append(button);
	}
}

/* --------------------------------------------------------------------------
   Message rendering
   -------------------------------------------------------------------------- */

function appendUserMessage(content, createdAt, { transient = false } = {}) {
	const article = document.createElement('article');
	article.className = 'msg msg--user';
	if (transient) article.classList.add('is-transient');

	const avatar = document.createElement('div');
	avatar.className = 'msg__avatar';
	avatar.setAttribute('aria-hidden', 'true');
	avatar.innerHTML =
		'<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="6.6" r="3.1" stroke="currentColor" stroke-width="1.5"/><path d="M4 16.5c0-3.1 2.7-5.5 6-5.5s6 2.4 6 5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

	const body = document.createElement('div');
	body.className = 'msg__body';

	const head = document.createElement('header');
	head.className = 'msg__head';

	const author = document.createElement('span');
	author.className = 'msg__author';
	author.textContent = 'You';

	const time = document.createElement('span');
	time.className = 'msg__time';
	time.textContent = formatClock(createdAt);

	const contentEl = document.createElement('div');
	contentEl.className = 'msg__content';
	contentEl.textContent = content;

	head.append(author, time);
	body.append(head, contentEl);
	article.append(avatar, body);
	els.messages.append(article);
	scrollToLatest(true);
	return article;
}

function createAssistantMessage({ spinner = true } = {}) {
	const article = document.createElement('article');
	article.className = 'msg msg--assistant';
	if (spinner) article.classList.add('is-streaming');

	const avatar = document.createElement('div');
	avatar.className = 'msg__avatar';
	avatar.setAttribute('aria-hidden', 'true');
	avatar.innerHTML = ASSISTANT_ICON;

	const body = document.createElement('div');
	body.className = 'msg__body';

	const head = document.createElement('header');
	head.className = 'msg__head';

	const author = document.createElement('span');
	author.className = 'msg__author';
	author.textContent = 'SevPilot';

	const severityEl = document.createElement('span');
	severityEl.className = 'sev-badge';
	severityEl.hidden = true;

	const timeEl = document.createElement('span');
	timeEl.className = 'msg__time';
	timeEl.textContent = formatClock();

	const modelEl = document.createElement('span');
	modelEl.className = 'msg__model';
	modelEl.hidden = true;

	head.append(author, severityEl, timeEl, modelEl);
	body.append(head);

	let statusEl = null;
	let statusLabel = null;
	let timerEl = null;

	if (spinner) {
		statusEl = document.createElement('div');
		statusEl.className = 'msg__status';

		const dot = document.createElement('span');
		dot.className = 'spinner';
		dot.setAttribute('aria-hidden', 'true');

		statusLabel = document.createElement('span');
		statusLabel.textContent = 'Triaging incident';

		timerEl = document.createElement('span');
		timerEl.className = 'msg__timer';
		timerEl.textContent = '0:00';

		statusEl.append(dot, statusLabel, timerEl);
		body.append(statusEl);
	}

	const contentEl = document.createElement('div');
	contentEl.className = 'msg__content md';

	const actionsEl = document.createElement('div');
	actionsEl.className = 'msg__actions';
	actionsEl.hidden = true;

	body.append(contentEl, actionsEl);
	article.append(avatar, body);
	els.messages.append(article);

	return { article, body, head, contentEl, actionsEl, severityEl, modelEl, timeEl, statusEl, statusLabel, timerEl, text: '' };
}

function addAssistantActions(article, getText) {
	const actions = article.querySelector('.msg__actions');
	if (!actions || actions.dataset.ready === 'true') return;
	actions.dataset.ready = 'true';
	actions.hidden = false;

	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'msg-action';
	button.innerHTML = `${COPY_ICON}<span>Copy</span>`;
	button.addEventListener('click', () => {
		void copyText(getText(), 'Analysis copied.');
	});
	actions.append(button);
}

function renderStoredMessages() {
	els.messages.replaceChildren();

	if (currentTruncated) {
		const note = document.createElement('p');
		note.className = 'chat-note';
		note.textContent = 'Older messages are hidden to keep this view fast. SevPilot still remembers the recent context of this incident.';
		els.messages.append(note);
	}

	for (const message of currentMessages) {
		const createdAt = Number.isFinite(message.createdAt) ? message.createdAt : Date.now();

		if (message.role === 'user') {
			appendUserMessage(message.content, createdAt);
			continue;
		}

		const view = createAssistantMessage({ spinner: false });
		view.timeEl.textContent = formatClock(createdAt);
		renderMarkdown(view.contentEl, message.content);
		setSeverityBadge(view.severityEl, message.severity || currentSeverity);

		const model = message.model || currentModel;
		if (model) {
			view.modelEl.textContent = shortModel(model);
			view.modelEl.hidden = false;
		}

		addAssistantActions(view.article, () => message.content);
	}

	scrollToLatest(true);
}

/* --------------------------------------------------------------------------
   Header, welcome, session list
   -------------------------------------------------------------------------- */

function showWelcome() {
	els.welcome.hidden = false;
}

function showConversation() {
	els.welcome.hidden = true;
}

function applyHeader() {
	const title = loadingSession ? 'Loading analysis…' : currentTitle || 'New analysis';
	els.sessionTitle.textContent = title;
	els.sessionTitle.title = title;

	if (loadingSession) {
		setSeverityBadge(els.severityBadge, null);
		els.sessionMeta.textContent = 'Fetching private session from Durable Objects';
	} else {
		setSeverityBadge(els.severityBadge, currentSeverity);

		if (streaming) {
			els.sessionMeta.textContent =
				currentMessageCount > 0
					? `${currentMessageCount} message${currentMessageCount === 1 ? '' : 's'} · analyzing incident…`
					: 'Streaming analysis · memory saves on completion';
		} else if (currentMessageCount < 1) {
			els.sessionMeta.textContent = 'Private session · memory on';
		} else {
			const parts = [
				`${currentMessageCount} message${currentMessageCount === 1 ? '' : 's'}`,
				`Updated ${formatRelative(currentUpdatedAt)}`,
			];
			if (currentModel) parts.push(shortModel(currentModel));
			els.sessionMeta.textContent = parts.join(' · ');
		}
	}

	const hasTranscript = currentMessageCount > 0;
	els.exportBtn.disabled = !hasTranscript || streaming || loadingSession;
	els.deleteBtn.disabled = !currentSessionId || !hasTranscript || streaming || loadingSession;
	els.menuBtn.setAttribute('aria-expanded', els.app.classList.contains('sidebar-open') ? 'true' : 'false');
}

function renderSessionList() {
	const entries = readIndex().sort((a, b) => b.updatedAt - a.updatedAt);
	els.sessionList.replaceChildren();
	els.sessionCount.textContent = String(entries.length);
	els.emptySessions.hidden = entries.length > 0;

	const fragment = document.createDocumentFragment();

	for (const entry of entries) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'session';
		button.dataset.id = entry.id;
		if (entry.id === currentSessionId) {
			button.classList.add('is-active');
			button.setAttribute('aria-current', 'true');
		}

		const top = document.createElement('span');
		top.className = 'session__top';

		const title = document.createElement('span');
		title.className = 'session__title';
		title.textContent = entry.title;
		title.title = entry.title;

		const dot = document.createElement('span');
		dot.className = 'session__dot';
		const level = severityNumber(entry.severity);
		if (level) dot.classList.add(`sev-${level}`);
		dot.setAttribute('aria-hidden', 'true');

		top.append(title, dot);

		const meta = document.createElement('span');
		meta.className = 'session__meta';
		const count = entry.messageCount > 0 ? ` · ${entry.messageCount} msg${entry.messageCount === 1 ? '' : 's'}` : '';
		meta.textContent = `${formatRelative(entry.updatedAt)}${count}`;

		button.append(top, meta);
		fragment.append(button);
	}

	els.sessionList.append(fragment);
}

function resetWorkspace({ clearPrompt = true } = {}) {
	currentSessionId = null;
	currentMessages = [];
	currentMessageCount = 0;
	currentTitle = null;
	currentSeverity = null;
	currentModel = null;
	currentUpdatedAt = null;
	currentTruncated = false;
	loadingSession = false;

	els.messages.replaceChildren();
	showWelcome();
	applyHeader();
	renderSessionList();
	closeSidebar();

	if (clearPrompt) {
		els.prompt.value = '';
		resizePrompt();
	}
	updateComposer();
}

/* --------------------------------------------------------------------------
   Routing & sessions
   -------------------------------------------------------------------------- */

function baseUrl() {
	return location.pathname + location.search;
}

function cancelActiveStream() {
	const turn = activeTurn;
	const controller = activeController;
	if (turn) turn.cancelled = true;
	if (controller) controller.abort();
	activeController = null;
	activeTurn = null;
	streaming = false;
	updateComposer();
}

function startNewSession({ push = true, focus = true } = {}) {
	if (streaming) {
		toast('Stop the current analysis before starting a new one.', 'error');
		return;
	}

	loadToken += 1;
	resetWorkspace();

	if (push) {
		history.pushState({ sevpilot: true }, '', baseUrl());
	}

	if (focus) els.prompt.focus();
}

function sessionIdFromHash() {
	const match = /^#\/s\/([^/?#]+)$/.exec(location.hash || '');
	if (!match) return null;
	return UUID_RE.test(match[1]) ? match[1] : null;
}

function routeFromLocation() {
	cancelActiveStream();
	const id = sessionIdFromHash();

	if (id) {
		if (id === currentSessionId && !loadingSession) {
			closeSidebar();
			return;
		}
		void openSession(id, { push: false });
		return;
	}

	if (location.hash) {
		history.replaceState({ sevpilot: true }, '', baseUrl());
	}
	startNewSession({ push: false, focus: false });
}

async function openSession(id, { push = false } = {}) {
	if (!UUID_RE.test(id)) {
		startNewSession({ push: false, focus: false });
		return;
	}

	cancelActiveStream();
	closeSidebar();

	if (push) {
		history.pushState({ sevpilot: true }, '', `${baseUrl()}#/s/${id}`);
	}

	const token = ++loadToken;
	loadingSession = true;
	currentSessionId = id;
	currentMessages = [];
	currentMessageCount = 0;
	currentTitle = null;
	currentSeverity = null;
	currentModel = null;
	currentUpdatedAt = null;
	currentTruncated = false;

	const loading = document.createElement('div');
	loading.className = 'chat-loading';
	const spinner = document.createElement('span');
	spinner.className = 'spinner';
	spinner.setAttribute('aria-hidden', 'true');
	const loadingText = document.createElement('span');
	loadingText.textContent = 'Loading incident memory…';
	loading.append(spinner, loadingText);
	els.messages.replaceChildren(loading);
	showConversation();
	applyHeader();
	updateComposer();

	try {
		const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
			headers: { Accept: 'application/json' },
			cache: 'no-store',
		});

		if (!response.ok) {
			const details = await response.json().catch(() => null);
			throw new Error(details?.error?.message || `Session request failed with status ${response.status}.`);
		}

		const data = await response.json();
		if (token !== loadToken) return;

		currentMessages = Array.isArray(data.messages)
			? data.messages.filter(
					(message) =>
						message &&
						(message.role === 'user' || message.role === 'assistant') &&
						typeof message.content === 'string',
				)
			: [];
		currentMessageCount = Number.isFinite(data.messageCount) ? data.messageCount : currentMessages.length;
		currentTitle = typeof data.title === 'string' && data.title.trim() ? data.title : null;
		currentSeverity = typeof data.severity === 'string' ? data.severity : null;
		currentModel = typeof data.model === 'string' ? data.model : null;
		currentUpdatedAt = Number.isFinite(data.updatedAt) ? data.updatedAt : null;
		currentTruncated = Boolean(data.truncated);
		loadingSession = false;

		if (currentMessageCount > 0) {
			renderStoredMessages();
			showConversation();
			cacheCurrentSession();
			announce('Analysis loaded.');
		} else {
			removeFromIndex(id);
			els.messages.replaceChildren();
			showWelcome();
		}

		renderSessionList();
		applyHeader();
		updateComposer();
	} catch (error) {
		if (token !== loadToken) return;
		loadingSession = false;
		history.replaceState({ sevpilot: true }, '', baseUrl());
		resetWorkspace();
		toast(error instanceof Error ? error.message : 'Could not load that analysis.', 'error');
	}
}

function openDeleteDialog() {
	if (!currentSessionId || streaming || loadingSession || currentMessageCount < 1) return;

	els.deleteCopy.textContent = `This removes "${currentTitle || 'this analysis'}" and its Durable Object storage. This cannot be undone.`;
	els.deleteConfirm.disabled = false;
	els.deleteDialog.showModal();
}

async function deleteCurrentSession() {
	const id = currentSessionId;
	if (!id) return;

	const label = els.deleteConfirm.textContent;
	els.deleteConfirm.disabled = true;
	els.deleteConfirm.textContent = 'Deleting…';

	try {
		const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			headers: { Accept: 'application/json' },
		});
		if (!response.ok) {
			const details = await response.json().catch(() => null);
			throw new Error(details?.error?.message || `Delete failed with status ${response.status}.`);
		}

		removeFromIndex(id);
		els.deleteDialog.close();
		loadToken += 1;
		history.replaceState({ sevpilot: true }, '', baseUrl());
		resetWorkspace();
		toast('Analysis deleted.', 'success');
		announce('Analysis deleted.');
	} catch (error) {
		toast(error instanceof Error ? error.message : 'Could not delete this analysis.', 'error');
	} finally {
		els.deleteConfirm.disabled = false;
		els.deleteConfirm.textContent = label;
	}
}

function exportMarkdown() {
	if (currentMessages.length === 0) {
		toast('There is no analysis to export yet.', 'error');
		return;
	}

	const title = currentTitle || 'SevPilot incident analysis';
	const lines = [
		`# ${title}`,
		'',
		`> SevPilot analysis${currentSeverity ? ` · ${currentSeverity}` : ''}${currentModel ? ` · ${shortModel(currentModel)}` : ''}`,
		`> Exported ${new Date().toLocaleString()}`,
		'',
		'---',
		'',
	];

	for (const message of currentMessages) {
		lines.push(message.role === 'user' ? '## Incident input' : '## SevPilot analysis');
		lines.push('', message.content.trim(), '');
	}

	const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
	const url = URL.createObjectURL(blob);
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
	const stamp = new Date().toISOString().slice(0, 10);
	const anchor = document.createElement('a');
	anchor.href = url;
	anchor.download = `sevpilot-${slug || 'incident'}-${stamp}.md`;
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	toast('Exported analysis as Markdown.', 'success');
}

/* --------------------------------------------------------------------------
   Composer state
   -------------------------------------------------------------------------- */

function resizePrompt() {
	const prompt = els.prompt;
	prompt.style.height = 'auto';
	const maxHeight = Math.min(220, Math.round(window.innerHeight * 0.32));
	prompt.style.height = `${Math.min(prompt.scrollHeight, maxHeight)}px`;
}

function updateComposer() {
	const length = els.prompt.value.length;
	els.charCount.textContent = `${length.toLocaleString()} / ${MAX_CHARS.toLocaleString()}`;
	els.charCount.classList.toggle('is-warn', length > MAX_CHARS * 0.9 && length <= MAX_CHARS);
	els.charCount.classList.toggle('is-over', length > MAX_CHARS);

	const label = els.sendBtn.querySelector('.send-btn__label');
	if (label) label.textContent = streaming ? 'Stop' : 'Analyze';
	els.sendBtn.classList.toggle('is-stop', streaming);
	els.sendBtn.setAttribute('aria-label', streaming ? 'Stop analysis' : 'Analyze incident');
	els.sendBtn.disabled = loadingSession ? true : streaming ? false : length === 0;
	els.composer.classList.toggle('is-busy', streaming);
}

function setStreaming(value) {
	streaming = value;
	updateComposer();
}

/* --------------------------------------------------------------------------
   Streaming
   -------------------------------------------------------------------------- */

class TurnError extends Error {
	constructor(message, { retryable = true } = {}) {
		super(message);
		this.name = 'TurnError';
		this.retryable = retryable;
	}
}

function createStreamRenderer(element) {
	let timer = 0;
	let lastAt = 0;
	let pending = '';

	const draw = () => {
		timer = 0;
		if (!pending) return;
		renderMarkdown(element, pending);
		lastAt = performance.now();
		scrollToLatest();
	};

	return {
		update(text) {
			pending = text;
			if (timer) return;
			const delay = Math.max(40, 90 - (performance.now() - lastAt));
			timer = window.setTimeout(draw, delay);
		},
		flush(text) {
			if (typeof text === 'string') pending = text;
			if (timer) {
				window.clearTimeout(timer);
				timer = 0;
			}
			if (!pending) return;
			renderMarkdown(element, pending);
			lastAt = performance.now();
		},
	};
}

function parseSeverity(text) {
	const section = /##\s*Severity\b([\s\S]{0,500})/i.exec(text)?.[1] ?? text.slice(0, 800);
	const match = /\bSEV[\s-]?([1-4])\b/i.exec(section) ?? /\bP([1-4])\b/.exec(section);
	return match ? `SEV${match[1]}` : null;
}

function parseSseBlock(block) {
	let event = 'message';
	const data = [];

	for (const rawLine of block.split('\n')) {
		if (!rawLine || rawLine.startsWith(':')) continue;
		const colon = rawLine.indexOf(':');
		const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
		let value = colon === -1 ? '' : rawLine.slice(colon + 1);
		if (value.startsWith(' ')) value = value.slice(1);

		if (field === 'event') event = value;
		else if (field === 'data') data.push(value);
	}

	if (data.length === 0) return null;

	let payload = null;
	try {
		payload = JSON.parse(data.join('\n'));
	} catch {
		payload = null;
	}
	return { event, payload };
}

async function readSse(body, onEvent) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let stopped = false;

	try {
		while (!stopped) {
			const { done, value } = await reader.read();
			if (done) break;

			buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

			let separator = buffer.indexOf('\n\n');
			while (separator !== -1) {
				const block = buffer.slice(0, separator);
				buffer = buffer.slice(separator + 2);
				const parsed = parseSseBlock(block);
				if (parsed && onEvent(parsed) === false) {
					stopped = true;
					break;
				}
				separator = buffer.indexOf('\n\n');
			}
		}

		if (!stopped) {
			buffer += decoder.decode();
			const parsed = parseSseBlock(buffer);
			if (parsed) onEvent(parsed);
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// The stream is already closed.
		}
	}
}

async function readHttpError(response) {
	let message = response.status === 429 ? 'Too many analyses. Try again in a minute.' : 'The analysis request failed. Please try again.';
	let retryable = response.status === 429 || response.status >= 500;

	try {
		const body = await response.json();
		if (body && typeof body.error?.message === 'string') message = body.error.message;
		if (body?.error?.code === 'ai_not_configured') retryable = false;
	} catch {
		// Not JSON; keep the friendly default.
	}

	return { message, retryable };
}

function clearTransientTurns() {
	for (const node of els.messages.querySelectorAll('.msg.is-transient')) {
		node.remove();
	}
}

function ensureSession(promptText) {
	if (!currentSessionId) {
		currentSessionId = createUuid();
		history.pushState({ sevpilot: true }, '', `${baseUrl()}#/s/${currentSessionId}`);
	}
	if (!currentTitle) currentTitle = deriveTitle(promptText);
}

function handleSubmit(event) {
	event.preventDefault();

	if (loadingSession) return;

	if (streaming) {
		stopActiveStream();
		return;
	}

	const message = els.prompt.value.trim();
	if (!message) return;

	if (message.length > MAX_CHARS) {
		toast(`Messages are limited to ${MAX_CHARS.toLocaleString()} characters.`, 'error');
		return;
	}

	els.prompt.value = '';
	resizePrompt();
	updateComposer();
	ensureSession(message);
	startTurn(message);
}

function startTurn(promptText) {
	if (streaming || loadingSession) return;

	clearTransientTurns();
	ensureSession(promptText);

	stickToBottom = true;
	const userEl = appendUserMessage(promptText, Date.now(), { transient: true });
	showConversation();

	const turn = createAssistantMessage();
	turn.article.classList.add('is-transient');
	turn.userEl = userEl;
	turn.prompt = promptText;
	turn.startedAt = Date.now();

	applyHeader();
	scrollToLatest(true);
	void streamTurn(promptText, turn);
}

function stopActiveStream() {
	if (!activeController && !activeTurn) return;
	if (activeTurn) {
		activeTurn.stopRequested = true;
		if (activeTurn.statusLabel) activeTurn.statusLabel.textContent = 'Stopping';
	}
	if (activeController) activeController.abort();
}

async function streamTurn(promptText, turn) {
	const controller = new AbortController();
	const renderer = createStreamRenderer(turn.contentEl);
	turn.renderer = renderer;
	activeController = controller;
	activeTurn = turn;

	setStreaming(true);
	applyHeader();

	const startedAt = Date.now();
	const timer = window.setInterval(() => {
		if (turn.timerEl) turn.timerEl.textContent = formatDuration(Date.now() - startedAt);
	}, 500);

	let donePayload = null;

	try {
		const response = await fetch('/api/chat', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'text/event-stream',
			},
			body: JSON.stringify({ sessionId: currentSessionId, message: promptText }),
			signal: controller.signal,
		});

		if (!response.ok) {
			const details = await readHttpError(response);
			throw new TurnError(details.message, { retryable: details.retryable });
		}
		if (!response.body) {
			throw new TurnError('The analysis stream was empty. Please try again.');
		}

		await readSse(response.body, ({ event, payload }) => {
			if (event === 'meta') {
				const model = payload && typeof payload.model === 'string' ? payload.model : null;
				if (model) {
					currentModel = model;
					turn.modelEl.textContent = shortModel(model);
					turn.modelEl.hidden = false;
				}
				els.providerName.textContent =
					payload?.provider === 'openai' ? 'OpenAI' : payload?.provider === 'workers-ai' ? 'Cloudflare Workers AI' : els.providerName.textContent;
				els.runtimeDot.classList.remove('is-error');
				els.runtimeDot.classList.add('is-ready');
				return true;
			}

			if (event === 'delta') {
				const text = payload && typeof payload.text === 'string' ? payload.text : '';
				if (!text) return true;
				turn.text += text;
				if (!turn.firstToken) {
					turn.firstToken = true;
					if (turn.statusLabel) turn.statusLabel.textContent = 'Writing analysis';
				}
				renderer.update(turn.text);
				return true;
			}

			if (event === 'done') {
				donePayload = payload;
				return false;
			}

			if (event === 'error') {
				throw new TurnError(
					payload && typeof payload.message === 'string' ? payload.message : 'The analysis failed. Please try again.',
					{ retryable: payload?.retryable !== false },
				);
			}

			return true;
		});

		if (!donePayload) {
			throw new TurnError('The stream ended before SevPilot finished. Please retry.', { retryable: true });
		}
		if (!turn.text.trim()) {
			throw new TurnError('The AI returned an empty report. Please retry.', { retryable: true });
		}

		finalizeTurn(turn, donePayload, promptText);
	} catch (error) {
		if (turn.cancelled) return;

		const aborted = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
		if (aborted) {
			showTurnFailure(turn, {
				stopped: true,
				message: 'The stream was stopped before SevPilot finished. This turn was not saved.',
				retryable: true,
			});
		} else {
			showTurnFailure(turn, {
				message: error instanceof Error ? error.message : 'The analysis failed. Check your connection and try again.',
				retryable: error instanceof TurnError ? error.retryable : true,
			});
		}
	} finally {
		window.clearInterval(timer);
		turn.statusEl?.remove();
		turn.article.classList.remove('is-streaming');
		if (!turn.failed) renderer.flush(turn.text);

		if (activeController === controller) {
			activeController = null;
			activeTurn = null;
			setStreaming(false);
			applyHeader();
			updateComposer();
		}
	}
}

function finalizeTurn(turn, payload, promptText) {
	turn.completed = true;
	turn.text = turn.text.trim();
	turn.statusEl?.remove();
	turn.article.classList.remove('is-streaming');
	renderMarkdown(turn.contentEl, turn.text);

	const severity = severityNumber(payload?.severity) ? payload.severity : parseSeverity(turn.text);
	setSeverityBadge(turn.severityEl, severity);

	if (payload?.model) {
		currentModel = payload.model;
		turn.modelEl.textContent = shortModel(payload.model);
		turn.modelEl.hidden = false;
	}
	turn.timeEl.textContent = formatClock();

	addAssistantActions(turn.article, () => turn.text);
	turn.article.classList.remove('is-transient');
	turn.userEl?.classList.remove('is-transient');

	const now = Date.now();
	currentMessages.push(
		{ role: 'user', content: promptText, createdAt: turn.startedAt || now },
		{ role: 'assistant', content: turn.text, createdAt: now, severity, model: payload?.model || currentModel },
	);

	currentMessageCount = Number.isFinite(payload?.messageCount) ? payload.messageCount : currentMessages.length;
	currentSeverity = severity;
	currentUpdatedAt = now;
	if (!currentTitle) currentTitle = deriveTitle(promptText);

	cacheCurrentSession();
	renderSessionList();
	applyHeader();
	announce('Analysis complete.');
}

function showTurnFailure(turn, { stopped = false, message = '', retryable = true } = {}) {
	turn.failed = true;
	turn.statusEl?.remove();
	turn.article.classList.remove('is-streaming');
	turn.renderer?.flush(turn.text);

	const box = document.createElement('div');
	box.className = 'msg__error';
	if (stopped) box.classList.add('is-muted');

	const title = document.createElement('p');
	title.className = 'msg__error-title';
	title.innerHTML =
		'<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 3.2 18 17H2L10 3.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10 8v3.6M10 14.2h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
	const titleText = document.createElement('span');
	titleText.textContent = stopped ? 'Analysis stopped' : 'Analysis failed';
	title.append(titleText);

	const text = document.createElement('p');
	text.className = 'msg__error-text';
	text.textContent = message;

	box.append(title, text);

	if (turn.text.trim()) {
		const note = document.createElement('p');
		note.className = 'msg__note';
		note.textContent = 'The partial output above was not saved to this incident.';
		box.append(note);
	}

	if (retryable) {
		const retry = document.createElement('button');
		retry.type = 'button';
		retry.className = 'retry-btn';
		retry.textContent = 'Retry analysis';
		retry.addEventListener('click', () => {
			if (streaming || loadingSession) {
				toast('An analysis is already running.', 'error');
				return;
			}
			const prompt = turn.prompt;
			turn.article.remove();
			turn.userEl?.remove();
			startTurn(prompt);
		});
		box.append(retry);
	}

	turn.contentEl.append(box);
	scrollToLatest();
	announce(stopped ? 'Analysis stopped.' : 'Analysis failed.');
}

/* --------------------------------------------------------------------------
   Attachments
   -------------------------------------------------------------------------- */

async function attachLogFile(file) {
	if (!file) return;
	if (streaming) {
		toast('Stop the current analysis before attaching another log.', 'error');
		return;
	}

	const name = file.name || 'attachment.log';
	const allowedExtension = /\.(log|txt|json|ya?ml|csv|out|err|md)$/i.test(name);
	const allowedType = file.type.startsWith('text/') || file.type === 'application/json';
	if (!allowedExtension && !allowedType) {
		toast('Attach a text-based log (.log, .txt, .json, .yaml, .csv).', 'error');
		return;
	}
	if (file.size > 2 * 1024 * 1024) {
		toast('That file is larger than 2 MB. Paste the relevant excerpt instead.', 'error');
		return;
	}

	let text = '';
	try {
		text = await file.text();
	} catch {
		toast('Could not read that file.', 'error');
		return;
	}

	if (!text.trim()) {
		toast('That file is empty.', 'error');
		return;
	}
	if (text.includes('\u0000')) {
		toast('That looks like a binary file. Attach a text log.', 'error');
		return;
	}

	const block = `[Attached log: ${name} · ${formatBytes(file.size)}]\n${text.trim()}`;
	const existing = els.prompt.value.trimEnd();
	const combined = existing ? `${existing}\n\n${block}` : block;

	if (combined.length > MAX_CHARS) {
		const suffix = '\n… [log truncated to fit]';
		els.prompt.value = `${combined.slice(0, MAX_CHARS - suffix.length)}${suffix}`;
		toast('The log was trimmed to the 32,000 character limit.', 'info');
	} else {
		els.prompt.value = combined;
		toast(`Attached ${name}.`, 'success', 2400);
	}

	resizePrompt();
	updateComposer();
	els.prompt.focus();
}

function hasDraggedFiles(event) {
	const types = event.dataTransfer?.types;
	if (!types) return false;
	return Array.from(types).includes('Files');
}

/* --------------------------------------------------------------------------
   Sidebar & connection status
   -------------------------------------------------------------------------- */

function openSidebar() {
	els.app.classList.add('sidebar-open');
	els.scrim.hidden = false;
	els.menuBtn.setAttribute('aria-expanded', 'true');
}

function closeSidebar() {
	els.app.classList.remove('sidebar-open');
	els.scrim.hidden = true;
	els.menuBtn.setAttribute('aria-expanded', 'false');
}

function toggleSidebar() {
	if (els.app.classList.contains('sidebar-open')) closeSidebar();
	else openSidebar();
}

async function refreshHealth() {
	try {
		const response = await fetch('/api/health', { cache: 'no-store', headers: { Accept: 'application/json' } });
		if (!response.ok) throw new Error('Health check failed.');
		const data = await response.json();

		const configured = data.provider === 'workers-ai' || data.provider === 'openai';
		els.runtimeDot.classList.toggle('is-ready', configured);
		els.runtimeDot.classList.toggle('is-error', !configured);

		if (data.provider === 'openai') {
			els.providerName.textContent = 'OpenAI';
		} else if (data.provider === 'workers-ai') {
			els.providerName.textContent = 'Cloudflare Workers AI';
		} else {
			els.providerName.textContent = 'AI not configured';
		}

		els.modelName.textContent = data.model ? shortModel(data.model) : configured ? 'model unavailable' : 'add an AI binding';
		els.modelName.title = data.providerLabel || '';

		if (data.model && !currentModel) currentModel = data.model;
	} catch {
		els.runtimeDot.classList.remove('is-ready');
		els.runtimeDot.classList.add('is-error');
		els.providerName.textContent = 'AI endpoint unreachable';
		els.modelName.textContent = 'send to retry';
	}
}

/* --------------------------------------------------------------------------
   Events & boot
   -------------------------------------------------------------------------- */

function wireEvents() {
	els.newSessionBtn.addEventListener('click', () => startNewSession());
	els.menuBtn.addEventListener('click', toggleSidebar);
	els.scrim.addEventListener('click', closeSidebar);

	els.composer.addEventListener('submit', handleSubmit);

	els.prompt.addEventListener('input', () => {
		resizePrompt();
		updateComposer();
	});

	els.prompt.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			els.composer.requestSubmit();
		}
	});

	els.attachBtn.addEventListener('click', () => els.fileInput.click());

	els.fileInput.addEventListener('change', () => {
		const file = els.fileInput.files && els.fileInput.files[0];
		els.fileInput.value = '';
		if (file) void attachLogFile(file);
	});

	els.exportBtn.addEventListener('click', exportMarkdown);
	els.deleteBtn.addEventListener('click', openDeleteDialog);
	els.deleteCancel.addEventListener('click', () => els.deleteDialog.close());
	els.deleteConfirm.addEventListener('click', () => void deleteCurrentSession());

	els.deleteDialog.addEventListener('click', (event) => {
		if (event.target === els.deleteDialog) els.deleteDialog.close();
	});

	els.sessionList.addEventListener('click', (event) => {
		const button = event.target.closest('.session');
		if (!button) return;
		const id = button.dataset.id;
		if (!id) return;
		closeSidebar();
		if (id === currentSessionId && !loadingSession) return;
		void openSession(id, { push: true });
	});

	els.welcome.addEventListener('click', (event) => {
		const button = event.target.closest('[data-sample]');
		if (!button) return;
		const sample = SAMPLE_INCIDENTS[button.dataset.sample];
		if (!sample) return;
		if (streaming || loadingSession) {
			toast('An analysis is already running.', 'error');
			return;
		}
		els.prompt.value = sample;
		resizePrompt();
		updateComposer();
		els.composer.requestSubmit();
	});

	els.chat.addEventListener(
		'scroll',
		() => {
			stickToBottom = els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight < 140;
		},
		{ passive: true },
	);

	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' && !els.deleteDialog.open) closeSidebar();
	});

	window.addEventListener('resize', () => {
		if (window.innerWidth > 860) closeSidebar();
		resizePrompt();
	});

	window.addEventListener('popstate', routeFromLocation);

	window.addEventListener('beforeunload', (event) => {
		if (!streaming) return;
		event.preventDefault();
		event.returnValue = '';
	});

	window.addEventListener('dragenter', (event) => {
		if (!hasDraggedFiles(event)) return;
		event.preventDefault();
		dragDepth += 1;
		els.dropOverlay.hidden = false;
	});

	window.addEventListener('dragover', (event) => {
		if (!hasDraggedFiles(event)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
		els.dropOverlay.hidden = false;
	});

	window.addEventListener('dragleave', (event) => {
		if (!hasDraggedFiles(event)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0 || !event.relatedTarget) {
			dragDepth = 0;
			els.dropOverlay.hidden = true;
		}
	});

	window.addEventListener('drop', (event) => {
		if (!hasDraggedFiles(event)) return;
		event.preventDefault();
		dragDepth = 0;
		els.dropOverlay.hidden = true;
		const file = event.dataTransfer?.files?.[0];
		if (file) void attachLogFile(file);
	});
}

function init() {
	wireEvents();
	renderSessionList();
	updateComposer();
	resizePrompt();
	refreshHealth();
	routeFromLocation();
}

init();
