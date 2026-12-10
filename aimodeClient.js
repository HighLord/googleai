import { chromium } from 'playwright';
import { SELECTORS } from './selectors.js';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { RequestLimiter } from './requestLimiter.js';
import {
	planMessageParts,
	wrapPart,
	wrapSinglePrompt,
	pickRandomFramingVariant,
	INTERMEDIATE_FRAMING_COUNT,
	FINAL_FRAMING_COUNT,
	SINGLE_FRAMING_COUNT
} from './promptChunker.js';
import { renderToolsBlock } from './toolBridge.js';
import { BatchJob, extractInterimText, renderNotes, stripHermesWrapper } from './batchSteering.js';
import { UsageLimitError, SessionExpiredError, isLimitText, isSessionExpiredText } from './usageLimit.js';

export { UsageLimitError, SessionExpiredError };

const AIMODE_URL = process.env.AIMODE_URL || 'https://www.google.com/aimode';

// Relative to the working directory, so it stays inside the project on any OS.
// Docker sets USER_DATA_DIR explicitly, and its WORKDIR is /app, so it is unaffected.
const DEFAULT_USER_DATA_DIR = path.resolve('data', 'sessions', 'google-profile');

// Google may shorten a long prompt in the turn header; only prefixes at least
// this long are accepted as a match for the sent message.
const MIN_TRUNCATED_PREFIX_LENGTH = 20;
// Headless browsers cannot be solved by hand, so refuse new requests for a while
// instead of hammering Google while a CAPTCHA is outstanding.
const CAPTCHA_COOLDOWN_MS = 60000;
const CAPTCHA_PATH_PREFIX = '/sorry/';
const CAPTCHA_MESSAGE =
	'Google is asking for a CAPTCHA. Run with HEADLESS=false, solve it in the browser window, then retry.';

// A very long answer (hundreds of lines of code) can take many minutes to type out, so
// the wait is not a fixed total. It fails when nothing on the page changes for
// COMPLETION_IDLE_TIMEOUT_MS (restarted by every new piece of text), or at the absolute
// ceiling COMPLETION_TIMEOUT_MS as a last resort against a page that never settles.
const COMPLETION_TIMEOUT_MS = readMsEnv('COMPLETION_TIMEOUT_MS', 600000);
const COMPLETION_IDLE_TIMEOUT_MS = readMsEnv('COMPLETION_IDLE_TIMEOUT_MS', 120000);
// Google can pause for several seconds in the middle of a long code block. Once the
// answer is at least LONG_ANSWER_CHARS long, the "text stopped changing" waits below
// are multiplied by LONG_ANSWER_STABLE_FACTOR so a pause is not taken for the end.
const LONG_ANSWER_CHARS = readMsEnv('LONG_ANSWER_CHARS', 3000);
const LONG_ANSWER_STABLE_FACTOR = Math.max(1, readMsEnv('LONG_ANSWER_STABLE_FACTOR', 3));
const COMPLETION_POLL_INTERVAL_MS = 300;
// Opening a chat: how long the AI Mode page may take to load and show its prompt box.
// Generous because a slow network is the usual reason this fails. Override with PAGE_LOAD_TIMEOUT_MS.
const PAGE_LOAD_TIMEOUT_MS = readMsEnv('PAGE_LOAD_TIMEOUT_MS', 50000);
// Sending a message: how long to wait for the prompt box and the send button to be usable.
const UI_WAIT_TIMEOUT_MS = readMsEnv('UI_WAIT_TIMEOUT_MS', 30000);
// Text must stop changing this long once Google announces the answer is ready.
// Google can announce "ready" before trailing content (code blocks, lists) has
// rendered, so this is deliberately generous. Override with READY_STABLE_MS.
const READY_SIGNAL_STABLE_MS = readMsEnv('READY_STABLE_MS', 2500);
// Without a trusted ready announcement, the text must stay unchanged this long.
// Long prompts can be sent as several wrapped messages in one chat. Off unless
// CHUNK_THRESHOLD_CHARS is set (prompts longer than that are split).
const CHUNK_THRESHOLD_CHARS = readMsEnv('CHUNK_THRESHOLD_CHARS', 0);
const CHUNK_SIZE_WORDS = Math.max(50, readMsEnv('CHUNK_SIZE_WORDS', 600));
// Minimum time between the start of one chunk and the start of the next.
const CHUNK_INTERVAL_MS = readMsEnv('CHUNK_INTERVAL_MS', 3500);
const CHUNK_END_KEYWORD = process.env.CHUNK_END_KEYWORD || '<<END_OF_MESSAGE>>';

// Google answers an over-long message with a notice that is not in the reply
// element, so without this the wait would run until the completion timeout. The text
// is locale dependent: set TOO_LONG_PATTERN (a regex source) if yours differs.
const TOO_LONG_PATTERN = process.env.TOO_LONG_PATTERN || 'message is too long|try shortening it';
// Optional extra cap on the characters in one chunk; 0 (default) = only CHUNK_SIZE_WORDS applies.
const CHUNK_MAX_CHARS = readMsEnv('CHUNK_MAX_CHARS', 0);

// How long the "New thread" button may take to appear and clear the conversation.
const NEW_THREAD_BUTTON_TIMEOUT_MS = readMsEnv('NEW_THREAD_BUTTON_TIMEOUT_MS', 8000);

const FALLBACK_STABLE_MS = readMsEnv('FALLBACK_STABLE_MS', 12000);
// How many times a request is retried in a fresh tab after Google says the session timed out.
const SESSION_EXPIRED_RETRIES = readMsEnv('SESSION_EXPIRED_RETRIES', 1);
// REFRESH_ON_SESSION_TIMEOUT=true (default): on "Your session timed out", reload the same tab and wait
// for the page to send the prompt again by itself instead of opening a new tab and resending.
const isRefreshOnSessionTimeout = () => String(process.env.REFRESH_ON_SESSION_TIMEOUT ?? 'true').trim().toLowerCase() !== 'false';
// Matches Google's "Your session timed out. Refreshing the page should fix that." notice when it is
// the last thing in the turn or on the page (it is not always inside the reply element). The text
// before it is not checked, so a prompt that merely quotes the notice does not trigger it.
const SESSION_NOTICE_PATTERN = process.env.SESSION_NOTICE_PATTERN || 'session (?:has )?timed out';
// How many times one send may be recovered by refreshing the tab.
const SESSION_REFRESH_ATTEMPTS = readMsEnv('SESSION_REFRESH_ATTEMPTS', 2);
// After a refresh, how long to wait for the page to send the prompt by itself before sending it again.
const SESSION_AUTOSEND_WAIT_MS = readMsEnv('SESSION_AUTOSEND_WAIT_MS', 15000);
// When Google shows its usage-limit notice, closing the whole browser and starting it
// again normally clears it. This is how many times one request may do that before the
// pause is kept. 0 turns it off.
const LIMIT_BROWSER_RESETS = readMsEnv('LIMIT_BROWSER_RESETS', 1);
// By default a limit notice never blocks later requests: each one is sent to Google, which
// is the only one that knows whether the limit is still on, and a normal answer clears the
// flag. Set LIMIT_BLOCK_REQUESTS=true to refuse requests until the announced reset time.
const LIMIT_BLOCK_REQUESTS = String(process.env.LIMIT_BLOCK_REQUESTS ?? '').toLowerCase() === 'true';
// A CAPTCHA in a visible browser is waited for this long, then the interrupted message
// is sent again in the same tab. After CAPTCHA_RESEND_ATTEMPTS the request gives up.
const CAPTCHA_SOLVE_TIMEOUT_MS = readMsEnv('CAPTCHA_SOLVE_TIMEOUT_MS', 300000);
const CAPTCHA_RESEND_ATTEMPTS = readMsEnv('CAPTCHA_RESEND_ATTEMPTS', 3);
const CAPTCHA_POLL_INTERVAL_MS = 1000;
// A request cut short because another request restarted the browser is retried this often.
const INTERRUPTED_RETRIES = 1;
// Set DEBUG_ANSWER=true to log how much of each answer is dropped by cleanup.
const DEBUG_ANSWER = String(process.env.DEBUG_ANSWER ?? '').toLowerCase() === 'true';
// Set DELETE_NID_COOKIE=true to delete Google's "NID" cookie once per new API chat, before its first send.
// KEEP_BROWSER_ON_LIMIT=true (default): when Google shows the usage-limit notice, do not restart
// the browser and do not close the tab that hit it.
const isKeepOnLimit = () => String(process.env.KEEP_BROWSER_ON_LIMIT ?? 'true').trim().toLowerCase() !== 'false';
const isNidDeletionEnabled = () => String(process.env.DELETE_NID_COOKIE ?? '').trim().toLowerCase() === 'true';
// NEW_THREAD_IN_SAME_TAB=true: instead of opening a new tab for every chat, a finished tab is kept
// and its "New thread" button is clicked. Read on every use, so editing it needs no restart of the client.
const isNewThreadInSameTab = () => String(process.env.NEW_THREAD_IN_SAME_TAB ?? '').trim().toLowerCase() === 'true';
// With NEW_THREAD_IN_SAME_TAB on and DELETE_NID_COOKIE=true, the NID cookie is deleted and the page
// refreshed once every this many chats (each chat counts, not each batch of messages). Minimum 1.
const nidResetEveryChats = () => {
	const parsed = Number.parseInt(process.env.NID_RESET_EVERY_CHATS ?? '', 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : 5;
};

// Matches Google's "Something went wrong and an AI response wasn't generated." failure notice.
const GENERATION_ERROR_PATTERN =
	process.env.GENERATION_ERROR_PATTERN || "something went wrong.{0,80}(?:ai response wasn'?t generated|wasn'?t generated)";
// Matches Google's "It looks like there's no response available for this search. Try asking something else." notice.
const NO_RESPONSE_PATTERN =
	process.env.NO_RESPONSE_PATTERN || 'no response available for this search(?:.{0,40}try asking something else)?';
// Both notices mean Google produced no answer, so they share one detection and retry path.
const FAILED_GENERATION_PATTERN = `${GENERATION_ERROR_PATTERN}|${NO_RESPONSE_PATTERN}`;
// How many times a failed NON-final batch is resent in the same chat with a different random framing.
// When they are used up, sending simply continues with the next batch.
const GENERATION_ERROR_RETRIES = readMsEnv('GENERATION_ERROR_RETRIES', 5);
// The final batch (or an unchunked prompt, or a steering message) carries the real question, so it is
// resent with different framings this many times before the failure is reported to the caller.
const GENERATION_ERROR_FINAL_RETRIES = readMsEnv('GENERATION_ERROR_FINAL_RETRIES', 10);
// How long an interrupted mid-batch chat tab is kept open waiting for a steering request.
const STEER_HANDOFF_TTL_MS = readMsEnv('STEER_HANDOFF_TTL_MS', 15000);
// Steering protocol. A steering request never aborts the chunk that is in flight: it asks the
// running request to pause, and the pause happens as soon as that chunk has been acknowledged.
// Only if the chunk takes longer than this is it cancelled (last resort).
const STEER_PAUSE_MAX_MS = readMsEnv('STEER_PAUSE_MAX_MS', 25000);
// STEER_ENABLED=false turns steering off: every request then simply waits in line.
const isSteeringEnabled = () => String(process.env.STEER_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
// What the client of a paused request receives. It is a normal, successful reply (not a 499),
// because the newer steering request carries the real answer.
const SUPERSEDED_REPLY_TEXT = 'This request was superseded by a newer message in the same conversation.';

function readMsEnv(name, fallback) {
	const parsed = Number.parseInt(process.env[name] ?? '', 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
// Announced through an off-screen aria-live region; locale-dependent, so it is
// only an accelerator and never the sole completion signal.
const READY_ANNOUNCEMENT_TEXT = 'ai mode response is ready';

export class CaptchaRequiredError extends Error {
	constructor() {
		super(CAPTCHA_MESSAGE);
		this.name = 'CaptchaRequiredError';
	}
}

export class MessageTooLongError extends Error {
	constructor() {
		super('Google AI Mode rejected the message as too long.');
		this.name = 'MessageTooLongError';
	}
}

export class CompletionTimeoutError extends Error {
	constructor(timeoutMs, reason = '') {
		super(`AI Mode response did not complete within ${timeoutMs}ms${reason}`);
		this.name = 'CompletionTimeoutError';
	}
}

export class GenerationFailedError extends Error {
	constructor(notice = "Something went wrong and an AI response wasn't generated.") {
		const cleaned = String(notice ?? '').replace(/\s+/g, ' ').trim();
		super(cleaned || "Something went wrong and an AI response wasn't generated.");
		this.name = 'GenerationFailedError';
		this.notice = this.message;
	}
}

export class RequestAbortedError extends Error {
	constructor(message = 'Request was aborted or superseded by a steering message.') {
		super(message);
		this.name = 'RequestAbortedError';
	}
}

let generationErrorRegex = null;

try {
	generationErrorRegex = new RegExp(FAILED_GENERATION_PATTERN, 'i');
} catch {
	generationErrorRegex = /something went wrong.{0,80}ai response wasn'?t generated|no response available for this search/i;
}

export function isGenerationErrorText(text) {
	const value = String(text ?? '').replace(/\s+/g, ' ').trim();
	return value.length > 0 && value.length < 300 && generationErrorRegex.test(value);
}

function abortableSleep(ms, signal) {
	if (!signal) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	if (signal.aborted) {
		return Promise.reject(new RequestAbortedError());
	}

	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(new RequestAbortedError());
		};

		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);

		signal.addEventListener('abort', onAbort, { once: true });
	});
}

