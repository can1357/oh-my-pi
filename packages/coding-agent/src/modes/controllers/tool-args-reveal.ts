import { parseStreamingJson, parseStreamingJsonThrottled, STREAMING_JSON_PARSE_MIN_GROWTH } from "@oh-my-pi/pi-utils";
import { nextStep, STREAMING_REVEAL_FRAME_MS } from "./streaming-reveal";

/** What the reveal pushes frames into (a pending tool's handle). */
type ToolArgsRevealComponent = {
	updateArgs(args: unknown, toolCallId: string): void;
};

// Top-level string args a renderer reads mid-stream. The streamed-args decode
// reads these fields incrementally between throttled full-JSON parses so a
// long payload updates preview args at reveal cadence instead of stalling for
// STREAMING_JSON_PARSE_MIN_GROWTH bytes at a time. Nested-array modes (edit
// patch/replace `edits[].diff`) still fall through to the throttled parse.
const STREAMING_STRING_KEYS_BY_TOOL: Record<string, readonly string[]> = {
	write: ["content"],
	edit: ["input", "_input"],
	eval: ["code"],
	ask: ["html"],
};

/** String fields the streamed-args decode reads incrementally for `toolName`. */
export function streamingStringKeysForTool(toolName: string, rawInput: boolean): readonly string[] | undefined {
	return !rawInput && Object.hasOwn(STREAMING_STRING_KEYS_BY_TOOL, toolName)
		? STREAMING_STRING_KEYS_BY_TOOL[toolName]
		: undefined;
}

/** Single-character JSON escapes that decode to something other than the character itself. */
const JSON_ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

