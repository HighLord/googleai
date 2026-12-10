// Protocol test with a stubbed browser. Run from the repo root: node /home/claude/test/steer.test.mjs
process.env.CHUNK_THRESHOLD_CHARS = '1000';
process.env.CHUNK_SIZE_WORDS = '50';
process.env.CHUNK_INTERVAL_MS = '40';
process.env.STEER_PAUSE_MAX_MS = '600';
process.env.STEER_HANDOFF_TTL_MS = '5000';

const repo = process.cwd();
const mod = await import(`${repo}/aimodeClient.js`);
const { AiModeClient, RequestAbortedError, classifySteeringRequest, findStrictSteeringDelta } = mod;

let failures = 0;
const check = (name, ok, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
	if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const words = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ');

const SYS = { role: 'system', content: 'You are the main agent.' };
const U1 = { role: 'user', content: 'first task' };
const U2 = { role: 'user', content: 'actually do this instead' };
const BIG = words(700, 'w'); // 700 words at 50 words per part = about 14 parts

function makeClient({ slowPart = null, slowMs = 5000, partMs = 120 } = {}) {
	const c = new AiModeClient({ maxConcurrentTabs: 1 });
	const log = { sends: [], newChats: 0, discards: [], maxOpen: 0 };
	let n = 0;
	c.newChat = async () => {
		const chatId = `chat-${++n}`;
		c.chats.set(chatId, { page: { isClosed: () => false } });
		log.newChats += 1;
		log.maxOpen = Math.max(log.maxOpen, c.chats.size);
		return { chatId };
	};
	c.discardChat = async (chatId, o) => { log.discards.push({ chatId, reuse: o?.reuse }); c.chats.delete(chatId); };
	c.sendMessage = async (chatId, message, { signal } = {}) => {
		const isAck = /RECEIVED/.test(message) && !/<<END_OF_MESSAGE>>.*respond|Do not reply with RECEIVED/.test(message);
		const steered = message.includes('USER STEERING');
		const partNo = (message.match(/PART (\d+) OF/) || message.match(/(\d+) OF \d+/) || [])[1];
		log.sends.push({ chatId, steered, partNo: partNo ? Number(partNo) : null, t: Date.now() });
		const ms = slowPart && log.sends.length === slowPart ? slowMs : partMs;
		await new Promise((resolve, reject) => {
			const t = setTimeout(resolve, ms);
			signal?.addEventListener('abort', () => { clearTimeout(t); reject(new RequestAbortedError()); }, { once: true });
		});
		const botText = steered ? 'STEERED ANSWER' : (isAck ? 'RECEIVED' : 'FINAL ANSWER');
		return { completion: 'ok', lastMessage: { botText } };
	};
	return { c, log };
}

const ask = (c, text, messages, extra = {}) =>
	c.ask(text, { systemPrompt: 'SP', conversationMessages: messages, tools: [], ...extra });

// ---- pure functions
check('strict delta: extension returns new user text', findStrictSteeringDelta([SYS, U1], [SYS, U1, U2]) === 'actually do this instead');
check('strict delta: identical retry is null', findStrictSteeringDelta([SYS, U1], [SYS, U1]) === null);
check('strict delta: different first message is null', findStrictSteeringDelta([SYS, U1], [{ role: 'system', content: 'sub-agent' }, U1, U2]) === null);
check('strict delta: single-message side call is null', findStrictSteeringDelta([SYS, U1], [U2]) === null);
const active = { totalCount: 14, systemPrompt: 'SP', tools: [], messages: [SYS, U1] };
check('classify: continuation steers', classifySteeringRequest(active, { messages: [SYS, U1, U2], systemPrompt: 'SP', tools: [] }).steer === true);
check('classify: different tools queue', classifySteeringRequest(active, { messages: [SYS, U1, U2], systemPrompt: 'SP', tools: [{ name: 'Edit' }] }).steer === false);
check('classify: old fallback case (different last user msg, >1 msgs) now queues', classifySteeringRequest(active, { messages: [{ role: 'system', content: 'other' }, { role: 'user', content: 'a' }, U2], systemPrompt: 'SP', tools: [] }).steer === false);

// ---- S1: steering pauses at a part boundary, same chat, no 499, no new tab
{
	const { c, log } = makeClient();
	const a = ask(c, BIG, [SYS, U1]);
	await sleep(500);
	const b = ask(c, BIG + ' more', [SYS, U1, U2]);
	const [ra, rb] = await Promise.all([a.then((v) => ({ v }), (e) => ({ e })), b.then((v) => ({ v }), (e) => ({ e })) ]);
	check('S1 old request ends normally (no throw / no 499)', !ra.e && ra.v?.superseded === true, ra.e ? ra.e.name : '');
	check('S1 steering request gets the steered answer', rb.v?.botText === 'STEERED ANSWER', rb.e ? rb.e.message : JSON.stringify(rb.v));
	check('S1 only one chat was ever opened', log.newChats === 1, `newChats=${log.newChats}`);
	check('S1 steered message went to the SAME chat', log.sends.filter((s) => s.steered).every((s) => s.chatId === 'chat-1') && log.sends.some((s) => s.steered));
	check('S1 never more than one tab open', log.maxOpen === 1);
	const chunkSends = log.sends.filter((s) => !s.steered).length;
	check('S1 remaining parts were not sent', chunkSends < 14 && chunkSends >= 3, `parts sent=${chunkSends}`);
}

// ---- S2: unrelated side request (different convo) never interrupts; runs afterwards
{
	const { c, log } = makeClient({ partMs: 60 });
	const a = ask(c, BIG, [SYS, U1]);
	await sleep(300);
	const side = ask(c, 'short side call', [{ role: 'user', content: 'make a title' }], { systemPrompt: 'OTHER' });
	const [ra, rs] = await Promise.all([a, side]);
	check('S2 main request completed normally with the real answer', ra.botText === 'FINAL ANSWER' && !ra.superseded, ra.botText);
	check('S2 side request answered afterwards', rs.botText === 'FINAL ANSWER');
	check('S2 never more than one tab open', log.maxOpen === 1, `maxOpen=${log.maxOpen}`);
}

// ---- S3: identical retry never interrupts
{
	const { c, log } = makeClient({ partMs: 60 });
	const a = ask(c, BIG, [SYS, U1]);
	await sleep(300);
	const retry = ask(c, BIG, [SYS, U1]);
	const [ra] = await Promise.all([a, retry]);
	check('S3 identical retry does not pause the running request', ra.botText === 'FINAL ANSWER' && !ra.superseded);
}

// ---- S4: part that never finishes -> forced cancel after STEER_PAUSE_MAX_MS, still graceful
{
	const { c, log } = makeClient({ slowPart: 4, slowMs: 10000 });
	const a = ask(c, BIG, [SYS, U1]);
	await sleep(450); // part 4 is hanging by now
	const t0 = Date.now();
	const b = ask(c, BIG + ' more', [SYS, U1, U2]);
	const [ra, rb] = await Promise.all([a.then((v) => ({ v }), (e) => ({ e })), b.then((v) => ({ v }), (e) => ({ e }))]);
	check('S4 old request still ends normally after a forced cancel', !ra.e && ra.v?.superseded === true, ra.e ? ra.e.name : '');
	check('S4 steering request answered in the same chat', rb.v?.botText === 'STEERED ANSWER' && log.newChats === 1, rb.e ? rb.e.message : '');
	check('S4 cancel only happened after the pause window', Date.now() - t0 >= 550, `${Date.now() - t0}ms`);
}

// ---- S5: steering during the FINAL part: chat already holds everything, steer continues there
{
	const { c, log } = makeClient({ partMs: 30 });
	let total = 0;
	const a = ask(c, BIG, [SYS, U1]);
	await sleep(60);
	total = c.activeSession.totalCount;
	// wait until the final part is in flight
	while (c.activeSession && c.activeSession.sentCount < total - 1) await sleep(5);
	const b = ask(c, BIG + ' more', [SYS, U1, U2]);
	const [ra, rb] = await Promise.all([a, b]);
	check('S5 final-part steering: old request superseded, steered answer returned', ra.superseded === true && rb.botText === 'STEERED ANSWER', `${ra.botText} / ${rb.botText}`);
	check('S5 same chat, no new tab', log.newChats === 1);
}

// ---- S6: steering request jumps ahead of an unrelated request that queued earlier
{
	const { c, log } = makeClient({ partMs: 80 });
	const order = [];
	const a = ask(c, BIG, [SYS, U1]);
	await sleep(250);
	const other = ask(c, 'unrelated', [{ role: 'user', content: 'x' }], { systemPrompt: 'OTHER' }).then((v) => { order.push('other'); return v; });
	await sleep(20);
	const b = ask(c, BIG + ' more', [SYS, U1, U2]).then((v) => { order.push('steer'); return v; });
	await Promise.all([a, other, b]);
	check('S6 steering request runs before the earlier-queued unrelated one', order[0] === 'steer' && order[1] === 'other', order.join(' -> '));
	check('S6 unrelated request did not destroy the parked chat', log.sends.some((s) => s.steered && s.chatId === 'chat-1'));
}

console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
