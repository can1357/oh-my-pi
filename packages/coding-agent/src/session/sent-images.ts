import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { SessionEntry } from "./session-entries";

/** Session custom entry naming the images a request left out, written just before the reply it got. */
export const IMAGE_EVICTIONS_CUSTOM_TYPE = "image-evictions";

/** The tool-result forms one model was sent, valid for one sent-form epoch. */
export interface SentToolResultForms {
	epoch: number;
	/** toolCallId → sent as frames (true) or text (false). */
	forms: Map<string, boolean>;
	/** toolCallId → `prunedAt` stamped when the cap backstop retracted it to text. */
	stamps: Map<string, number>;
}

/** The reference an image was sent with in `epoch`; neither field for one sent inline. */
export interface SentImageReference extends Pick<ImageContent, "url" | "providerFile"> {
	epoch: number;
}

export interface SentImagesOptions {
	/** The session's sent-form epoch for a model (`AgentSession.sentFormEpochFor`): what was sent holds until it moves. */
	epoch(model: Model): number;
	/** Told when a request of this conversation rewrote the model's prefix itself. */
	onPrefixRewrite?(model: Model): void;
	/** The session branch that keeps the evictions; without one they live as long as the {@link SentImages}. */
	branch?: {
		getBranchView(): readonly SessionEntry[];
		appendCustomEntry(customType: string, data?: unknown): string;
	};
}

/**
 * What one conversation's requests did with its images, so the next request repeats it and extends the cached prompt.
 * Every conversation (the main loop, each advisor) owns one. A request that replays a conversation from outside its
 * loop (`/btw`, the auto-learn capture) works on a {@link fork}, so nothing it sends changes what the owner sends next.
 */
export class SentImages {
	/** Tool-result forms per model (`provider/id`). */
	readonly toolResults = new Map<string, SentToolResultForms>();
	readonly references = new LRUCache<string, SentImageReference>({ max: 2048 });
	/** Without a branch: evicted image keys per model (`provider/id`), until the epoch moves. */
	#evicted = new Map<string, { epoch: number; keys: Set<string> }>();
	/** What the conversation this one was forked from had evicted. */
	#inherited: ReadonlyMap<string, ReadonlySet<string>> | undefined;
	/** What the newest request left out, until its reply is saved. */
	#pending: { model: string; evicted: ReadonlySet<string> } | undefined;
	/** Archive frames the newest request carried; see `ContextSnapshot.archiveFrames`. */
	archiveFrames: number | undefined;
	/** Prefix rewrites of this conversation's own, across models: a spare move only re-reads forms. */
	#rewrites = 0;

	constructor(private readonly options: SentImagesOptions) {}

	epoch(model: Model): number {
		return this.options.epoch(model) + this.#rewrites;
	}

	/** Notes that this request sends `model` other forms than before: what it sends now is recorded in a new epoch. */
	rewritePrefix(model: Model): void {
		this.#rewrites++;
		this.options.onPrefixRewrite?.(model);
	}

	/** A copy for a request outside the conversation's own loop: it starts from what was sent and keeps its changes. */
	fork(): SentImages {
		const fork = new SentImages({ epoch: this.options.epoch });
		fork.#rewrites = this.#rewrites;
		for (const [key, { epoch, forms, stamps }] of this.toolResults) {
			fork.toolResults.set(key, { epoch, forms: new Map(forms), stamps: new Map(stamps) });
		}
		for (const [key, reference] of this.references.entries()) fork.references.set(key, reference);
		fork.#inherited = this.#recorded();
		return fork;
	}

	/** The tool-result forms `model` was sent in the current epoch. */
	toolResultsFor(model: Model): SentToolResultForms {
		const id = `${model.provider}/${model.id}`;
		const epoch = this.epoch(model);
		let sent = this.toolResults.get(id);
		if (sent?.epoch !== epoch) this.toolResults.set(id, (sent = { epoch, forms: new Map(), stamps: new Map() }));
		return sent;
	}

	/** The evicted image keys of `model`, for the clamps of one request to read and add to. */
	evictedFor(model: Model): Set<string> {
		const id = `${model.provider}/${model.id}`;
		if (this.options.branch) {
			const evicted = this.#recorded().get(id) ?? new Set<string>();
			this.#pending = { model: id, evicted };
			return evicted;
		}
		const epoch = this.options.epoch(model);
		let scope = this.#evicted.get(id);
		if (scope?.epoch !== epoch) this.#evicted.set(id, (scope = { epoch, keys: new Set(this.#inherited?.get(id)) }));
		return scope.keys;
	}

	/**
	 * Takes what the newest request left out; the returned function writes it to the branch. A request without a reply
	 * writes nothing: whether it went out or not, the next one starts from the same record and evicts the same images.
	 */
	takePending(): (() => void) | undefined {
		const pending = this.#pending;
		this.#pending = undefined;
		if (!pending || pending.evicted.size === 0) return undefined;
		return () => this.#record(pending.model, pending.evicted);
	}

	/**
	 * For a branch cut the conversation goes on from (a checkpoint rewind): call before it, and the returned function
	 * after it to write the evictions it cut off again.
	 */
	holdEvictions(): () => void {
		const held = this.#recorded();
		return () => {
			for (const [model, evicted] of held) this.#record(model, evicted);
		};
	}

	#record(model: string, evicted: ReadonlySet<string>): void {
		const recorded = this.#recorded().get(model);
		const added = [...evicted].filter(key => !recorded?.has(key));
		if (added.length > 0) {
			this.options.branch?.appendCustomEntry(IMAGE_EVICTIONS_CUSTOM_TYPE, { model, evicted: added });
		}
	}

	/** The evictions on the current branch since the prompt last started over, per model. */
	#recorded(): Map<string, Set<string>> {
		const evictions = new Map<string, Set<string>>();
		for (const entry of this.options.branch?.getBranchView() ?? []) {
			if (entry.type === "compaction" || entry.type === "reset_boundary") evictions.clear();
			if (entry.type !== "custom" || entry.customType !== IMAGE_EVICTIONS_CUSTOM_TYPE) continue;
			if (!isRecord(entry.data) || typeof entry.data.model !== "string" || !Array.isArray(entry.data.evicted))
				continue;
			let keys = evictions.get(entry.data.model);
			if (!keys) evictions.set(entry.data.model, (keys = new Set()));
			for (const key of entry.data.evicted) if (typeof key === "string") keys.add(key);
		}
		return evictions;
	}
}
