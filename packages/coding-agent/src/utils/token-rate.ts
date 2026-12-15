/**
 * Token-throughput calculator shared by the status line (main session tok/s
 * badge) and the vibe worker aggregation ({@link aggregateVibeWorkerTokensPerSecond}).
 * Lives in `utils/` so neither the render layer nor the vibe runtime has to
 * depend on the other for a pure arithmetic helper.
 */
const MIN_DURATION_MS = 100;

type AssistantUsage = {
	output: number;
};

type AssistantLikeMessage = {
	role: "assistant";
	timestamp: number;
	duration?: number;
	usage: AssistantUsage;
};

type MaybeAssistantMessage = {
	role?: string;
	timestamp?: number;
	duration?: number;
	usage?: {
		output?: number;
	};
};

function isAssistantMessage(message: MaybeAssistantMessage | undefined): message is AssistantLikeMessage {
	return (
		message?.role === "assistant" &&
		typeof message.timestamp === "number" &&
		message.usage !== undefined &&
		typeof message.usage.output === "number"
	);
}

function getLastAssistantMessage(messages: ReadonlyArray<MaybeAssistantMessage>): AssistantLikeMessage | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (isAssistantMessage(message)) {
			return message;
		}
	}
	return null;
}

/**
 * Output tokens per second over `durationMs`: the one throughput formula for the status line, RPC
 * stats and usage rows. Null without output or below {@link MIN_DURATION_MS} (a cached or instant
 * response, whose rate means nothing).
 */
export function outputRate(outputTokens: number, durationMs: number | undefined): number | null {
	if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < MIN_DURATION_MS) return null;
	return (outputTokens * 1000) / durationMs;
}

export function calculateTokensPerSecond(
	messages: ReadonlyArray<MaybeAssistantMessage>,
	isStreaming: boolean,
	nowMs: number = Date.now(),
): number | null {
	const assistant = getLastAssistantMessage(messages);
	if (!assistant) return null;
	const durationMs =
		typeof assistant.duration === "number" && Number.isFinite(assistant.duration) && assistant.duration > 0
			? assistant.duration
			: isStreaming
				? nowMs - assistant.timestamp
				: undefined;
	return outputRate(assistant.usage.output, durationMs);
}

/**
 * Half-lives (ms of stream time) of the decayed-sum scales. Summing the
 * scales gives a kernel `Σ 2^(-age/τ)`: a long tail for inertia against
 * bursts, plus extra weight on the last few seconds so a sustained change
 * still shows within one scale or two.
 */
const METER_HALF_LIVES_MS = [5_000, 20_000, 80_000];
/**
 * Evidence gate on the longest scale: fewer decayed tokens, or less stream
 * time, than this is noise, not a rate — a provider's first buffered chunk
 * can carry hundreds of tokens in one delta.
 */
const METER_MIN_TOKENS = 200;
const METER_MIN_TIME_MS = 4_000;
/** Streamed text is batched and tokenized once per bucket. */
const METER_BUCKET_MS = 250;
/** Longest tail deferred to the next bucket so a token split across two buckets is counted once. */
const METER_CARRY_MAX_CHARS = 32;
/** Weight kept from earlier messages when a new billed count refines the hidden-token rate. */
const METER_HIDDEN_DECAY = 0.8;
/** Prior pulling the hidden-token rate toward zero, weighted like a message of this span. */
const METER_HIDDEN_PRIOR_MS = 10_000;
const LN2 = Math.LN2;

/**
 * Exponentially decayed token and time sums on one half-life. `time` is the
 * exact integral of the kernel over elapsed stream time, so `tokens / time`
 * is a kernel-weighted rate and `time` doubles as the effective window.
 */
class DecayedSums {
	tokens = 0;
	time = 0;

	constructor(readonly halfLifeMs: number) {}