function isHexDigit(ch: string): boolean {
	return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

function isStreamedTextChar(ch: string): boolean {
	return ch !== "\\" && ch !== '"' && ch >= " ";
}

/** Incrementally decodes the top-level string fields `keys` out of a growing JSON prefix. */
class StreamingJsonStringExtractor {
	readonly #keys: Set<string>;
	#source = "";
	#offset = 0;
	/** `{`/`[` nesting outside strings. Candidate keys match only at depth 1 —
	 *  the top level of the args object — so a nested object's key (e.g.
	 *  `{"meta":{"content":…}}`) is never captured as a streamed top-level arg. */
	#depth = 0;
	/** `candidate`: inside a string that may be a key; `target`: inside a matched key's string value. */
	#state: "scan" | "candidate" | "afterCandidate" | "beforeValue" | "target" = "scan";
	#candidate = "";
	/** Escape state of the string being read (candidate or target; never both at once). */
	#escaped = false;
	#unicode = "";
	#matchedKey: string | undefined;
	#targetKey: string | undefined;
	#values: Record<string, string> = {};
	// Chunked accumulation: text runs append into per-key chunk lists joined
	// once per update() instead of one concat + record store per character
	// (~1M ops per 1MB payload). Escapes/\uXXXX still go char-by-char.
	#chunks: Record<string, string[]> = {};
	#changed = false;

	constructor(keys: readonly string[]) {
		this.#keys = new Set(keys);
	}

	reset(): void {
		this.#source = "";
		this.#offset = 0;
		this.#depth = 0;
		this.#state = "scan";
		this.#candidate = "";
		this.#escaped = false;
		this.#unicode = "";
		this.#matchedKey = undefined;
		this.#targetKey = undefined;
		this.#values = {};
		this.#chunks = {};
		this.#changed = false;
	}

	/**
	 * Advance the decode to `prefix`. A `prefix` that does not extend the
	 * previous one restarts from scratch; `knownAppend` lets a caller that
	 * already guarantees the extension skip the O(prefix) re-verification
	 * (only the length is checked).
	 */
	update(prefix: string, knownAppend = false): { values: Record<string, string>; changed: boolean } {
		if (knownAppend ? prefix.length < this.#source.length : !prefix.startsWith(this.#source)) {
			this.reset();
		}
		this.#source = prefix;
		this.#changed = false;
		while (this.#offset < prefix.length) {
			const ch = prefix[this.#offset]!;
			if (this.#state === "target" && !this.#escaped && !this.#unicode && isStreamedTextChar(ch)) {
				// Fast run: copy straight text until the next JSON escape,
				// closing quote, or control byte in one slice instead of one
				// state-machine step + concat per character.
				let end = this.#offset + 1;
				while (end < prefix.length && isStreamedTextChar(prefix[end]!)) end++;
				this.#appendTarget(prefix.slice(this.#offset, end));
				this.#offset = end;
				continue;
			}
			switch (this.#state) {
				case "scan":
					this.#scan(ch);
					break;
				case "candidate":
				case "target":
					this.#readString(ch);
					break;
				case "afterCandidate":
				case "beforeValue":
					this.#afterKeyToken(ch);
					break;
			}
		}
		this.#flushChunks();
		return { values: { ...this.#values }, changed: this.#changed };
	}

	#scan(ch: string): void {
		if (ch === '"') this.#openString("candidate");
		else if (ch === "{" || ch === "[") this.#depth++;
		else if (ch === "}" || ch === "]") this.#depth--;
		this.#offset++;
	}

	#openString(state: "candidate" | "target"): void {
		if (state === "candidate") this.#candidate = "";
		this.#escaped = false;
		this.#unicode = "";
		this.#state = state;
	}

	/** One character of the candidate key or target value string. */
	#readString(ch: string): void {
		this.#offset++;
		if (this.#unicode) {
			if (isHexDigit(ch)) {
				this.#unicode += ch;
				if (this.#unicode.length < 5) return;
				this.#emit(String.fromCharCode(Number.parseInt(this.#unicode.slice(1), 16)));
			} else {
				this.#emit(this.#unicode + ch);
			}
			this.#unicode = "";
			this.#escaped = false;
		} else if (this.#escaped) {
			if (ch === "u") {
				this.#unicode = "u";
			} else {
				this.#emit(JSON_ESCAPES[ch] ?? ch);
				this.#escaped = false;
			}
		} else if (ch === "\\") {
			this.#escaped = true;
		} else if (ch !== '"') {
			this.#emit(ch);
		} else if (this.#state === "candidate") {
			this.#matchedKey = this.#depth === 1 && this.#keys.has(this.#candidate) ? this.#candidate : undefined;
			this.#state = "afterCandidate";
		} else {
			this.#targetKey = undefined;
			this.#state = "scan";
		}
	}

	#emit(text: string): void {
		if (this.#state === "candidate") this.#candidate += text;
		else this.#appendTarget(text);
	}

	/** After a candidate key expect `:` (only for a matched key); after that `:` expect the value's opening quote. */
	#afterKeyToken(ch: string): void {
		if (/\s/.test(ch)) {
			this.#offset++;
			return;
		}
		if (this.#state === "afterCandidate") {
			const matchedKey = this.#matchedKey;
			this.#matchedKey = undefined;
			if (ch === ":" && matchedKey) {
				this.#targetKey = matchedKey;
				this.#state = "beforeValue";
				this.#offset++;
				return;
			}
		} else if (ch === '"' && this.#targetKey) {
			if (this.#values[this.#targetKey]) {
				this.#values[this.#targetKey] = "";
				this.#changed = true;
			}
			this.#openString("target");
			this.#offset++;
			return;
		} else {
			this.#targetKey = undefined;
		}
		this.#state = "scan";
	}

	#appendTarget(text: string): void {
		const key = this.#targetKey;
		if (!key || text.length === 0) return;
		(this.#chunks[key] ??= []).push(text);
		this.#changed = true;
	}

	/** Join pending chunks into `#values` once per update, not per character. */
	#flushChunks(): void {
		for (const key in this.#chunks) {
			const list = this.#chunks[key]!;
			if (list.length === 0) continue;
			this.#values[key] = `${this.#values[key] ?? ""}${list.join("")}`;
			list.length = 0;
		}
	}
}

function createStringExtractor(keys: readonly string[] | undefined): StreamingJsonStringExtractor | undefined {
	return keys && keys.length > 0 ? new StreamingJsonStringExtractor(keys) : undefined;
}

type DisplayState = {
	/** Last parsed JSON args from the revealed prefix. */
	parsedArgs: Record<string, unknown>;
	/** Prefix length covered by `parsedArgs`. */
	parsedLen: number;
	/** Last object handed to a component; reused when visible args have not changed. */
	displayArgs: Record<string, unknown>;
	/** Raw prefix carried by `displayArgs.__partialJson`. */
	displayPrefix: string;
};

type RevealEntry = DisplayState & {
	component: ToolArgsRevealComponent | undefined;
	/** Latest raw streamed argument text (JSON for function tools, raw text for custom tools). */
	target: string;
	/** Revealed UTF-16 code units of `target`. */
	revealed: number;
	/** Custom-tool raw input: display args are `{ input: prefix }`, never parsed as JSON. */
	rawInput: boolean;
	/** Whether the renderer observes fresh raw JSON prefixes directly. */
	exposeRawPartialJson: boolean;
	/** JSON string fields decoded incrementally between full JSON parses. */
	streamingStringKeys: readonly string[];
	stringExtractor: StreamingJsonStringExtractor | undefined;
};

