import type { ThinkingContent } from "../types";
import { isReasoningPlaceholder, type MISTRAL_CONTENT_PARTS_SIGNATURE, type ReasoningField } from "./reasoning-source";

type Channel = ReasoningField | typeof MISTRAL_CONTENT_PARTS_SIGNATURE | "details" | "inline";
type Emit = (text: string, previous: ThinkingContent | undefined, source: Channel) => ThinkingContent;
interface StreamingReasoningOptions {
	/** Exact-replay hosts validate the native field as sent, so its filler must survive capture. */
	readonly keepNativePlaceholders?: boolean;
}

/**
 * Merge native reasoning and inline markup in arrival order. The first channel
 * streams immediately. A mirror catches up against the emitted block, even if
 * chunked differently; a distinct channel starts its own block so it can never
 * change text covered by another channel's signature.
 */
export class StreamingReasoning {
	#block?: ThinkingContent;
	// A channel's own later text extends its trace; only another channel can mirror it.
	#owner?: Channel;
	#source?: Channel;
	#matched?: Partial<Record<Channel, number>>;
	#pending = "";
	#pendingSource?: Channel;

	constructor(
		private readonly emit: Emit,
		private readonly options: StreamingReasoningOptions = {},
	) {}

	/** The channel to prefer when a single frame contains two identical representations. */
	get source(): Channel | undefined {
		return this.#source;
	}

	/** Finish a tagged span without interrupting an ongoing native stream. */
	endInline(): void {
		if (this.#pendingSource === "inline") this.#pending = "";
		if (this.#matched) this.#matched.inline = 0;
		if (this.#source === "inline") this.#source = undefined;
	}

	/** Keep a provider-owned signed block intact while still recognizing a plaintext mirror. */
	observeSigned(block: ThinkingContent): void {
		if (block === this.#block) return;
		this.boundary();
		this.#block = block;
	}

	/** A visible answer or tool call ends the run. Whitespace can precede a mirrored tag. */
	boundary(text?: string): void {
		if (this.#block && (!text || text.trim())) {
			this.#block = undefined;
			this.#owner = undefined;
		}
		this.#source = undefined;
		this.#matched = undefined;
		this.#pending = "";
	}

	/** A channel's own repeated tokens are real deltas, not cross-channel mirrors. */
	push(source: Channel, text: string): void {
		if (!text) return;
		if (this.#source === source) {
			this.#block = this.emit(text, this.#block, source);
			return;
		}

		const offset = this.#matched?.[source] ?? 0;
		// Delay punctuation only at a channel's start: a dot may introduce `.env`,
		// and whitespace or punctuation in an established trace is significant.
		const native = source !== "inline" && source !== "details";
		if (!offset && isReasoningPlaceholder(text) && !(native && this.options.keepNativePlaceholders)) {
			this.#pending = this.#pendingSource === source ? this.#pending + text : text;
			this.#pendingSource = source;
			return;
		}
		if (this.#pending && this.#pendingSource === source) text = this.#pending + text;
		this.#pending = "";

		const prior = this.#block?.thinking;
		if (prior && this.#owner !== source) {
			// A tag or fence may supply indentation that the native field lacks.
			const start = offset || prior.length - prior.trimStart().length;
			const fragment = offset ? text : text.trimStart();
			if (prior.startsWith(fragment, start)) {
				(this.#matched ??= {})[source] = start + fragment.length;
				return;
			}
			// A shared opening is not proof of duplication. Restore it on
			// divergence, but emit only the extension of a fully mirrored block.
			const remaining = prior.slice(start);
			if (fragment.startsWith(remaining)) text = fragment.slice(remaining.length);
			else if (offset) text = prior.slice(0, offset) + text;
			if (isReasoningPlaceholder(text)) return;
		}
		// A new inline section is its own block; a native channel resumes its trace.
		const previous = this.#owner === source && native ? this.#block : undefined;
		this.#matched = undefined;
		this.#source = source;
		this.#owner = source;
		this.#block = this.emit(text, previous, source);
	}
}