	/**
	 * Age both sums by `dtMs` of stream time. The in-flight message also
	 * accumulates the kernel's integral into `time` and `hiddenRate` tokens per
	 * ms of it into `tokens`.
	 */
	advance(dtMs: number, inflight: boolean, hiddenRate: number): void {
		if (dtMs <= 0) return;
		const f = 2 ** (-dtMs / this.halfLifeMs);
		this.tokens *= f;
		this.time *= f;
		if (inflight) {
			const integral = (this.halfLifeMs / LN2) * (1 - f);
			this.time += integral;
			this.tokens += hiddenRate * integral;
		}
	}

	reset(): void {
		this.tokens = 0;
		this.time = 0;
	}
}

/** Streamed delta kinds the meter tokenizes; only `thinking_delta` can hide billed tokens. */
export type TokenRateDelta = "text_delta" | "thinking_delta" | "toolcall_delta";

/** A live tok/s readout: a {@link TokenRateMeter}, or a {@link TokenRateMirror} of one on another thread. */
export interface TokenRateReading {
	/** Tokens per second over the decayed window, or null until enough tokens have accumulated. */
	rate(nowMs?: number): number | null;
}

/**
 * Readout state of a {@link TokenRateMeter}, everything {@link TokenRateMeter.rate}
 * reads, as a worker-homed session's publisher sends it to main's {@link TokenRateMirror}.
 */
export interface TokenRateSnapshot {
	/** Per-scale decayed token sums, history plus the in-flight message. */
	tokens: number[];
	/** Per-scale decayed stream-time sums (ms), history plus the in-flight message. */
	time: number[];
	/** Wall time the sums were aged to; null between messages, when stream time stands still. */
	advancedTo: number | null;
	/** Hidden-token rate (tokens/ms) accruing past `advancedTo`; 0 outside the hidden phase. */
	hiddenRate: number;
	/** Streamed text of the open bucket, not yet tokenized into the sums. */
	pending: string;
}

/**
 * Kernel-weighted tok/s of per-scale sums aged `dtMs` past their last advance,
 * plus the untokenized bucket's `pendingTokens`; null below the evidence gate.
 */
function decayedRate(
	tokens: readonly number[],
	time: readonly number[],
	dtMs: number,
	hiddenRate: number,
	pendingTokens: number,
): number | null {
	let sumTokens = 0;
	let sumTime = 0;
	let evidenceTokens = 0;
	let evidenceTime = 0;
	for (let k = 0; k < METER_HALF_LIVES_MS.length; k++) {
		const f = 2 ** (-dtMs / METER_HALF_LIVES_MS[k]);
		const integral = (METER_HALF_LIVES_MS[k] / LN2) * (1 - f);
		evidenceTokens = tokens[k] * f + hiddenRate * integral + pendingTokens;
		evidenceTime = time[k] * f + integral;
		sumTokens += evidenceTokens;
		sumTime += evidenceTime;
	}
	if (evidenceTokens < METER_MIN_TOKENS || evidenceTime < METER_MIN_TIME_MS) return null;
	return (sumTokens * 1000) / sumTime;
}

/**
 * Live generation throughput for the working row: a kernel-weighted rate over
 * recent stream time, `Σ_scales tokens / Σ_scales time` with the sums decayed
 * on {@link METER_HALF_LIVES_MS}. A burst (a write's args) therefore shifts
 * the reading in proportion to its token mass against the last minute or so,
 * instead of replacing it.
 *
 * Streamed deltas are tokenized locally per bucket for the in-flight message
 * and kept in a separate set of sums. What the provider bills but never
 * streams — hidden or summarized reasoning, the tool-call envelope — is
 * modelled as a *hidden-token rate*: tokens accruing per ms of the message's
 * hidden phase (its silent lead-in and any stretch streaming thinking), on
 * top of the visible deltas, estimated from recent messages as
 * `Σ(billed − local) / Σ hidden-phase span`. The in-flight message credits
 * that rate live only while it is in its hidden phase: text and tool-call
 * deltas are streamed in full, so a long write after heavy thinking turns
 * reads its own rate. Once `usage.output` lands the residual is spread
 * uniformly over the span and the message merges into history. Additive, not
 * multiplicative: a fast burst of visible tokens is never amplified by what
 * earlier messages hid.
 *
 * Stream time runs from {@link begin} to {@link end}; callers pass the
 * message's own request-start timestamp and `timestamp + duration` (epoch ms,
 * the `Date.now()` clock) so dispatch latency never shortens a span. Tool
 * execution between messages neither ages the sums nor counts as time, so the
 * readout holds across it. Each `AgentSession` owns one meter, so background
 * subagents keep their own reading; {@link seed} restores it from the last
 * completed turn after a history swap and {@link reset} blanks it.
 *
 * Whole-message averages come from {@link calculateTokensPerSecond} instead.
 */