function freshDisplayState(): DisplayState {
	return { parsedArgs: {}, parsedLen: 0, displayArgs: { __partialJson: "" }, displayPrefix: "" };
}

/** Clamp a slice end into `text`, never splitting a surrogate pair: a prefix
 *  ending on a high surrogate would feed a lone surrogate into the parsed
 *  preview args (providers decode UTF-8 incrementally, so the raw stream
 *  itself never contains one). */
function clampSliceEnd(text: string, end: number): number {
	if (end <= 0) return 0;
	if (end >= text.length) return text.length;
	const code = text.charCodeAt(end - 1);
	return code >= 0xd800 && code <= 0xdbff ? end + 1 : end;
}

type ToolArgsRevealTarget = {
	rawInput: boolean;
	exposeRawPartialJson: boolean;
	streamingStringKeys?: readonly string[];
};

/** Display args for a revealed prefix. Function-tool JSON is parsed at the same
 * growth-throttled cadence providers use, so a long `write` payload cannot make
 * the reveal loop re-parse the whole growing buffer every frame. Renderers that
 * read raw JSON directly still receive fresh `__partialJson` prefixes; other
 * renderers get a stable object reference while parsed fields are unchanged. */
function displayArgsForPrefix(
	entry: RevealEntry,
	prefix: string,
	forceParse = false,
): { args: Record<string, unknown>; changed: boolean } {
	if (entry.rawInput) {
		if (prefix === entry.displayPrefix) return { args: entry.displayArgs, changed: false };
		entry.displayArgs = { input: prefix, __partialJson: prefix };
		entry.displayPrefix = prefix;
		return { args: entry.displayArgs, changed: true };
	}

	let parsedChanged = false;
	if (forceParse || (prefix.length > 0 && prefix.length < STREAMING_JSON_PARSE_MIN_GROWTH)) {
		entry.parsedArgs = parseStreamingJson<Record<string, unknown>>(prefix);
		entry.parsedLen = prefix.length;
		parsedChanged = true;
	} else {
		const throttled = parseStreamingJsonThrottled<Record<string, unknown>>(prefix, entry.parsedLen);
		if (throttled) {
			entry.parsedArgs = throttled.value;
			entry.parsedLen = throttled.parsedLen;
			parsedChanged = true;
		}
	}
	// Every prefix handed here extends the extractor's previous one: the entry
	// only ever reveals forward within `target`, and setTarget resets the
	// display state (extractor included) whenever a new target is not an
	// append of the old one.
	const extracted = entry.stringExtractor?.update(prefix, true);
	if (extracted?.changed) {
		entry.parsedArgs = { ...entry.parsedArgs, ...extracted.values };
		parsedChanged = true;
	}

	const rawPrefixChanged = entry.exposeRawPartialJson && prefix !== entry.displayPrefix;
	if (!parsedChanged && !rawPrefixChanged) return { args: entry.displayArgs, changed: false };

	if (entry.exposeRawPartialJson || parsedChanged) entry.displayPrefix = prefix;
	entry.displayArgs = { ...entry.parsedArgs, __partialJson: entry.displayPrefix };
	return { args: entry.displayArgs, changed: true };
}

type StreamedToolArgsSource = {
	/** Custom-tool raw text stream (`customWireName` tools): never JSON-parsed. */
	rawInput: boolean;
	/** Provider-parsed arguments, spread UNDER the fresh decode: a dialect
	 *  projector may carry keys a raw re-parse cannot recover, but any key the
	 *  fresh parse does recover wins — provider parses lag the stream by up to
	 *  STREAMING_JSON_PARSE_MIN_GROWTH bytes mid-stream. */
	fullArgs?: Record<string, unknown>;
	/** See {@link streamingStringKeysForTool}. */
	streamingStringKeys?: readonly string[];
};

/**
 * One-shot decode of a streamed tool-call argument buffer into display args, for paths that
 * see the buffer once (transcript rebuilds). Matches the live reveal's decode so a rebuilt
 * preview equals the live one, never the provider's throttled `arguments`.
 */
export function decodeStreamedToolArgs(partialJson: string, source: StreamedToolArgsSource): Record<string, unknown> {
	if (source.rawInput) return { input: partialJson, __partialJson: partialJson };
	const args: Record<string, unknown> = {
		...source.fullArgs,
		...parseStreamingJson<Record<string, unknown>>(partialJson),
	};
	const extracted = createStringExtractor(source.streamingStringKeys)?.update(partialJson);
	if (extracted) Object.assign(args, extracted.values);
	args.__partialJson = partialJson;
	return args;
}