function extractMessageText(content) {
	if (typeof content === 'string') {
		return content.trim();
	}

	if (Array.isArray(content)) {
		return content
			.filter((part) => part?.type === 'text' && typeof part.text === 'string')
			.map((part) => part.text)
			.join('\n')
			.trim();
	}

	return '';
}

/**
 * Extracts the new user steering message when a new API request arrives to redirect
 * an active or recently-interrupted mid-batch conversation. Returns null if the new
 * request does not look like a steering/redirect of the previous conversation.
 */
export function findSteeringDelta(prevMessages, nextMessages) {
	if (!Array.isArray(prevMessages) || !Array.isArray(nextMessages) || nextMessages.length === 0) {
		return null;
	}

	const lastNext = nextMessages.at(-1);

	if (lastNext?.role !== 'user') {
		return null;
	}

	const lastNextText = extractMessageText(lastNext.content);

	if (!lastNextText) {
		return null;
	}

	// Find common prefix length by role + text.
	let prefix = 0;
	const minLen = Math.min(prevMessages.length, nextMessages.length);

	while (prefix < minLen) {
		const a = prevMessages[prefix];
		const b = nextMessages[prefix];

		if (a?.role !== b?.role || extractMessageText(a?.content) !== extractMessageText(b?.content)) {
			break;
		}

		prefix += 1;
	}

	// Standard steering: same conversation prefix with one or more new trailing messages.
	if (prefix >= 1 && nextMessages.length > prefix) {
		const trailingUsers = nextMessages
			.slice(prefix)
			.filter((msg) => msg?.role === 'user')
			.map((msg) => extractMessageText(msg.content))
			.filter(Boolean);

		return trailingUsers.length > 0 ? trailingUsers.join('\n\n') : lastNextText;
	}

	// Fallback if earlier history was compacted/edited: same first message (e.g. system prompt)
	// or multi-turn conversation ending with a different user message.
	const prevLastUser = [...prevMessages].reverse().find((msg) => msg?.role === 'user');
	const prevLastUserText = extractMessageText(prevLastUser?.content);

	if (lastNextText !== prevLastUserText && nextMessages.length > 1) {
		return lastNextText;
	}

	return null;
}