export class TokenRateMeter implements TokenRateReading {
	readonly #count: (text: string) => number;
	readonly #history = METER_HALF_LIVES_MS.map(ms => new DecayedSums(ms));
	readonly #inflight = METER_HALF_LIVES_MS.map(ms => new DecayedSums(ms));
	/** Scratch per-scale sums {@link rate} reads, reused across calls. */
	readonly #readTokens = METER_HALF_LIVES_MS.map(() => 0);
	readonly #readTime = METER_HALF_LIVES_MS.map(() => 0);
	/** Bumped on every change other than appending to {@link pending}; see {@link revision}. */
	#revision = 0;
	/** Wall time the in-flight message started, or null between messages. */
	#startedAt: number | null = null;
	/** Wall time the sums were last advanced to. */
	#advancedTo = 0;
	/** Local (visible) tokens of the in-flight message. */
	#inflightLocal = 0;
	/** Hidden-token rate (tokens/ms of hidden phase) for the in-flight message; fixed at {@link begin}. */
	#inflightHiddenRate = 0;
	/** Whether the in-flight message is in its hidden phase (lead-in or thinking) and accrues the hidden rate. */
	#hiding = true;
	/** Hidden-phase time of the in-flight message, in ms. */
	#inflightHiddenMs = 0;
	#pendingIndex = -1;
	#pending = "";
	/** Token count of {@link #pending}, or -1 when it changed since last counted. */
	#pendingTokens = -1;
	/** Decayed sums behind the hidden-token rate estimate: unstreamed tokens over hidden-phase time. */
	#hiddenTokens = 0;
	#hiddenSpanMs = 0;

	constructor(count: (text: string) => number) {
		this.#count = count;
	}

	/**
	 * Changes whenever the readout state moves other than by `push` appending to
	 * {@link pending}, so a replica given one {@link snapshot} stays exact by
	 * appending the same text until the revision moves.
	 */
	get revision(): number {
		return this.#revision;
	}

	/** Streamed text of the open bucket, not yet tokenized into the sums. */
	get pending(): string {
		return this.#pending;
	}

	/** The readout state, for a {@link TokenRateMirror} on another thread. */
	snapshot(): TokenRateSnapshot {
		return {
			tokens: this.#history.map((sums, k) => sums.tokens + this.#inflight[k].tokens),
			time: this.#history.map((sums, k) => sums.time + this.#inflight[k].time),
			advancedTo: this.#startedAt === null ? null : this.#advancedTo,
			hiddenRate: this.#hiding ? this.#inflightHiddenRate : 0,
			pending: this.#pending,
		};
	}

	/** Open a message at wall time `nowMs`; a message still open is dropped unbilled. */
	begin(nowMs: number = Date.now()): void {
		this.#clearInflight();
		this.#startedAt = nowMs;
		this.#advancedTo = nowMs;
		this.#inflightHiddenRate = Math.max(0, this.#hiddenTokens / (this.#hiddenSpanMs + METER_HIDDEN_PRIOR_MS));
	}

