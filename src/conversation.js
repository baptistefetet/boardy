const config = require('./config');
const { LiveCall } = require('./live');
const { liveInstructions, liveContext, backendInstructions } = require('./prompts');
const { RATE, msToBytes, CHIME_OPEN, CHIME_CLOSE } = require('./audio');

// Startup history is capped at 8,192 rendered tokens by default: at 3 characters
// per token at worst, these caps stay near 6,000.
const HISTORY_CHARS = 12_000;
const TRANSCRIPT_CHARS = 6_000;
const BACKEND_END = new Set(['response.completed', 'response.failed', 'response.incomplete']);

const FRAME_MS = 20;
const FRAME_BYTES = msToBytes(FRAME_MS);
const SILENCE = Buffer.alloc(FRAME_BYTES);
const JITTER_FRAMES = 2; // queued before speech resumes after silence
const MAX_QUEUE_FRAMES = 500 / FRAME_MS; // bound latency after a stall

const tail = (text, max) => (text.length > max ? text.slice(-max) : text);

/**
 * One GPT-Live exchange. From the rising chime, stream the caller's audio in
 * real time. Fill gaps with silence so GPT-Live can detect the end of a turn.
 * Rules searches run on OpenAI's side (Responses delegation).
 */
class Conversation {
	constructor(session, target) {
		this.session = session;
		this.target = target;
		this.call = null;
		this.closed = false;
		this.closing = null;
		this.openedAt = null;
		this.speech = '';
		this.lastActive = 0; // last activation or end of a search holding the call
		this.delegations = new Map(); // id → { at, holdsOpen, texts }
		this.idleTimer = null;
		this.ticker = null;
		this.queue = []; // 20 ms frames
		this.partial = Buffer.alloc(0);
		this.primed = false;
	}

	async open() {
		const { session } = this;
		this.call = new LiveCall({
			model: config.LIVE_MODEL,
			instructions: liveInstructions(session.botName, session.game),
			input: [{
				type: 'message',
				role: 'developer',
				content: [{
					type: 'input_text',
					text: liveContext(session.botName, tail(session.formatHistory(), HISTORY_CHARS), tail(session.formatTranscript(), TRANSCRIPT_CHARS)),
				}],
			}],
			audio: { format: { type: 'audio/pcm', rate: RATE }, output: { voice: config.LIVE_VOICE } },
			delegation: {
				type: 'responses',
				responses: {
					model: config.TEXT_MODEL,
					instructions: backendInstructions(session.game),
					tools: [{ type: 'web_search' }],
					tool_choice: 'auto',
					reasoning: { effort: config.REASONING_EFFORT },
					service_tier: config.SERVICE_TIER,
				},
			},
		});
		this.call.on('audio', pcm => {
			if (!this.ticker || session.ending) return;
			session.speaker.write(pcm); // not activity: GPT-Live streams near-silence while idle
		});
		this.call.on('speech', delta => { this.speech += delta; });
		this.call.on('delegation', id => this.onDelegation(id));
		this.call.on('backend', (id, event) => this.onBackend(id, event));
		this.call.on('closed', () => {
			if (this.call.started) this.close(); // setup failures are reported by open()'s caller
		});
		await this.call.open();
		if (this.closed || session.ending) return;
		this.openedAt = new Date();
		this.startInput();
		this.summon(this.target);
	}

	write(pcm) {
		if (!this.ticker) return; // ignore audio until session.started
		let data = this.partial.length ? Buffer.concat([this.partial, pcm]) : pcm;
		while (data.length >= FRAME_BYTES) {
			this.queue.push(data.subarray(0, FRAME_BYTES));
			data = data.subarray(FRAME_BYTES);
		}
		this.partial = data;
		if (this.queue.length > MAX_QUEUE_FRAMES) this.queue.splice(0, this.queue.length - MAX_QUEUE_FRAMES);
	}

	/** Pace one frame per deadline. Correct timer drift and skip missed slots after a stall. */
	startInput() {
		let next = performance.now() + FRAME_MS;
		const tick = () => {
			const now = performance.now();
			if (now - next >= FRAME_MS) next = now;
			next += FRAME_MS;
			this.ticker = setTimeout(tick, next - now);
			this.call.appendAudio(this.nextFrame());
		};
		this.ticker = setTimeout(tick, FRAME_MS);
	}

	nextFrame() {
		if (!this.queue.length) this.primed = false;
		else if (this.queue.length >= JITTER_FRAMES) this.primed = true;
		return this.primed ? this.queue.shift() : SILENCE;
	}

	/** During setup only the target changes. Once ready, cue the player to speak. */
	summon(target) {
		this.target = target;
		if (!this.ticker) return;
		this.queue = [];
		this.partial = Buffer.alloc(0);
		this.primed = false;
		this.lastActive = Date.now();
		this.schedule();
		this.session.speaker.write(CHIME_OPEN);
	}

	/**
	 * Close LIVE_IDLE_MS after the last activation or end of a holding search. A
	 * search holds the call up to LIVE_DELEGATION_TIMEOUT_MS after its start if it
	 * started within LIVE_IDLE_MS of that activity or during a holding search, so
	 * that follow-up questions need no activation. "<name>, stop" ends the chain.
	 */
	schedule() {
		if (this.closed) return;
		clearTimeout(this.idleTimer);
		let end = this.lastActive + config.LIVE_IDLE_MS;
		for (const { at, holdsOpen } of this.delegations.values()) {
			if (holdsOpen) end = Math.max(end, at + config.LIVE_DELEGATION_TIMEOUT_MS);
		}
		this.idleTimer = setTimeout(() => this.close(), Math.max(0, end - Date.now()));
	}

	onDelegation(id) {
		const at = Date.now();
		const holdsOpen = at - this.lastActive <= config.LIVE_IDLE_MS || [...this.delegations.values()].some(d => d.holdsOpen);
		console.log(`[live] search ${id} started${holdsOpen ? '' : ', not holding the call'}`);
		this.delegations.set(id, { at, holdsOpen, texts: [] });
		this.schedule();
	}

	onBackend(id, event) {
		if (!event?.type?.endsWith('.delta')) console.log(`[live] search ${id} event ${event?.type}`);
		const delegation = this.delegations.get(id);
		if (!delegation) return;
		if (event.type === 'response.output_item.done' && event.item?.type === 'message') {
			for (const part of event.item.content || []) {
				if (part.type === 'output_text') delegation.texts.push(part.text);
			}
		} else if (BACKEND_END.has(event.type)) {
			this.delegations.delete(id);
			if (event.type !== 'response.completed') console.warn(`[live] search ${event.type}`);
			// GPT-Live speaks the answer, which joins the transcript: nothing is posted.
			if (delegation.texts.length) console.log(`[live] search ${id} answer: ${JSON.stringify(delegation.texts.join('\n'))}`);
			if (delegation.holdsOpen) this.lastActive = Date.now(); // time to speak the result
			this.schedule();
		}
	}

	/** Resolves once GPT-Live has finalized, so its last transcript deltas are kept. */
	close() {
		if (!this.closed) {
			this.closed = true;
			clearTimeout(this.idleTimer);
			clearTimeout(this.ticker);
			if (this.ticker && !this.session.ending) this.session.speaker.write(CHIME_CLOSE);
			this.ticker = null;
			this.queue = [];
			this.closing = (this.call ? this.call.close() : Promise.resolve()).then(() => this.session.onConversationClosed(this));
			this.session.onConversationClosing(this);
		}
		return this.closing;
	}
}

module.exports = { Conversation };