function normalizeForCompare(text) {
	return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function toolSignature(tools) {
	if (!Array.isArray(tools)) {
		return '';
	}

	return tools
		.map((tool) => tool?.name ?? tool?.function?.name ?? '')
		.filter(Boolean)
		.sort()
		.join(',');
}

/**
 * Strict steering: nextMessages must be prevMessages unchanged, followed by at least one new
 * message, the last of them from the user. Returns the new user text, or null when the two
 * requests are not the same conversation (a sub-agent, a side call, a retry, a compacted history).
 */
export function findStrictSteeringDelta(prevMessages, nextMessages) {
	if (!Array.isArray(prevMessages) || !Array.isArray(nextMessages)) {
		return null;
	}

	if (prevMessages.length === 0 || nextMessages.length <= prevMessages.length) {
		return null;
	}

	for (let index = 0; index < prevMessages.length; index += 1) {
		const previous = prevMessages[index];
		const next = nextMessages[index];

		if (
			previous?.role !== next?.role ||
			normalizeForCompare(extractMessageText(previous?.content)) !==
				normalizeForCompare(extractMessageText(next?.content))
		) {
			return null;
		}
	}

	const trailing = nextMessages.slice(prevMessages.length);

	if (trailing.at(-1)?.role !== 'user') {
		return null;
	}

	const userTexts = trailing
		.filter((message) => message?.role === 'user')
		.map((message) => extractMessageText(message.content))
		.filter(Boolean);

	return userTexts.length > 0 ? userTexts.join('\n\n') : null;
}

/**
 * The request protocol. An incoming request may pause the running chunked request only when it is
 * a strict continuation of that same conversation (same saved system prompt, same tools, same
 * history plus a new user message). Everything else waits in line and never touches the running one.
 * Returns { steer, reason } so the terminal always says why a request was or was not treated as steering.
 */
export function classifySteeringRequest(active, { messages = null, systemPrompt = '', tools = [] } = {}) {
	if (!active) {
		return { steer: false, reason: 'no request is running' };
	}

	if (active.steered) {
		return { steer: false, reason: 'the running request is already a steering reply' };
	}

	if (!(active.totalCount > 1)) {
		return { steer: false, reason: 'the running request is not chunked' };
	}

	if ((systemPrompt || '') !== (active.systemPrompt || '')) {
		return { steer: false, reason: 'different saved system prompt' };
	}

	if (toolSignature(tools) !== toolSignature(active.tools)) {
		return { steer: false, reason: 'different tool set (side call or sub-agent)' };
	}

	if (!findStrictSteeringDelta(active.messages, messages)) {
		return { steer: false, reason: 'not a strict continuation of the running conversation' };
	}

	return { steer: true, reason: 'same conversation plus a new user message' };
}

function nowIso() {
	return new Date().toISOString();
}

function shortText(text, maxLength = 160) {
	if (!text) return '';

	const normalized = String(text).replace(/\s+/g, ' ').trim();

	if (normalized.length <= maxLength) {
		return normalized;
	}

	return `${normalized.slice(0, maxLength)}...`;
}

/**
 * Runs inside the browser page. Must stay self-contained: no references to
 * module-level variables, because Playwright serializes it.
 */
// Runs inside the page (Playwright serialises it), so it may only use page globals and its
// own argument. Exported so the text extraction can be tested against a DOM.
export function captureConversation(selectors) {
	// Turns the reply element into text laid out the way Google shows it: paragraphs and
	// lines on their own lines, bullets as "* ", headings, tables, bold and fenced code.
	// innerText cannot be used on a detached clone (it falls back to textContent and loses
	// every line break), so the live element is walked and the removable blocks are skipped.
	// Text inside a node is kept verbatim, so tool-call JSON and code keep their layout.
	const extractReplyText = (root, removableSelectors) => {
		const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG']);
		const INLINE_DISPLAYS = new Set([
			'inline', 'inline-block', 'inline-flex', 'inline-grid', 'inline-table', 'contents', 'ruby', 'ruby-text', 'ruby-base'
		]);

		let buf = '';
		let pending = 0;
		let fenceDepth = 0;
		const lists = [];

		const requestBreak = (count) => {
			pending = Math.max(pending, count);
		};

		// Writes the line breaks owed between two blocks: trailing spaces go, and the gap is
		// exactly `pending` newlines however many blocks ended at the same place.
		const flushBreaks = () => {
			if (pending > 0 && buf) {
				buf = buf.replace(/\s+$/, '') + '\n'.repeat(pending);
			}

			pending = 0;
		};

		const emitText = (raw) => {
			let text = raw.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');

			if (fenceDepth === 0) {
				if (!text.trim()) {
					text = ' ';
				}

				if (pending > 0 || buf === '' || /\s$/.test(buf)) {
					text = text.replace(/^\s+/, '');
				}
			}

			if (!text) {
				return;
			}

			flushBreaks();
			buf += text;
		};

		const wrapInline = (render, walkChildren) => {
			flushBreaks();

			const before = buf;

			walkChildren();

			if (!buf.startsWith(before)) {
				return;
			}

			const inner = buf.slice(before.length);
			const core = inner.trim();

			if (!core) {
				return;
			}

			buf = before + inner.match(/^\s*/)[0] + render(core) + inner.match(/\s*$/)[0];
		};

		const cellText = (cell) => {
			const savedBuf = buf;
			const savedPending = pending;

			buf = '';
			pending = 0;
			cell.childNodes.forEach(walk);

			const text = buf.replace(/\s*\n\s*/g, ' ').trim().replace(/\|/g, '\\|');

			buf = savedBuf;
			pending = savedPending;

			return text;
		};

		const walk = (node) => {
			if (node.nodeType === 3) {
				emitText(node.nodeValue ?? '');
				return;
			}

			if (node.nodeType !== 1) {
				return;
			}

			const el = node;

			if (el !== root && removableSelectors.some((selector) => el.matches(selector))) {
				return;
			}

			const tag = el.tagName.toUpperCase();

			if (SKIPPED_TAGS.has(tag)) {
				return;
			}

			const style = getComputedStyle(el);

			if (style.display === 'none') {
				return;
			}

			const walkChildren = () => el.childNodes.forEach(walk);
			const gap = lists.length > 0 ? 1 : 2;

			if (tag === 'BR') {
				if (buf) {
					flushBreaks();
					buf += '\n';
				}

				return;
			}

			if (tag === 'HR') {
				requestBreak(2);
				flushBreaks();
				buf += '---';
				requestBreak(2);
				return;
			}

			const headingLevel = /^H([1-6])$/.exec(tag)?.[1]
				?? (el.getAttribute('role') === 'heading' ? Math.min(6, Number(el.getAttribute('aria-level')) || 3) : null);

			if (headingLevel && fenceDepth === 0) {
				requestBreak(2);
				flushBreaks();
				buf += `${'#'.repeat(Number(headingLevel))} `;
				walkChildren();
				requestBreak(2);
				return;
			}

			const isCodeBlock = tag === 'PRE'
				|| (tag === 'CODE' && !INLINE_DISPLAYS.has(style.display) && (el.textContent ?? '').includes('\n'));

			if (isCodeBlock && fenceDepth === 0) {
				const language = /language-([\w+#.-]+)/.exec(`${el.className} ${el.querySelector('code')?.className ?? ''}`)?.[1] ?? '';

				requestBreak(2);
				flushBreaks();
				buf += `\`\`\`${language}\n`;
				fenceDepth += 1;
				walkChildren();
				fenceDepth -= 1;
				buf = `${buf.replace(/\s+$/, '')}\n\`\`\``;
				requestBreak(2);
				return;
			}

			if (tag === 'UL' || tag === 'OL') {
				requestBreak(gap);
				lists.push({ ordered: tag === 'OL', next: Number(el.getAttribute('start')) || 1 });
				walkChildren();
				lists.pop();
				requestBreak(lists.length > 0 ? 1 : 2);
				return;
			}

			if (tag === 'LI' || style.display === 'list-item') {
				const list = lists.at(-1);
				const marker = list?.ordered ? `${list.next++}. ` : '* ';

				requestBreak(1);
				flushBreaks();
				buf += `${'  '.repeat(Math.max(0, lists.length - 1))}${marker}`;
				walkChildren();
				requestBreak(1);
				return;
			}

			if (tag === 'BLOCKQUOTE' && fenceDepth === 0) {
				requestBreak(gap);
				flushBreaks();

				const before = buf;

				walkChildren();

				if (buf.startsWith(before)) {
					buf = before + buf.slice(before.length).split('\n').map((line) => `> ${line}`).join('\n');
				}

				requestBreak(gap);
				return;
			}

			if (tag === 'TABLE' && fenceDepth === 0) {
				const rows = [...el.querySelectorAll('tr')].map((row) =>
					[...row.children]
						.filter((cell) => /^(TD|TH)$/.test(cell.tagName.toUpperCase()))
						.map(cellText)
				).filter((cells) => cells.length > 0);

				requestBreak(2);
				flushBreaks();

				if (rows.length > 1) {
					rows.splice(1, 0, rows[0].map(() => '---'));
				}

				buf += rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n');
				requestBreak(2);
				return;
			}

			if (fenceDepth === 0 && (tag === 'STRONG' || tag === 'B')) {
				wrapInline((text) => `**${text}**`, walkChildren);
				return;
			}

			if (fenceDepth === 0 && tag === 'CODE') {
				wrapInline((text) => `\`${text}\``, walkChildren);
				return;
			}

			const isBlock = tag === 'P' || !INLINE_DISPLAYS.has(style.display);

			if (!isBlock) {
				walkChildren();
				return;
			}

			requestBreak(tag === 'P' ? gap : 1);
			walkChildren();
			requestBreak(tag === 'P' ? gap : 1);
		};

		walk(root);

		return buf.trim();
	};

	const chatBox = document.querySelector(selectors.chatBox);

	// Fall back to the whole document so a stale chatBox selector
	// cannot silently hide an answer that is on the page.
	const blocks = [
		...(chatBox ?? document).querySelectorAll(selectors.conversationBlocks)
	];

	const conversation = blocks.map((block, index) => {
		const userNode = block.querySelector(selectors.userText);
		const replyNode = block.querySelector(selectors.botReply);

		const userText = userNode?.innerText?.trim() ?? '';

		let botText = '';
		const rawLength = replyNode?.innerText?.trim().length ?? 0;

		if (replyNode) {
			botText = extractReplyText(replyNode, selectors.removableBlocks);
		}

		const ignoredLinkHrefs = selectors.ignoredLinkHrefs ?? [];

		const links = replyNode
			? [
				...new Map(
					[...replyNode.querySelectorAll('a[href]')]
						.map((a) => ({
							text: a.innerText?.trim() ?? '',
							href: a.href
						}))
						.filter((link) => {
							return !ignoredLinkHrefs.some((ignoredHref) => {
								return link.href === ignoredHref || link.href.startsWith(ignoredHref);
							});
						})
						.map((link) => [link.href, link])
				).values()
			].sort((a, b) => {
				const hrefCompare = a.href.localeCompare(b.href);

				if (hrefCompare !== 0) {
					return hrefCompare;
				}

				return a.text.localeCompare(b.text);
			})
			: [];

		// Diagnostics only: text that sits in this turn but outside the reply
		// node (a code block rendered in a sibling container would show up here).
		let outsideReply = [];

		if (selectors.__debug) {
			const found = [];

			const walk = (element) => {
				for (const child of element.children) {
					if (child === replyNode) {
						continue;
					}

					if (replyNode && child.contains(replyNode)) {
						walk(child);
						continue;
					}

					const text = child.innerText?.trim() ?? '';

					if (text) {
						found.push({
							node: `${child.tagName.toLowerCase()}.${String(child.className).trim().replace(/\s+/g, '.')}`,
							length: text.length,
							preview: text.slice(0, 80)
						});
					}
				}
			};

			walk(block);
			outsideReply = found.slice(0, 15);
		}

		return {
			index,
			userText,
			botText,
			links,
			// Diagnostics only.
			rawLength,
			blockLength: block.innerText?.trim().length ?? 0,
			outsideReply
		};
	});

	return {
		foundChatBox: Boolean(chatBox),
		blocksCount: blocks.length,
		conversation
	};
}

function captureCompletionSnapshot({
	selectors,
	expectedUserText,
	readyAnnouncementText,
	minBlockIndex,
	minPrefixLength,
	rejectionPattern,
	sessionNoticePattern = '',
	generationErrorPattern = ''
}) {
	const normalize = (value) =>
		String(value ?? '')
			.replace(/\s+/g, ' ')
			.trim();

	const expected = normalize(expectedUserText);

	// Exact match, or a long-enough prefix of the prompt (optionally ending in an
	// ellipsis) in case Google shortens a long prompt in the turn header.
	const matchesExpected = (shownText) => {
		if (shownText === expected) {
			return true;
		}

		const prefix = shownText.replace(/(\.{3}|\u2026)$/, '').trim();

		return prefix.length >= minPrefixLength && expected.startsWith(prefix);
	};

	const readyAnnounced = [...document.querySelectorAll(selectors.liveRegion)]
		.some((node) => normalize(node.textContent).toLowerCase().includes(readyAnnouncementText));

	const blocks = [...document.querySelectorAll(selectors.conversationBlocks)];

	// Google's "message is too long" notice sits at the very end of the turn (or
	// the page). Only the tail is checked, and only when it ends with the phrase,
	// so a prompt that merely mentions it is not mistaken for a rejection.
	let rejectionRegex = null;

	try {
		rejectionRegex = new RegExp(`(?:${rejectionPattern})[\\s.!?]*$`, 'i');
	} catch {
		rejectionRegex = null;
	}

	const looksRejected = (text) => rejectionRegex !== null && rejectionRegex.test(text);
	const tailOf = (value) => normalize(value).slice(-400);
	const isRejected = (block) =>
		looksRejected(tailOf(block?.innerText)) || looksRejected(tailOf(document.body?.innerText));

	// "Your session timed out. Refreshing the page should fix that. Refresh page" is shown at the end
	// of the turn / page, often outside the reply element, so the tail of both is checked.
	let sessionRegex = null;

	try {
		sessionRegex = sessionNoticePattern ? new RegExp(`(?:${sessionNoticePattern}).{0,160}$`, 'i') : null;
	} catch {
		sessionRegex = null;
	}

	const sessionTailOf = (value) => normalize(value).slice(-220);
	const findSessionNotice = (block) => {
		if (!sessionRegex) {
			return '';
		}

		for (const text of [sessionTailOf(block?.innerText), sessionTailOf(document.body?.innerText)]) {
			if (sessionRegex.test(text)) {
				return text;
			}
		}

		return '';
	};

	let generationErrorRegex = null;

	try {
		generationErrorRegex = generationErrorPattern ? new RegExp(`(?:${generationErrorPattern})[\\s.!?]*$`, 'i') : null;
	} catch {
		generationErrorRegex = null;
	}

	const findGenerationError = (block, botText) => {
		if (!generationErrorRegex) {
			return '';
		}

		if (botText && botText.length < 300 && generationErrorRegex.test(botText)) {
			return botText;
		}

		for (const text of [sessionTailOf(block?.innerText), sessionTailOf(document.body?.innerText)]) {
			if (generationErrorRegex.test(text)) {
				return text;
			}
		}

		return '';
	};

	const describeBlock = (index, matchedBy) => {
		const replyNode = blocks[index].querySelector(selectors.botReply);
		const botText = normalize(replyNode?.innerText);
		const sessionNotice = findSessionNotice(blocks[index]);
		const generationError = findGenerationError(blocks[index], botText);

		return {
			sessionExpired: Boolean(sessionNotice),
			sessionNotice,
			generationError: Boolean(generationError),
			generationErrorText: generationError,
			matched: true,
			matchedBy,
			blockIndex: index,
			blockCount: blocks.length,
			botText,
			readyAnnounced,
			rejected: botText
				? botText.length < 150 && looksRejected(botText)
				: isRejected(blocks[index])
		};
	};

	// Search from the bottom: earlier turns stay in the DOM with their own replies.
	for (let i = blocks.length - 1; i >= 0; i--) {
		const userNode = blocks[i].querySelector(selectors.userText);

		if (matchesExpected(normalize(userNode?.innerText))) {
			return describeBlock(i, 'text');
		}
	}

	// No header matched, but a block appeared after the send: that is our turn.
	if (blocks.length > minBlockIndex) {
		return describeBlock(blocks.length - 1, 'position');
	}

	const pageSessionNotice = findSessionNotice(null);
	const pageGenerationError = findGenerationError(null, '');

	return {
		sessionExpired: Boolean(pageSessionNotice),
		sessionNotice: pageSessionNotice,
		generationError: Boolean(pageGenerationError),
		generationErrorText: pageGenerationError,
		matched: false,
		matchedBy: null,
		blockIndex: -1,
		blockCount: blocks.length,
		botText: '',
		readyAnnounced,
		rejected: isRejected(null)
	};
}

export class AiModeClient {
	constructor(options = {}) {
		this.context = null;
		this.chats = new Map();

		this.headless = options.headless ?? true;
		this.userDataDir = options.userDataDir ?? DEFAULT_USER_DATA_DIR;
		// true = throwaway in-memory profile (no saved Google login); false = persistent profile.
		this.incognito = options.incognito ?? false;
		this.browser = null;

		this.locale = options.locale ?? 'it-IT';
		this.timezoneId = options.timezoneId ?? 'Europe/Rome';
		this.userAgent = options.userAgent;

		this.limiter = new RequestLimiter({
			maxConcurrent: options.maxConcurrentTabs ?? 1,
			minIntervalMs: options.minRequestIntervalMs ?? 0,
			maxQueueLength: options.maxQueueLength ?? 20
		});

		// Set while a CAPTCHA is outstanding: { page, detectedAt }.
		this.captchaState = null;

		// Set while Google's usage limit is active: the UsageLimitError that started it.
		this.limitState = null;

		// Counts browser launches, so a request can tell that its browser was replaced.
		this.generation = 0;
		// Set while the browser is being closed and started again.
		this.restartPromise = null;

		// NEW_THREAD_IN_SAME_TAB: finished tabs waiting to be reused, and how many chats have been
		// started since the NID cookie was last deleted (or since the browser started).
		this.idleTabs = [];
		this.chatsSinceNidReset = 0;

		// Active mid-batch API session and parked handoff session for immediate user steering.
		this.activeSession = null;
		this.steerableSession = null;
		// Numbers every ask() call, so a paused chat is handed to the steering request it was paused for.
		this.requestSeq = 0;
		this.latestSteerId = 0;
	}

	async init() {
		try {
			if (!this.incognito) {
				await fs.mkdir(this.userDataDir, { recursive: true });
			}

			const contextOptions = {
				headless: this.headless,
				viewport: {
					width: 1440,
					height: 1000
				},
				locale: this.locale,
				timezoneId: this.timezoneId,
				args: [
					'--disable-dev-shm-usage'
				]
			};

			if (this.userAgent) {
				contextOptions.userAgent = this.userAgent;
			}

			if (this.incognito) {
				// A non-persistent context lives only in memory: no cookies or login are
				// read from or written to disk, and everything is gone when the server stops.
				const { headless, args, ...newContextOptions } = contextOptions;

				this.browser = await chromium.launch({ headless, args });
				this.context = await this.browser.newContext(newContextOptions);
				console.log(`[${nowIso()}] [INIT] Incognito mode: temporary profile, you will not be signed in to Google.`);
			} else {
				this.context = await chromium.launchPersistentContext(
					this.userDataDir,
					contextOptions
				);
			}

			this.context.setDefaultTimeout(10000);

			console.log(
				`[${nowIso()}] [INIT] DELETE_NID_COOKIE=${isNidDeletionEnabled() ? 'on' : 'off'}, ` +
				`KEEP_BROWSER_ON_LIMIT=${isKeepOnLimit() ? 'on' : 'off'}, ` +
				`NEW_THREAD_IN_SAME_TAB=${isNewThreadInSameTab() ? 'on' : 'off'}, ` +
				`NID_RESET_EVERY_CHATS=${nidResetEveryChats()}`
			);
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [INIT] Failed to initialize browser context`);
			console.error(`[${nowIso()}] [ERROR] [INIT] ${error.stack || error.message}`);
			throw error;
		}
	}

	async close() {
		if (this.context) {
			try {
				await this.context.close();
			} catch (error) {
				console.error(`[${nowIso()}] [ERROR] [CLOSE] Failed to close context`);
				console.error(`[${nowIso()}] [ERROR] [CLOSE] ${error.stack || error.message}`);
			}
		}

		if (this.browser) {
			await this.browser.close().catch(() => {});
			this.browser = null;
		}
	}

	/**
	 * Closes the whole browser (every tab) and starts a fresh one on the same profile.
	 * Callers that arrive while a restart is running share it instead of starting another.
	 */
	async restartBrowser(reason) {
		if (this.restartPromise) {
			return this.restartPromise;
		}

		this.restartPromise = (async () => {
			console.log(`[${nowIso()}] [BROWSER] Restarting the browser: ${reason}`);

			this.chats.clear();
			this.idleTabs = [];
			this.chatsSinceNidReset = 0;
			this.captchaState = null;

			await this.close();
			await this.init();

			this.generation += 1;

			console.log(`[${nowIso()}] [BROWSER] Browser restarted.`);
		})().finally(() => {
			this.restartPromise = null;
		});

		return this.restartPromise;
	}

	async closeChat(chatId) {
		const chat = this.getChat(chatId);

		try {
			await chat.page.close();
			this.chats.delete(chatId);

			return {
				closed: true,
				chatId,
				activeChats: this.chats.size
			};
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [CLOSE_CHAT] ${error.stack || error.message}`);
			throw error;
		}
	}

	getChat(chatId) {
		const chat = this.chats.get(chatId);

		if (!chat) {
			console.error(`[${nowIso()}] [ERROR] [GET_CHAT] Chat not found: ${chatId}`);
			console.error(`[${nowIso()}] [ERROR] [GET_CHAT] Current chat count=${this.chats.size}`);
			throw new Error(`Chat non trovata: ${chatId}`);
		}

		return chat;
	}

	/**
	 * Deletes the "NID" cookie (every domain/path it exists on) when DELETE_NID_COOKIE=true.
	 * Called once per new API chat, right before its first send. Always logs what it did
	 * (never cookie values), so a missing log line means this code did not run at all.
	 */
	async deleteNidCookie(reason = '') {
		const tag = `[${nowIso()}] [COOKIE]${reason ? ` (${reason})` : ''}`;

		if (!isNidDeletionEnabled()) {
			if (!this.nidDisabledLogged) {
				this.nidDisabledLogged = true;
				console.log(
					`${tag} NID deletion is OFF (DELETE_NID_COOKIE=${JSON.stringify(process.env.DELETE_NID_COOKIE ?? null)}). ` +
					'Set DELETE_NID_COOKIE=true in .env and restart the server.'
				);
			}
			return;
		}

		if (!this.context) {
			console.error(`${tag} NID deletion skipped: no browser context.`);
			return;
		}

		try {
			const findNid = async () => (await this.context.cookies()).filter((cookie) => cookie.name === 'NID');
			const describe = (cookies) => cookies.map((cookie) => `${cookie.domain}${cookie.path}`).join(', ');
			const before = await findNid();

			await this.context.clearCookies({ name: 'NID' });

			let after = await findNid();

			// Fallback: clear by exact domain/path for anything the name filter left behind.
			for (const cookie of after) {
				await this.context.clearCookies({ name: 'NID', domain: cookie.domain, path: cookie.path });
			}

			if (after.length) {
				after = await findNid();
			}

			const deleted = before.length - after.length;

			if (!before.length) {
				const names = [...new Set((await this.context.cookies()).map((cookie) => cookie.name))];

				console.log(
					`${tag} NID not found, nothing to delete. Cookies in this browser (${names.length}): ` +
					`${names.join(', ') || 'none'}`
				);
			} else if (after.length) {
				console.error(
					`${tag} NID FOUND on [${describe(before)}] but ${after.length} could NOT be deleted [${describe(after)}]`
				);
			} else {
				console.log(`${tag} NID found on [${describe(before)}] and deleted (${deleted}).`);
			}
		} catch (error) {
			console.error(`${tag} Could not delete the NID cookie: ${error.message}`);
		}
	}

	/** Opens a brand-new tab on AI Mode and wires up its logging. */
	async openFreshPage() {
		const page = await this.context.newPage();

		page.on('pageerror', (error) => {
			console.error(`[${nowIso()}] [PAGE_ERROR] ${error.stack || error.message}`);
		});

		page.on('requestfailed', (request) => {
			// Google's CSP reporting and ad-quality pings fail in this browser; harmless.
			if (/csp\.withgoogle\.com|adtrafficquality\.google/.test(request.url())) {
				return;
			}

			console.error(
				`[${nowIso()}] [REQUEST_FAILED] ${request.method()} ${request.url()} :: ${request.failure()?.errorText}`
			);
		});

		await page.goto(AIMODE_URL, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_LOAD_TIMEOUT_MS
		});

		return page;
	}

	/** Takes a reusable tab that is still open and not sitting on a CAPTCHA, or null. */
	takeIdleTab() {
		while (this.idleTabs.length) {
			const page = this.idleTabs.pop();

			if (!page.isClosed() && !this.isCaptchaPage(page)) {
				return page;
			}
		}

		return null;
	}

	/**
	 * Clicks "New thread" on a finished tab and waits for an empty conversation. Falls back to
	 * reloading AI Mode in the same tab when the button is not there or the page does not clear.
	 */
	async startNewThread(page) {
		const button = page.locator(SELECTORS.newThreadButton).filter({ visible: true }).first();

		try {
			await button.waitFor({ state: 'visible', timeout: NEW_THREAD_BUTTON_TIMEOUT_MS });
			await button.click();

			await page.waitForFunction(
				(selector) => document.querySelectorAll(selector).length === 0,
				SELECTORS.conversationBlocks,
				{ timeout: NEW_THREAD_BUTTON_TIMEOUT_MS }
			);

			console.log(`[${nowIso()}] [THREAD] Started a new thread in the same tab.`);
		} catch (error) {
			console.error(
				`[${nowIso()}] [THREAD] "New thread" did not work (${error.message.split('\n')[0]}). Reloading AI Mode in this tab.`
			);

			await page.goto(AIMODE_URL, {
				waitUntil: 'domcontentloaded',
				timeout: PAGE_LOAD_TIMEOUT_MS
			});
		}
	}

	async newChat() {
		if (this.restartPromise) {
			await this.restartPromise;
		}

		this.assertNotLimited();

		let page;

		try {
			if (isNewThreadInSameTab()) {
				page = this.takeIdleTab();
				const nidResetDue = isNidDeletionEnabled() && this.chatsSinceNidReset >= nidResetEveryChats();

				if (page && nidResetDue) {
					// Every N chats: delete NID, then refresh the tab instead of clicking "New thread".
					await this.deleteNidCookie(`${this.chatsSinceNidReset} chats since the last reset`);
					this.chatsSinceNidReset = 0;

					console.log(`[${nowIso()}] [THREAD] Refreshing the tab after the NID reset.`);

					await page.goto(AIMODE_URL, {
						waitUntil: 'domcontentloaded',
						timeout: PAGE_LOAD_TIMEOUT_MS
					});
				} else if (page) {
					await this.startNewThread(page);
				} else {
					if (nidResetDue) {
						await this.deleteNidCookie(`${this.chatsSinceNidReset} chats since the last reset`);
						this.chatsSinceNidReset = 0;
					}

					page = await this.openFreshPage();
				}

				this.chatsSinceNidReset += 1;
			} else {
				page = await this.openFreshPage();
			}

			await this.acceptCookiesIfPresent(page);

			const textarea = page
				.locator(SELECTORS.promptTextarea)
				.filter({ visible: true })
				.last();

			await textarea.waitFor({
				state: 'visible',
				timeout: PAGE_LOAD_TIMEOUT_MS
			});

			const chatId = crypto.randomUUID();
			const createdAt = nowIso();

			this.chats.set(chatId, {
				id: chatId,
				page,
				createdAt
			});

			return {
				chatId,
				url: page.url(),
				createdAt,
				browserLocale: this.locale,
				browserTimezone: this.timezoneId
			};
		} catch (error) {
			if (page && this.isCaptchaPage(page)) {
				console.error(`[${nowIso()}] [CAPTCHA] Google presented a CAPTCHA while opening a chat`);
				throw this.raiseCaptcha(page);
			}

			console.error(`[${nowIso()}] [ERROR] [NEW_CHAT] Failed`);
			console.error(`[${nowIso()}] [ERROR] [NEW_CHAT] ${error.stack || error.message}`);

			if (page) {
				await page.close().catch(() => {});
			}

			throw error;
		}
	}

	async acceptCookiesIfPresent(page) {
		const button = page.locator(SELECTORS.acceptCookiesButton).first();

		try {
			await button.waitFor({
				state: 'visible',
				timeout: 5000
			});

			await button.click();
		} catch (_) {
		}
	}

	/** Types the message into the prompt box and clicks send. Returns how many blocks the page had before. */
	async submitMessage(page, message) {
		const textarea = page
			.locator(SELECTORS.promptTextarea)
			.filter({ visible: true })
			.last();

		await textarea.waitFor({
			state: 'visible',
			timeout: UI_WAIT_TIMEOUT_MS
		});

		await textarea.click();

		await textarea.fill(message);

		await page.evaluate((text) => {
			const textarea = [...document.querySelectorAll('textarea.ITIRGe')]
				.find((el) => {
					const rect = el.getBoundingClientRect();
					const style = window.getComputedStyle(el);

					return (
						rect.width > 0 &&
						rect.height > 0 &&
						style.visibility !== 'hidden' &&
						style.display !== 'none'
					);
				});

			if (!textarea) {
				throw new Error('Textarea visibile textarea.ITIRGe non trovata');
			}

			textarea.focus();

			const valueDescriptor = Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				'value'
			);

			const nativeSetter = valueDescriptor?.set;

			if (nativeSetter) {
				nativeSetter.call(textarea, text);
			} else {
				textarea.value = text;
			}

			textarea.dispatchEvent(new Event('input', {
				bubbles: true,
				cancelable: true
			}));

			const lastChar = text.slice(-1) || ' ';
			const keyCode = lastChar.toUpperCase().charCodeAt(0);

			textarea.dispatchEvent(new KeyboardEvent('keydown', {
				key: lastChar,
				code: `Key${lastChar.toUpperCase()}`,
				keyCode,
				which: keyCode,
				bubbles: true,
				cancelable: true
			}));

			textarea.dispatchEvent(new KeyboardEvent('keyup', {
				key: lastChar,
				bubbles: true
			}));
		}, message);

		const sendButton = page
			.locator(SELECTORS.sendButton)
			.filter({ visible: true })
			.last();

		await sendButton.waitFor({
			state: 'visible',
			timeout: UI_WAIT_TIMEOUT_MS
		});

		// A repeated prompt must not match the previous turn's finished answer.
		const blocksBeforeSend = await page.locator(SELECTORS.conversationBlocks).count();

		await sendButton.click();

		return blocksBeforeSend;
	}

	/**
	 * Google answered "Your session timed out". Reloads this same tab (the NID is not deleted first)
	 * and waits for the page to send the prompt again by itself. If it does not, the prompt is sent
	 * again here. Returns the block index to wait from.
	 */
	async refreshAfterSessionTimeout(page, message, attempt) {
		console.log(
			`[${nowIso()}] [SESSION] Session timed out. Refreshing the tab (refresh ${attempt} of ${SESSION_REFRESH_ATTEMPTS}) ` +
			'and waiting for the page to send the prompt by itself.'
		);

		await page.reload({
			waitUntil: 'domcontentloaded',
			timeout: PAGE_LOAD_TIMEOUT_MS
		});

		await this.acceptCookiesIfPresent(page);

		const deadline = Date.now() + SESSION_AUTOSEND_WAIT_MS;

		while (Date.now() < deadline) {
			if (this.isCaptchaPage(page)) {
				throw this.raiseCaptcha(page);
			}

			const snapshot = await page.evaluate(captureCompletionSnapshot, {
				selectors: SELECTORS,
				expectedUserText: message,
				readyAnnouncementText: READY_ANNOUNCEMENT_TEXT,
				minBlockIndex: 0,
				minPrefixLength: MIN_TRUNCATED_PREFIX_LENGTH,
				rejectionPattern: TOO_LONG_PATTERN
			});

			if (snapshot.matched) {
				console.log(`[${nowIso()}] [SESSION] The page sent the prompt again by itself, waiting for the reply.`);
				// The page was rebuilt, so every block on it belongs to this prompt.
				return 0;
			}

			await page.waitForTimeout(COMPLETION_POLL_INTERVAL_MS);
		}

		console.log(
			`[${nowIso()}] [SESSION] The page did not send the prompt again within ${SESSION_AUTOSEND_WAIT_MS}ms. Sending it here.`
		);

		return this.submitMessage(page, message);
	}

	/**
	 * firstOfApiChat: true only for the first message of a new chat started by an API request.
	 * That one send gets the NID deletion and the refresh-on-session-timeout recovery; every other
	 * send (later chunks, the chat UI) is left alone.
	 */
	async sendMessage(chatId, message, { firstOfApiChat = false, signal = null } = {}) {
		this.assertNotLimited();

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		// Once per new API chat: the tab is open and loaded, so delete NID right before the first send.
		// (In NEW_THREAD_IN_SAME_TAB mode the NID is handled every NID_RESET_EVERY_CHATS chats in newChat.)
		if (firstOfApiChat && !isNewThreadInSameTab()) {
			await this.deleteNidCookie('new API chat, before the first send');
		}

		const chat = this.getChat(chatId);
		const { page } = chat;

		try {
			const blocksBeforeSend = await this.submitMessage(page, message);

			let completion;
			let waitFromBlock = blocksBeforeSend;

			for (let refreshes = 0; ; refreshes++) {
				try {
					completion = await this.waitForCompletionMarker(page, message, waitFromBlock, { signal });
					break;
				} catch (error) {
					if (
						!firstOfApiChat ||
						!(error instanceof SessionExpiredError) ||
						!isRefreshOnSessionTimeout() ||
						refreshes >= SESSION_REFRESH_ATTEMPTS
					) {
						throw error;
					}

					waitFromBlock = await this.refreshAfterSessionTimeout(page, message, refreshes + 1);
				}
			}

			const conversation = await this.readConversation(chatId);
			const lastMessage = conversation.at(-1) ?? null;

			if (isGenerationErrorText(lastMessage?.botText)) {
				throw new GenerationFailedError(lastMessage.botText);
			}

			// waitForCompletionMarker throws on a limit notice, so reaching here means a real reply.
			this.noteAnswered();

			return {
				completion,
				lastMessage
			};
		} catch (error) {
			if (error instanceof CaptchaRequiredError || error instanceof RequestAbortedError) {
				throw error;
			}

			if (this.isCaptchaPage(page)) {
				console.error(`[${nowIso()}] [CAPTCHA] Google presented a CAPTCHA while sending a message`);
				throw this.raiseCaptcha(page);
			}

			console.error(`[${nowIso()}] [ERROR] [SEND_MESSAGE] Failed`);
			console.error(`[${nowIso()}] [ERROR] [SEND_MESSAGE] ${error.stack || error.message}`);

			throw error;
		}
	}

	async waitForCompletionMarker(
		page,
		expectedUserText,
		minBlockIndex = 0,
		{ maxMs = COMPLETION_TIMEOUT_MS, idleMs = COMPLETION_IDLE_TIMEOUT_MS, signal = null } = {}
	) {
		const start = Date.now();

		let lastBotText = '';
		let lastChangeAt = start;

		// The "ready" announcement of a previous answer can linger in the page.
		// It is only trusted after it has been seen absent following the send.
		let readySignalArmed = false;

		try {
			while (true) {
				if (signal?.aborted) {
					throw new RequestAbortedError();
				}

				const checkedAt = Date.now();

				if (checkedAt - start >= maxMs) {
					throw new CompletionTimeoutError(maxMs);
				}

				// lastChangeAt moves every time the answer grows, so a long answer that keeps
				// typing is never cut off; only a page that has gone quiet is.
				if (checkedAt - lastChangeAt >= idleMs) {
					throw new CompletionTimeoutError(idleMs, ' (nothing on the page changed in that time)');
				}

				if (this.isCaptchaPage(page)) {
					throw this.raiseCaptcha(page);
				}

				const snapshot = await page.evaluate(captureCompletionSnapshot, {
					selectors: SELECTORS,
					expectedUserText,
					readyAnnouncementText: READY_ANNOUNCEMENT_TEXT,
					minBlockIndex,
					minPrefixLength: MIN_TRUNCATED_PREFIX_LENGTH,
					rejectionPattern: TOO_LONG_PATTERN,
					sessionNoticePattern: SESSION_NOTICE_PATTERN,
					generationErrorPattern: FAILED_GENERATION_PATTERN
				});

				if (snapshot.rejected) {
					throw new MessageTooLongError();
				}

				// The session notice can sit outside the reply element, so it is checked on its own.
				if (snapshot.sessionExpired) {
					console.error(`[${nowIso()}] [SESSION] Session notice on the page: ${JSON.stringify(snapshot.sessionNotice.slice(-120))}`);
					throw new SessionExpiredError(snapshot.sessionNotice);
				}

				if (snapshot.generationError && snapshot.blockIndex >= minBlockIndex) {
					console.error(`[${nowIso()}] [GEN_ERROR] Google failed to generate a response: ${JSON.stringify(snapshot.generationErrorText.slice(-160))}`);
					throw new GenerationFailedError(snapshot.generationErrorText);
				}

				// Only the reply element is checked, never the whole page: a prompt that
				// merely quotes the notice must not trigger a pause.
				if (snapshot.matched && snapshot.blockIndex >= minBlockIndex) {
					this.throwIfNotice(snapshot.botText);
				}

				const now = Date.now();

				if (!snapshot.readyAnnounced) {
					readySignalArmed = true;
				}

				const isNewTurn = snapshot.matched && snapshot.blockIndex >= minBlockIndex;

				if (isNewTurn && snapshot.botText) {
					if (snapshot.botText !== lastBotText) {
						lastBotText = snapshot.botText;
						lastChangeAt = now;
					}

					const stableMs = now - lastChangeAt;
					const readySignalTrusted = readySignalArmed && snapshot.readyAnnounced;
					const stableFactor = snapshot.botText.length >= LONG_ANSWER_CHARS ? LONG_ANSWER_STABLE_FACTOR : 1;

					const completionSignal = readySignalTrusted && stableMs >= READY_SIGNAL_STABLE_MS * stableFactor
						? 'aria-live-ready'
						: stableMs >= FALLBACK_STABLE_MS * stableFactor
							? 'text-stable'
							: null;

					if (completionSignal) {
						return {
							complete: true,
							completionSignal,
							blockIndex: snapshot.blockIndex,
							blockCount: snapshot.blockCount,
							matchedUserText: expectedUserText,
							matchedBy: snapshot.matchedBy,
							botTextLength: snapshot.botText.length,
							waitedMs: now - start
						};
					}
				}

				await abortableSleep(COMPLETION_POLL_INTERVAL_MS, signal);
			}
		} catch (error) {
			if (
				error instanceof CaptchaRequiredError ||
				error instanceof UsageLimitError ||
				error instanceof SessionExpiredError ||
				error instanceof GenerationFailedError ||
				error instanceof RequestAbortedError
			) {
				throw error;
			}

			if (error instanceof MessageTooLongError) {
				console.error(
					`[${nowIso()}] [TOO_LONG] Google rejected a message of ${expectedUserText.length} characters ` +
					`after ${Date.now() - start}ms. Current settings: CHUNK_SIZE_WORDS=${CHUNK_SIZE_WORDS} ` +
					`CHUNK_MAX_CHARS=${CHUNK_MAX_CHARS || 'off'}. Lower them (or set CHUNK_MAX_CHARS) in .env, or shorten the conversation.`
				);
				throw error;
			}

			console.error(`[${nowIso()}] [ERROR] [WAIT_COMPLETION] Failed or timed out`);
			await this.logCompletionDiagnostics(page);
			console.error(`[${nowIso()}] [ERROR] [WAIT_COMPLETION] waitedMs=${Date.now() - start}`);
			console.error(`[${nowIso()}] [ERROR] [WAIT_COMPLETION] ${error.stack || error.message}`);

			throw error;
		}
	}

	async logCompletionDiagnostics(page) {
		const diagnostics = await page.evaluate((selectors) => {
			const normalize = (value) =>
				String(value ?? '').replace(/\s+/g, ' ').trim();

			const blocks = [...document.querySelectorAll(selectors.conversationBlocks)];

			return {
				url: location.href,
				title: document.title,
				selectorCounts: {
					chatBox: document.querySelectorAll(selectors.chatBox).length,
					conversationBlocks: blocks.length,
					userText: document.querySelectorAll(selectors.userText).length,
					botReply: document.querySelectorAll(selectors.botReply).length
				},
				liveRegionTexts: [...document.querySelectorAll(selectors.liveRegion)]
					.map((node) => normalize(node.textContent))
					.filter(Boolean),
				lastBlockText: normalize(blocks.at(-1)?.innerText).slice(0, 1500)
			};
		}, SELECTORS).catch((error) => ({ diagnosticError: error.message }));

		console.error(`[${nowIso()}] [DOM_DIAGNOSTICS]`, JSON.stringify(diagnostics, null, 2));
	}

	async readConversation(chatId) {

		const chat = this.getChat(chatId);
		const { page } = chat;

		try {

			const conversation = await page.evaluate(captureConversation, { ...SELECTORS, __debug: DEBUG_ANSWER });

			if (DEBUG_ANSWER) {
				const last = conversation.conversation.at(-1);

				if (last) {
					console.log(
						`[${nowIso()}] [DEBUG_ANSWER] rawLength=${last.rawLength} cleanedLength=${last.botText.length} ` +
						`dropped=${last.rawLength - last.botText.length} blockLength=${last.blockLength} ` +
						`tail=${JSON.stringify(last.botText.slice(-120))}`
					);
					console.log(
						`[${nowIso()}] [DEBUG_ANSWER] outsideReply=${JSON.stringify(last.outsideReply, null, 2)}`
					);
				}
			}

			return conversation.conversation;
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [READ_CONVERSATION] Failed`);
			console.error(`[${nowIso()}] [ERROR] [READ_CONVERSATION] ${error.stack || error.message}`);

			throw error;
		}
	}

	/**
	 * Stateless one-shot request: opens a fresh tab, sends the prompt, returns the
	 * parsed answer and always closes the tab afterwards (except while a CAPTCHA
	 * is waiting to be solved by hand).
	 */
	/**
	 * systemPrompt: the saved API system prompt, when one was applied to this request. It is
	 * repeated in the final part of a chunked prompt; unchunked prompts already contain it.
	 */
	parkSteerableSession(session) {
		if (this.steerableSession) {
			clearTimeout(this.steerableSession.timer);
			const oldChatId = this.steerableSession.chatId;
			this.steerableSession = null;

			if (oldChatId && oldChatId !== session.chatId) {
				this.discardChat(oldChatId, { reuse: false }).catch(() => {});
			}
		}

		const timer = setTimeout(() => {
			if (this.steerableSession?.chatId === session.chatId) {
				console.log(`[${nowIso()}] [STEER] Parked chatId=${session.chatId} expired without follow-up, closing.`);
				this.steerableSession = null;
				this.discardChat(session.chatId, { reuse: false }).catch(() => {});
			}
		}, STEER_HANDOFF_TTL_MS);

		if (typeof timer.unref === 'function') {
			timer.unref();
		}

		this.steerableSession = { ...session, timer };
		console.log(
			`[${nowIso()}] [STEER] Parked chatId=${session.chatId} at batch ${session.sentCount}/${session.totalCount} for immediate steering.`
		);
	}

	claimSteerableSession() {
		const parked = this.steerableSession;

		if (!parked) {
			return null;
		}

		clearTimeout(parked.timer);
		this.steerableSession = null;
		return parked;
	}

	/**
	 * Asks the running chunked request to pause. It does NOT abort the part that is in flight:
	 * the running request stops at the next part boundary (right after Google acknowledged the
	 * current part), parks its chat, and ends with a normal reply. Only when the part takes longer
	 * than STEER_PAUSE_MAX_MS is it cancelled as a last resort. The newest steering request owns
	 * the parked chat.
	 */
	preemptActiveSessionForSteering(requestId = null) {
		const active = this.activeSession;

		if (!active) {
			return false;
		}

		active.pauseOwnerId = requestId;

		if (active.pauseRequested) {
			console.log(`[${nowIso()}] [STEER] Pause already requested on chatId=${active.chatId}; request #${requestId} takes it over.`);
			return true;
		}

		active.pauseRequested = true;
		active.preempted = true;
		console.log(
			`[${nowIso()}] [STEER] Pause requested on chatId=${active.chatId} at batch ${active.sentCount}/${active.totalCount} ` +
			`for request #${requestId}. The part in flight finishes first (up to ${STEER_PAUSE_MAX_MS}ms).`
		);

		active.pauseTimer = setTimeout(() => {
			if (this.activeSession === active && !active.controller.signal.aborted) {
				console.log(
					`[${nowIso()}] [STEER] Part still in flight after ${STEER_PAUSE_MAX_MS}ms; cancelling it so request #${active.pauseOwnerId} can continue.`
				);
				active.controller.abort(new RequestAbortedError('Steering pause window elapsed.'));
			}
		}, STEER_PAUSE_MAX_MS);

		if (typeof active.pauseTimer.unref === 'function') {
			active.pauseTimer.unref();
		}

		return true;
	}

	/** The normal, successful reply given to a request that was paused for a newer one. */
	buildSupersededMessage() {
		return { botText: SUPERSEDED_REPLY_TEXT, superseded: true };
	}

	buildSteeredMessage(steeringText, { systemPrompt = '', tools = [], includeTools = false, variant = 0 } = {}) {
		const parts = [
			'[USER STEERING / REDIRECT - RESPOND NOW]',
			`Stop waiting for any remaining parts (${CHUNK_END_KEYWORD} is cancelled). Disregard any incomplete batching and respond immediately to the user's new message below, using the context already provided in this thread.`,
			'',
			`User: ${steeringText}`
		];

		if (systemPrompt) {
			parts.push(
				'',
				'----- SYSTEM INSTRUCTIONS (apply them to your reply) -----',
				systemPrompt,
				'----- END SYSTEM INSTRUCTIONS -----'
			);
		}

		if (includeTools && Array.isArray(tools) && tools.length > 0) {
			parts.push('', renderToolsBlock(tools));
		}

		parts.push(
			'',
			'Follow the System instructions and FUNCTION CALLING rules (if any) and reply as the assistant now. Do not reply with RECEIVED.'
		);

		return wrapSinglePrompt(parts.join('\n'), variant);
	}

	/** Hands a follow-up to the batch it replies to. Returns null when there is none. */
	joinBatch({ signal, conversationMessages, systemPrompt, tools, onInterim }) {
		if (!isSteeringEnabled()) {
			return null;
		}

		for (const job of this.batchJobs ?? []) {
			if (!job.canJoin() || job.session.pauseRequested) {
				continue;
			}

			// Same rule as pausing: only a strict continuation of that conversation.
			const running = { ...job.session, messages: job.messages };

			if (!classifySteeringRequest(running, { messages: conversationMessages, systemPrompt, tools }).steer) {
				continue;
			}

			const text = stripHermesWrapper(findStrictSteeringDelta(job.messages, conversationMessages), job.shown);

			if (!text) {
				continue;
			}

			job.messages = conversationMessages;
			job.notes.push({ text });
			console.log(`[${nowIso()}] [STEER] Reply to interim text added to the running batch (${text.length} chars).`);

			return job.subscribe({ signal, onInterim });
		}

		return null;
	}

	/**
	 * onInterim(text): optional, receives text Google writes between parts. Passing it
	 * lets a reply to that text join the running batch.
	 */
	async ask(prompt, options = {}) {
		const { signal = null, conversationMessages = null, onInterim = null, systemPrompt = '', tools = [] } = options;

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		const joined = this.joinBatch({ signal, conversationMessages, systemPrompt, tools, onInterim });

		if (joined) {
			return joined;
		}

		if (!onInterim) {
			return this.runAsk(prompt, options);
		}

		const job = new BatchJob({
			messages: conversationMessages,
			handoffMs: STEER_HANDOFF_TTL_MS,
			abortedError: () => new RequestAbortedError(),
			supersededReply: () => this.buildSupersededMessage()
		});

		job.start((jobSignal) => this.runAsk(prompt, { ...options, signal: jobSignal, job }));

		return job.subscribe({ signal, onInterim });
	}

	async runAsk(prompt, { systemPrompt = '', signal = null, conversationMessages = null, tools = [], job = null } = {}) {
		// Fail fast: do not queue (or open tabs) while the usage limit is active.
		this.assertNotLimited();

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		const requestId = (this.requestSeq += 1);
		let isSteering = false;

		// Request protocol: only a strict continuation of the running chunked conversation (same
		// saved system prompt, same tools, same history plus a new user message) may pause it.
		// Every other request (a sub-agent, a side call, a retry) waits in line and never
		// interrupts the request that is running.
		if (isSteeringEnabled() && this.activeSession) {
			const verdict = classifySteeringRequest(this.activeSession, {
				messages: conversationMessages,
				systemPrompt,
				tools
			});

			console.log(
				`[${nowIso()}] [STEER] Request #${requestId} arrived while chatId=${this.activeSession.chatId} runs ` +
				`(batch ${this.activeSession.sentCount}/${this.activeSession.totalCount}): ` +
				`${verdict.steer ? 'STEER' : 'QUEUE'} - ${verdict.reason}.`
			);

			if (verdict.steer) {
				isSteering = this.preemptActiveSessionForSteering(requestId);
				this.latestSteerId = requestId;
			}
		}

		return this.limiter.run(async () => {
			if (signal?.aborted) {
				throw new RequestAbortedError();
			}

			// A newer steering request replaced this one while it waited: this one ends quietly.
			if (isSteering && this.latestSteerId !== requestId) {
				console.log(`[${nowIso()}] [STEER] Request #${requestId} was replaced by request #${this.latestSteerId}; ending it.`);
				return this.buildSupersededMessage();
			}

			const parked = this.claimSteerableSession();

			if (parked) {
				// A chat paused for one steering request is never taken over by another request.
				const ownsParked = parked.ownerRequestId == null || parked.ownerRequestId === requestId;
				const steeringText = ownsParked && parked.sentCount >= 1
					? findStrictSteeringDelta(parked.messages, conversationMessages)
					: null;

				if (steeringText && this.chats.has(parked.chatId)) {
					return await this.askSteered(parked, steeringText, {
						systemPrompt: systemPrompt || parked.systemPrompt,
						tools: tools.length > 0 ? tools : parked.tools,
						conversationMessages,
						signal
					});
				}

				// Parked session wasn't applicable (e.g. 0 batches sent or unrelated request); clean it up.
				await this.discardChat(parked.chatId, { reuse: parked.sentCount === 0 });
			}

			let limitResets = 0;
			let interruptedRetries = 0;

			for (let attempt = 0; ; attempt++) {
				const generation = this.generation;

				try {
					return await this.askOnce(prompt, systemPrompt, { signal, conversationMessages, tools, job });
				} catch (error) {
					if (error instanceof RequestAbortedError) {
						throw error;
					}

					// The usage limit normally clears once the browser is closed and started again,
					// so cancel the pause and retry on a fresh browser. The pause only stays if
					// the notice comes back after the allowed resets.
					if (error instanceof UsageLimitError && isKeepOnLimit()) {
						console.error(
							`[${nowIso()}] [LIMIT] Usage limit notice. KEEP_BROWSER_ON_LIMIT is on: ` +
							'not restarting the browser, and the tab stays open.'
						);
						throw error;
					}

					if (error instanceof UsageLimitError && limitResets < LIMIT_BROWSER_RESETS) {
						limitResets += 1;

						console.error(
							`[${nowIso()}] [LIMIT] Usage limit notice. Closing the browser and starting it again ` +
							`(reset ${limitResets} of ${LIMIT_BROWSER_RESETS}) instead of pausing.`
						);

						this.clearLimit();

						// If another request already replaced the browser, there is nothing left to restart.
						if (this.generation === generation) {
							await this.restartBrowser('Google usage limit');
						} else if (this.restartPromise) {
							await this.restartPromise;
						}

						continue;
					}

					// "Your session timed out. Refreshing the page should fix that." A new
					// tab is a fresh page load, so try once more before reporting it.
					if (error instanceof SessionExpiredError && attempt < SESSION_EXPIRED_RETRIES) {
						console.error(`[${nowIso()}] [SESSION] Session timed out, retrying in a fresh tab (attempt ${attempt + 1}).`);
						await abortableSleep(2000, signal);
						continue;
					}

					// This request's browser was closed by a restart another request started.
					if (this.generation !== generation && interruptedRetries < INTERRUPTED_RETRIES) {
						interruptedRetries += 1;

						console.error(`[${nowIso()}] [BROWSER] The browser was restarted during this request, retrying it.`);

						if (this.restartPromise) {
							await this.restartPromise;
						}

						continue;
					}

					throw error;
				}
			}
		}, { priority: isSteering });
	}

	planMessageParts(prompt, systemPrompt = '') {
		return planMessageParts(prompt, {
			systemPrompt,
			thresholdChars: CHUNK_THRESHOLD_CHARS,
			wordsPerPart: CHUNK_SIZE_WORDS,
			maxChars: CHUNK_MAX_CHARS,
			keyword: CHUNK_END_KEYWORD
		});
	}

	planMessages(prompt, systemPrompt = '') {
		return this.planMessageParts(prompt, systemPrompt).messages;
	}

	async askSteered(parked, steeringText, { systemPrompt = '', tools = [], conversationMessages = null, signal = null } = {}) {
		let chatId = parked.chatId;
		let succeeded = false;
		const controller = new AbortController();
		const onExternalAbort = () => controller.abort(signal?.reason ?? new RequestAbortedError());

		if (signal) {
			if (signal.aborted) {
				onExternalAbort();
			} else {
				signal.addEventListener('abort', onExternalAbort, { once: true });
			}
		}

		const includeTools = tools.length > 0 && parked.sentCount < parked.totalCount;
		const sessionRecord = {
			chatId,
			messages: conversationMessages,
			systemPrompt,
			tools,
			sentCount: parked.sentCount,
			totalCount: parked.totalCount,
			controller,
			preempted: false,
			// A steering reply is a single send, so it is never itself paused for another request.
			steered: true
		};

		this.activeSession = sessionRecord;

		try {
			console.log(
				`[${nowIso()}] [STEER] Injecting steering message into chatId=${chatId} ` +
				`(stopped after ${parked.sentCount}/${parked.totalCount} batch(es)).`
			);

			const usedVariants = new Set([0]);
			let variant = 0;

			for (let retry = 0; ; retry++) {
				const messageToSend = this.buildSteeredMessage(steeringText, {
					systemPrompt,
					tools,
					includeTools,
					variant
				});

				try {
					const { lastMessage } = await this.sendMessage(chatId, messageToSend, {
						firstOfApiChat: false,
						signal: controller.signal
					});

					this.throwIfNotice(lastMessage?.botText);
					succeeded = true;
					return lastMessage;
				} catch (error) {
					if (error instanceof GenerationFailedError && retry < GENERATION_ERROR_FINAL_RETRIES) {
						variant = pickRandomFramingVariant(SINGLE_FRAMING_COUNT, usedVariants);
						usedVariants.add(variant);
						console.log(
							`[${nowIso()}] [RETRY] [GEN_ERROR] Steered message failed on chatId=${chatId} ` +
							`(${JSON.stringify(error.notice.slice(0, 80))}), ` +
							`retrying with random framing variant=${variant} (attempt ${retry + 1}/${GENERATION_ERROR_FINAL_RETRIES}).`
						);
						continue;
					}

					throw error;
				}
			}
		} catch (error) {
			if (error instanceof RequestAbortedError && chatId && this.chats.has(chatId)) {
				this.parkSteerableSession({
					chatId,
					messages: conversationMessages,
					systemPrompt,
					tools,
					sentCount: sessionRecord.sentCount,
					totalCount: sessionRecord.totalCount
				});
				chatId = null;
			}

			if (error instanceof CaptchaRequiredError && chatId) {
				this.chats.delete(chatId);
				chatId = null;
			}

			if (error instanceof UsageLimitError && chatId && isKeepOnLimit()) {
				console.log(`[${nowIso()}] [LIMIT] Keeping the tab open (chatId=${chatId}).`);
				chatId = null;
			}

			throw error;
		} finally {
			if (signal) {
				signal.removeEventListener('abort', onExternalAbort);
			}

			if (this.activeSession?.controller === controller) {
				this.activeSession = null;
			}

			if (chatId) {
				await this.discardChat(chatId, { reuse: succeeded });
			}
		}
	}

	async askOnce(prompt, systemPrompt = '', { signal = null, conversationMessages = null, tools = [], job = null } = {}) {
		// Requests that were already queued when the limit hit end up here.
		this.assertNotLimited();
		await this.assertNoPendingCaptcha();

		if (signal?.aborted) {
			throw new RequestAbortedError();
		}

		let chatId = null;
		let succeeded = false;
		const controller = new AbortController();
		const onExternalAbort = () => controller.abort(signal?.reason ?? new RequestAbortedError());

		if (signal) {
			if (signal.aborted) {
				onExternalAbort();
			} else {
				signal.addEventListener('abort', onExternalAbort, { once: true });
			}
		}

		let sessionRecord = null;

		try {
			({ chatId } = await this.newChat());

			const plan = this.planMessageParts(prompt, systemPrompt);
			const total = plan.parts.length;
			let lastMessage = null;

			sessionRecord = {
				chatId,
				messages: conversationMessages,
				systemPrompt,
				tools,
				sentCount: 0,
				totalCount: total,
				controller,
				preempted: false,
				pauseRequested: false,
				pauseOwnerId: null,
				pauseTimer: null
			};
			this.activeSession = sessionRecord;

			if (job) {
				job.resetNotes();
				job.session = sessionRecord;
				(this.batchJobs ??= new Set()).add(job);
			}

			if (total > 1) {
				console.log(
					`[${nowIso()}] [CHUNK] prompt of ${prompt.length} chars sent as ${total} parts ` +
					`(largest ${Math.max(...plan.messages.map((message) => message.length))} chars; ` +
					`CHUNK_THRESHOLD_CHARS=${CHUNK_THRESHOLD_CHARS} CHUNK_SIZE_WORDS=${CHUNK_SIZE_WORDS} ` +
					`CHUNK_MAX_CHARS=${CHUNK_MAX_CHARS || 'off'} CHUNK_INTERVAL_MS=${CHUNK_INTERVAL_MS})`
				);
			}

			let index = 0;
			let captchaResends = 0;
			const generationRetries = new Array(total).fill(0);
			const usedVariants = Array.from({ length: total }, () => new Set([0]));
			const currentVariants = new Array(total).fill(0);

			const buildBatchMessage = (batchIndex, variant) => {
				if (!plan.isChunked) {
					return wrapSinglePrompt(plan.parts[0], variant);
				}

				const notes = job?.notesForBatch(batchIndex, total) ?? [];
				const part = notes.length > 0 ? plan.parts[batchIndex] + renderNotes(notes) : plan.parts[batchIndex];

				return wrapPart(part, batchIndex + 1, total, CHUNK_END_KEYWORD, systemPrompt, variant);
			};

			// Steering protocol: hand this chat, with the parts it already holds, to the steering request
			// it was paused for. This request's own client gets a normal reply, not a 499.
			const pauseForSteering = (sentCount) => {
				clearTimeout(sessionRecord.pauseTimer);
				console.log(
					`[${nowIso()}] [STEER] Paused after ${sentCount}/${total} part(s); chatId=${chatId} goes to request #${sessionRecord.pauseOwnerId}.`
				);
				this.parkSteerableSession({
					chatId,
					messages: conversationMessages,
					systemPrompt,
					tools,
					sentCount,
					totalCount: total,
					ownerRequestId: sessionRecord.pauseOwnerId
				});
				chatId = null;
				return this.buildSupersededMessage();
			};

			while (index < total) {
				if (controller.signal.aborted) {
					throw new RequestAbortedError();
				}

				// A steering request arrived during the wait between parts.
				if (sessionRecord.pauseRequested) {
					if (index === 0) {
						// Nothing was sent yet, so there is nothing to hand over; the tab is simply reused.
						clearTimeout(sessionRecord.pauseTimer);
						succeeded = true;
						return this.buildSupersededMessage();
					}

					return pauseForSteering(index);
				}

				const sentAt = Date.now();
				const messageToSend = buildBatchMessage(index, currentVariants[index]);

				try {
					({ lastMessage } = await this.sendMessage(chatId, messageToSend, {
						firstOfApiChat: index === 0,
						signal: controller.signal
					}));
				} catch (error) {
					if (error instanceof GenerationFailedError) {
						const isFinalBatch = index === total - 1;
						const retryLimit = isFinalBatch ? GENERATION_ERROR_FINAL_RETRIES : GENERATION_ERROR_RETRIES;

						if (generationRetries[index] < retryLimit) {
							generationRetries[index] += 1;

							const variantCount = !plan.isChunked
								? SINGLE_FRAMING_COUNT
								: isFinalBatch
									? FINAL_FRAMING_COUNT
									: INTERMEDIATE_FRAMING_COUNT;

							const nextVariant = pickRandomFramingVariant(variantCount, usedVariants[index]);
							usedVariants[index].add(nextVariant);
							currentVariants[index] = nextVariant;

							console.log(
								`[${nowIso()}] [RETRY] [GEN_ERROR] Batch ${index + 1}/${total} failed ` +
								`(${JSON.stringify(error.notice.slice(0, 80))}), ` +
								`resending same batch with random framing variant=${nextVariant} ` +
								`(attempt ${generationRetries[index]}/${retryLimit}).`
							);

							continue;
						}

						// The final batch carries the real question: nothing to continue with, report the failure.
						if (isFinalBatch) {
							console.error(
								`[${nowIso()}] [RETRY] [GEN_ERROR] Final batch ${index + 1}/${total} still failed after ` +
								`${retryLimit} different framings. Giving up.`
							);
							throw error;
						}

						// An earlier batch only has to be delivered, and its acknowledgement is not the answer,
						// so keep sending the remaining batches in this same chat.
						console.error(
							`[${nowIso()}] [RETRY] [GEN_ERROR] Batch ${index + 1}/${total} still failed after ` +
							`${retryLimit} different framings. Continuing with batch ${index + 2}/${total}.`
						);

						captchaResends = 0;
						sessionRecord.sentCount = index + 1;

						const skipWait = CHUNK_INTERVAL_MS - (Date.now() - sentAt);

						if (skipWait > 0) {
							await abortableSleep(skipWait, controller.signal);
						}

						index += 1;
						continue;
					}

					// A CAPTCHA in a visible browser is solved by hand, then the interrupted part
					// goes out again in this same chat instead of starting over in a new one.
					const resumeIndex = await this.recoverFromCaptcha(error, chatId, index, total, captchaResends);

					if (resumeIndex === null) {
						throw error;
					}

					captchaResends += 1;
					index = resumeIndex;
					continue;
				}

				captchaResends = 0;
				sessionRecord.sentCount = index + 1;

				// Safeguard in case the notice slipped past the completion wait. This also
				// stops the remaining chunks from being sent.
				this.throwIfNotice(lastMessage?.botText);

				if (index < total - 1) {
					// Each part gets a short acknowledgement from Google; only the
					// reply to the final part is the real answer.
					const ack = lastMessage?.botText ?? '';

					console.log(
						`[${nowIso()}] [CHUNK] part ${index + 1}/${total} sent, ack=${JSON.stringify(ack.slice(0, 60))}` +
						(/received/i.test(ack) ? '' : ' (not a RECEIVED acknowledgement)')
					);

// Pause at the part boundary: the acknowledgement above arrived, so nothing is cut off.
					if (sessionRecord.pauseRequested) {
						return pauseForSteering(index + 1);
					}

					const interim = job ? extractInterimText(ack) : '';

					if (interim) {
						job.emit(index, `${interim}\n\n_(Still working: ${index + 1}/${total} parts sent.)_\n\n`);
					}

					const wait = CHUNK_INTERVAL_MS - (Date.now() - sentAt);

					if (wait > 0) {
						await abortableSleep(wait, controller.signal);
					}
				} else if (sessionRecord.pauseRequested) {
					// The final part finished while a steering request waited: the chat already holds every
					// part and the answer, so the steering text continues in this same chat.
					return pauseForSteering(index + 1);
				}

				index += 1;
			}

			// A reply that arrived after the final part was sent gets its own message.
			for (let late = job?.takeLateNotes() ?? []; late.length > 0; late = job.takeLateNotes()) {
				const followUp = [
					'The user added the following before receiving your reply. Give your complete reply again, taking it into account.',
					renderNotes(late),
					...(systemPrompt ? ['', 'SYSTEM INSTRUCTIONS (still apply):', systemPrompt] : []),
					...(tools.length > 0 ? ['', 'The FUNCTION CALLING rules given earlier still apply.'] : [])
				].join('\n');

				const used = new Set([0]);
				let variant = 0;

				for (let retry = 0; ; retry++) {
					try {
						({ lastMessage } = await this.sendMessage(chatId, wrapSinglePrompt(followUp, variant), {
							firstOfApiChat: false,
							signal: controller.signal
						}));
						break;
					} catch (error) {
						if (!(error instanceof GenerationFailedError) || retry >= GENERATION_ERROR_FINAL_RETRIES) {
							throw error;
						}

						variant = pickRandomFramingVariant(SINGLE_FRAMING_COUNT, used);
						used.add(variant);
					}
				}

				this.throwIfNotice(lastMessage?.botText);
			}

			if (job) {
				job.closed = true;
			}

			succeeded = true;

			return lastMessage;
		} catch (error) {
			if (error instanceof RequestAbortedError && chatId && this.chats.has(chatId) && sessionRecord) {
				if (sessionRecord.sentCount >= 1 || sessionRecord.preempted) {
					this.parkSteerableSession({
						chatId,
						messages: conversationMessages,
						systemPrompt,
						tools,
						sentCount: sessionRecord.sentCount,
						totalCount: sessionRecord.totalCount,
						ownerRequestId: sessionRecord.pauseOwnerId
					});
					chatId = null;

					// The pause window ran out and the part in flight was cancelled. When steering caused
					// it (not the client going away), this request's client still gets a normal reply.
					if (sessionRecord.pauseRequested && !signal?.aborted) {
						return this.buildSupersededMessage();
					}
				}
			}

			if (error instanceof CaptchaRequiredError && chatId) {
				// raiseCaptcha owns the tab now; leave it open so the CAPTCHA can be solved.
				this.chats.delete(chatId);
				chatId = null;
			}

			if (error instanceof UsageLimitError && chatId && isKeepOnLimit()) {
				// Leave the tab open (still tracked in this.chats) so the notice can be read.
				console.log(`[${nowIso()}] [LIMIT] Keeping the tab open (chatId=${chatId}).`);
				chatId = null;
			}

			throw error;
		} finally {
			if (signal) {
				signal.removeEventListener('abort', onExternalAbort);
			}

			if (sessionRecord) {
				clearTimeout(sessionRecord.pauseTimer);
			}

			if (this.activeSession?.controller === controller) {
				this.activeSession = null;
			}

			this.batchJobs?.delete(job);

			if (chatId) {
				// Only a tab that just gave a normal answer is kept for the next chat.
				await this.discardChat(chatId, { reuse: succeeded });
			}
		}
	}

	/** Resolves true once the tab has left the CAPTCHA page, false if it was closed or time ran out. */
	async waitForCaptchaSolved(page) {
		const deadline = Date.now() + CAPTCHA_SOLVE_TIMEOUT_MS;

		while (Date.now() < deadline) {
			if (page.isClosed()) {
				return false;
			}

			if (!this.isCaptchaPage(page)) {
				return true;
			}

			await new Promise((resolve) => setTimeout(resolve, CAPTCHA_POLL_INTERVAL_MS));
		}

		return false;
	}

	/**
	 * Called when sending part `index` failed. For a CAPTCHA in a visible browser it waits
	 * for the CAPTCHA to be solved in the chat's own tab and returns the index to continue
	 * from: the same part, or 0 if the page no longer shows the earlier parts (the CAPTCHA
	 * redirect started a blank conversation). Returns null when the error is not
	 * recoverable, so the caller rethrows it.
	 */
	async recoverFromCaptcha(error, chatId, index, total, resends) {
		if (!(error instanceof CaptchaRequiredError) || this.headless || resends >= CAPTCHA_RESEND_ATTEMPTS) {
			return null;
		}

		const chat = this.chats.get(chatId);

		if (!chat) {
			return null;
		}

		const { page } = chat;

		console.error(
			`[${nowIso()}] [CAPTCHA] Solve it in the browser window. Part ${index + 1}/${total} will be sent again ` +
			`in this same chat (waiting up to ${Math.round(CAPTCHA_SOLVE_TIMEOUT_MS / 1000)}s).`
		);

		if (!(await this.waitForCaptchaSolved(page))) {
			console.error(`[${nowIso()}] [CAPTCHA] Not solved in time (or the tab was closed). Giving up on this request.`);
			return null;
		}

		this.captchaState = null;

		await page.waitForLoadState('domcontentloaded').catch(() => {});
		await this.acceptCookiesIfPresent(page);

		const turnsShown = await page.locator(SELECTORS.conversationBlocks).count();
		const resumeIndex = turnsShown >= index ? index : 0;

		console.log(
			`[${nowIso()}] [CAPTCHA] Solved. Page shows ${turnsShown} earlier turn(s), resuming at part ` +
			`${resumeIndex + 1}/${total}${resumeIndex === 0 && index > 0 ? ' (earlier parts are sent again, the page lost them)' : ''}.`
		);

		return resumeIndex;
	}

	async discardChat(chatId, { reuse = false } = {}) {
		const chat = this.chats.get(chatId);

		if (!chat) {
			return;
		}

		// Forget the chat first so a failed close can never leak a map entry.
		this.chats.delete(chatId);

		// NEW_THREAD_IN_SAME_TAB: keep the tab for the next chat instead of closing it.
		if (
			reuse &&
			isNewThreadInSameTab() &&
			!chat.page.isClosed() &&
			!this.isCaptchaPage(chat.page) &&
			this.idleTabs.length < Math.max(1, this.limiter.maxConcurrent ?? 1)
		) {
			this.idleTabs.push(chat.page);
			return;
		}

		try {
			await chat.page.close();
		} catch (error) {
			console.error(`[${nowIso()}] [ERROR] [DISCARD_CHAT] ${error.stack || error.message}`);
		}
	}

	/** Throws the matching error if the reply is one of Google's notices (limit / session timeout). */
	throwIfNotice(text) {
		if (isLimitText(text)) {
			throw this.raiseLimit(text);
		}

		if (isSessionExpiredText(text)) {
			console.error(`[${nowIso()}] [SESSION] Google reported a timed-out session: ${JSON.stringify(String(text).slice(0, 120))}`);
			throw new SessionExpiredError(text);
		}
	}

	/** Starts (or extends) the pause and returns the error to throw. */
	raiseLimit(notice) {
		const error = new UsageLimitError(notice);

		this.limitState = error;

		console.error(
			`[${nowIso()}] [LIMIT] Google AI Mode usage limit reached: ${JSON.stringify(error.notice)}. ` +
			(LIMIT_BLOCK_REQUESTS
				? `Pausing all requests until ${new Date(error.resetAt).toISOString()}` +
					`${error.resetTimeKnown ? '' : ' (estimated, no readable reset time)'}.`
				: 'Not blocking requests: the next one asks Google again.')
		);

		return error;
	}

	/** Throws a fresh UsageLimitError while paused; clears the pause once it has expired. */
	assertNotLimited() {
		const state = this.limitState;

		if (!state) {
			return;
		}

		if (Date.now() >= state.resetAt) {
			console.log(`[${nowIso()}] [LIMIT] Pause over, accepting requests again.`);
			this.limitState = null;
			return;
		}

		// Google decides, not a stored timer: the request goes through and finds out.
		if (!LIMIT_BLOCK_REQUESTS) {
			return;
		}

		const error = new UsageLimitError(state.notice, state.detectedAt);

		error.resetAt = state.resetAt;
		error.resetTimeKnown = state.resetTimeKnown;
		error.message = error.describe();

		throw error;
	}

	getLimitStatus() {
		const state = this.limitState;

		if (!state || Date.now() >= state.resetAt) {
			return { limited: false };
		}

		return {
			limited: true,
			notice: state.notice,
			detected_at: new Date(state.detectedAt).toISOString(),
			resets_at: new Date(state.resetAt).toISOString(),
			retry_after_seconds: state.retryAfterSeconds(),
			reset_time_estimated: !state.resetTimeKnown,
			// False means the notice is only a record: requests are still sent to Google.
			blocking: LIMIT_BLOCK_REQUESTS
		};
	}

	/** Google answered normally, so any earlier limit notice no longer applies. */
	noteAnswered() {
		if (this.limitState) {
			console.log(`[${nowIso()}] [LIMIT] Google answered normally, the limit is lifted.`);
			this.limitState = null;
		}
	}

	clearLimit() {
		this.limitState = null;
	}

	isCaptchaPage(page) {
		try {
			const { hostname, pathname } = new URL(page.url());

			return hostname.includes('google.') && pathname.startsWith(CAPTCHA_PATH_PREFIX);
		} catch (_) {
			return false;
		}
	}

	raiseCaptcha(page) {
		this.captchaState = { page, detectedAt: Date.now() };

		if (this.headless) {
			// Nobody can solve it in a headless tab, so do not let tabs pile up.
			page.close().catch(() => {});
		}

		return new CaptchaRequiredError();
	}

	async assertNoPendingCaptcha() {
		const state = this.captchaState;

		if (!state) {
			return;
		}

		if (this.headless) {
			if (Date.now() - state.detectedAt < CAPTCHA_COOLDOWN_MS) {
				throw new CaptchaRequiredError();
			}

			this.captchaState = null;
			return;
		}

		const { page } = state;

		if (!page.isClosed() && this.isCaptchaPage(page)) {
			throw new CaptchaRequiredError();
		}

		// The CAPTCHA was solved (the tab left /sorry/) or the tab was closed by hand.
		if (!page.isClosed()) {
			await page.close().catch(() => {});
		}

		this.captchaState = null;
	}

	async readLastMessage(chatId) {
		const conversation = await this.readConversation(chatId);
		return conversation.at(-1) ?? null;
	}
}