	/**
	 * Record streamed text of `kind` at wall time `nowMs`; opens the message
	 * if {@link begin} was not called. Thinking enters the hidden phase, text
	 * and tool-call deltas leave it.
	 */
	push(text: string, kind: TokenRateDelta, nowMs: number = Date.now()): void {
		if (text.length === 0) return;
		if (this.#startedAt === null) this.begin(nowMs);
		const hiding = kind === "thinking_delta";
		if (hiding !== this.#hiding) {
			this.#advance(nowMs);
			this.#hiding = hiding;
			this.#revision++;
		}
		const index = Math.floor((nowMs - (this.#startedAt ?? nowMs)) / METER_BUCKET_MS);
		if (index !== this.#pendingIndex) {
			this.#flushPending(true, nowMs);
			this.#pendingIndex = index;
		}
		this.#pending += text;
		this.#pendingTokens = -1;
	}

	/**
	 * Close the in-flight message. `outputTokens` is the provider's billed
	 * output count; when absent or zero (aborted stream) the local estimate
	 * stands and the hidden-token rate is left untouched.
	 */
	end(outputTokens: number | undefined, nowMs: number = Date.now()): void {
		if (this.#startedAt === null) return;
		this.#flushPending(false, nowMs);
		this.#advance(nowMs);
		const spanMs = nowMs - this.#startedAt;
		const billed = outputTokens !== undefined && Number.isFinite(outputTokens) && outputTokens > 0;
		let extra = 0;
		if (billed) {
			const hidden = outputTokens - this.#inflightLocal;
			this.#hiddenTokens = this.#hiddenTokens * METER_HIDDEN_DECAY + hidden;
			this.#hiddenSpanMs = this.#hiddenSpanMs * METER_HIDDEN_DECAY + this.#inflightHiddenMs;
			extra = hidden - this.#inflightHiddenRate * this.#inflightHiddenMs;
		}
		for (let k = 0; k < this.#history.length; k++) {
			const live = this.#inflight[k];
			// `extra` spread uniformly over the span has kernel weight `time / span`.
			const corrected = live.tokens + (spanMs > 0 ? (extra * live.time) / spanMs : 0);
			this.#history[k].tokens += Math.max(0, corrected);
			this.#history[k].time += live.time;
		}
		this.#clearInflight();
	}

	/** Drop the window; the readout goes blank until a new run accumulates enough tokens. */
	reset(): void {
		this.#clearInflight();
		for (const sums of this.#history) sums.reset();
	}
	/**
	 * Seed the window from a completed turn (`outputTokens` over `durationMs`),
	 * scaled past the evidence gate so even short turns read immediately. Like
	 * a just-finished turn, the reading holds until the next message blends
	 * with it or {@link reset} blanks it.
	 */
	seed(outputTokens: number, durationMs: number): void {
		if (!Number.isFinite(outputTokens) || outputTokens <= 0 || !Number.isFinite(durationMs) || durationMs <= 0) {
			this.reset();
			return;
		}
		this.#clearInflight();
		const scale = Math.max(1, METER_MIN_TOKENS / outputTokens, METER_MIN_TIME_MS / durationMs);
		for (const sums of this.#history) {
			sums.tokens = outputTokens * scale;
			sums.time = durationMs * scale;
		}
	}

	/** Tokens per second over the decayed window, or null until enough tokens have accumulated. */
	rate(nowMs: number = Date.now()): number | null {
		const dtMs = this.#startedAt === null ? 0 : nowMs - this.#advancedTo;
		const hiddenRate = this.#hiding ? this.#inflightHiddenRate : 0;
		for (let k = 0; k < this.#history.length; k++) {
			this.#readTokens[k] = this.#history[k].tokens + this.#inflight[k].tokens;
			this.#readTime[k] = this.#history[k].time + this.#inflight[k].time;
		}
		return decayedRate(this.#readTokens, this.#readTime, dtMs, hiddenRate, this.#countPending());
	}

	/** Age every sum to wall time `nowMs` (stream time only advances inside a message). */
	#advance(nowMs: number): void {
		const dtMs = nowMs - this.#advancedTo;
		if (dtMs <= 0) return;
		this.#advancedTo = nowMs;
		this.#revision++;
		const hiddenRate = this.#hiding ? this.#inflightHiddenRate : 0;
		if (this.#hiding) this.#inflightHiddenMs += dtMs;
		for (let k = 0; k < this.#history.length; k++) {
			this.#history[k].advance(dtMs, false, 0);
			this.#inflight[k].advance(dtMs, true, hiddenRate);
		}
	}

	#clearInflight(): void {
		this.#revision++;
		for (const sums of this.#inflight) sums.reset();
		this.#startedAt = null;
		this.#inflightLocal = 0;
		this.#inflightHiddenRate = 0;
		this.#hiding = true;
		this.#inflightHiddenMs = 0;
		this.#pendingIndex = -1;
		this.#pending = "";
		this.#pendingTokens = -1;
	}

	#countPending(): number {
		if (this.#pending.length === 0) return 0;
		if (this.#pendingTokens < 0) this.#pendingTokens = this.#count(this.#pending);
		return this.#pendingTokens;
	}

	/** Tokenize the pending bucket into the in-flight sums, optionally holding back the trailing partial word. */
	#flushPending(carry: boolean, nowMs: number): void {
		if (this.#pendingIndex < 0 || this.#pending.length === 0) return;
		this.#revision++;
		let text = this.#pending;
		let tail = "";
		if (carry) {
			const cut = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n"));
			if (cut > 0 && text.length - cut <= METER_CARRY_MAX_CHARS) {
				tail = text.slice(cut);
				text = text.slice(0, cut);
			}
		}
		this.#pending = tail;
		this.#pendingTokens = -1;
		if (text.length === 0) return;
		this.#advance(nowMs);
		const tokens = this.#count(text);
		for (const sums of this.#inflight) sums.tokens += tokens;
		this.#inflightLocal += tokens;
	}
}

/**
 * Main-thread replica of a worker-homed session's {@link TokenRateMeter}. The
 * worker meter tokenizes the stream; this one adopts its {@link TokenRateSnapshot}s,
 * follows the text appended to the open bucket in between, and tokenizes only
 * that bucket, only when read.
 */
export class TokenRateMirror implements TokenRateReading {
	readonly #count: (text: string) => number;
	#state: TokenRateSnapshot;
	#pending = "";
	/** Token count of {@link #pending}, or -1 when it changed since last counted. */
	#pendingTokens = -1;

	constructor(count: (text: string) => number) {
		this.#count = count;
		this.#state = new TokenRateMeter(count).snapshot();
	}

	/** Adopt the worker meter's readout state. */
	apply(snapshot: TokenRateSnapshot): void {
		this.#state = snapshot;
		this.#pending = snapshot.pending;
		this.#pendingTokens = -1;
	}

	/** Follow text the worker meter appended to its open bucket since the last {@link apply}. */
	append(text: string): void {
		if (text.length === 0) return;
		this.#pending += text;
		this.#pendingTokens = -1;
	}

	/** {@link TokenRateMeter.seed} for a mirror no worker snapshot reached yet. */
	seed(outputTokens: number, durationMs: number): void {
		const meter = new TokenRateMeter(this.#count);
		meter.seed(outputTokens, durationMs);
		this.apply(meter.snapshot());
	}

	/** {@link TokenRateMeter.reset}: blank until a snapshot brings tokens. */
	reset(): void {
		this.apply(new TokenRateMeter(this.#count).snapshot());
	}

	rate(nowMs: number = Date.now()): number | null {
		const state = this.#state;
		if (this.#pendingTokens < 0) this.#pendingTokens = this.#pending.length === 0 ? 0 : this.#count(this.#pending);
		const dtMs = state.advancedTo === null ? 0 : nowMs - state.advancedTo;
		return decayedRate(state.tokens, state.time, dtMs, state.hiddenRate, this.#pendingTokens);
	}
}