/**
 * Paces streamed tool-call arguments like StreamingRevealController paces assistant text, so
 * providers that batch `partialJson` don't make previews jump in chunks: each pending call
 * reveals its raw stream at the shared cadence and catch-up step. Reveal units are UTF-16 code
 * units (the prefix feeds a JSON parser, so only surrogate pairs matter; see {@link clampSliceEnd}).
 */
export class ToolArgsRevealController {
	readonly #getSmoothStreaming: () => boolean;
	readonly #entries = new Map<string, RevealEntry>();
	#timer: NodeJS.Timeout | undefined;

	constructor(options: { getSmoothStreaming(): boolean }) {
		this.#getSmoothStreaming = options.getSmoothStreaming;
	}

	/**
	 * Record the latest streamed argument text for a tool call and return the args to render
	 * now. Without smoothing the whole buffer decodes at once, still through the incremental
	 * string decoder so streamed text fields stay fresh between throttled full-JSON parses.
	 */
	setTarget(id: string, partialJson: string, target: ToolArgsRevealTarget): Record<string, unknown> {
		const { rawInput, exposeRawPartialJson, streamingStringKeys = [] } = target;
		let entry = this.#entries.get(id);
		if (
			!entry ||
			entry.rawInput !== rawInput ||
			entry.exposeRawPartialJson !== exposeRawPartialJson ||
			entry.streamingStringKeys.length !== streamingStringKeys.length ||
			entry.streamingStringKeys.some((key, i) => key !== streamingStringKeys[i])
		) {
			// New call, or the decode mode changed: keep the reveal position, restart the decode.
			entry = {
				component: entry?.component,
				target: entry?.target ?? partialJson,
				revealed: entry?.revealed ?? partialJson.length,
				rawInput,
				exposeRawPartialJson,
				streamingStringKeys,
				stringExtractor: createStringExtractor(streamingStringKeys),
				...freshDisplayState(),
			};
			this.#entries.set(id, entry);
		}
		// Streams only append; a non-prefix target means a rewind — snap into range.
		if (!partialJson.startsWith(entry.target)) {
			entry.revealed = Math.min(entry.revealed, partialJson.length);
			Object.assign(entry, freshDisplayState());
			entry.stringExtractor?.reset();
		}
		entry.target = partialJson;
		// Toggle may flip mid-call: snap the reveal to everything received so
		// pacing stops (and never restarts while the toggle stays off).
		if (!this.#getSmoothStreaming()) entry.revealed = entry.target.length;
		entry.revealed = clampSliceEnd(entry.target, entry.revealed);
		this.#syncTimer();
		return displayArgsForPrefix(entry, entry.target.slice(0, entry.revealed)).args;
	}

	/** Attach the component future ticks push frames into. */
	bind(id: string, component: ToolArgsRevealComponent): void {
		const entry = this.#entries.get(id);
		if (entry) entry.component = component;
	}

	/** Final arguments arrived (the JSON closed): drop the reveal so the
	 *  caller's final-args render wins immediately, mirroring how assistant
	 *  text snaps to the full message at message_end. */
	finish(id: string): void {
		this.#entries.delete(id);
		if (this.#entries.size === 0) this.#stopTimer();
	}

	/** Snap every live entry to its full received stream and clear. Used at
	 *  message_end (abort/error mid-stream) so sealed components freeze showing
	 *  everything that arrived rather than a mid-reveal prefix. */
	flushAll(): void {
		for (const [id, entry] of this.#entries) {
			if (entry.component && entry.revealed < entry.target.length) {
				entry.component.updateArgs(displayArgsForPrefix(entry, entry.target, true).args, id);
			}
		}
		this.stop();
	}

	/** Clear without pushing (teardown). */
	stop(): void {
		this.#entries.clear();
		this.#stopTimer();
	}

	#syncTimer(): void {
		for (const entry of this.#entries.values()) {
			if (entry.revealed < entry.target.length) {
				this.#timer ??= setInterval(() => this.#tick(), STREAMING_REVEAL_FRAME_MS);
				this.#timer.unref?.();
				return;
			}
		}
		this.#stopTimer();
	}

	#stopTimer(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	#tick(): void {
		let advanced = false;
		for (const [id, entry] of this.#entries) {
			const backlog = entry.target.length - entry.revealed;
			if (backlog <= 0 || !entry.component) continue;
			entry.revealed = clampSliceEnd(entry.target, entry.revealed + nextStep(backlog));
			const display = displayArgsForPrefix(entry, entry.target.slice(0, entry.revealed));
			if (display.changed) entry.component.updateArgs(display.args, id);
			advanced = true;
		}
		// Every entry caught up (or unbound); setTarget restarts on growth.
		if (!advanced) this.#stopTimer();
	}
}
