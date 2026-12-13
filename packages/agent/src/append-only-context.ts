/**
 * Append-only context mode — stabilizes the byte prefix sent to the LLM
 * across turns so provider prefix caches (DeepSeek, Anthropic, etc.)
 * hit at the maximum possible rate.
 *
 * Two mechanisms:
 *
 * 1. **StablePrefix** — system prompt + tool specs are computed once
 *    and frozen. Subsequent turns reuse the exact same byte sequence
 *    unless `invalidate()` is called (e.g. after MCP reconnect).
 *
 * 2. **AppendOnlyLog** — messages only grow; prior turns are never
 *    re-serialized. Combined with a stable prefix, only the user's new
 *    message delta is a cache miss each turn.
 */

import type { Context, Message, Tool } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { normalizeTools } from "./agent-loop";
import type { InheritedToolDescriptions } from "./inherited-tool-descriptions";
import type { AgentContext, AgentTool } from "./types";

// ---------------------------------------------------------------------------
// StablePrefix (formerly ImmutablePrefix)
// ---------------------------------------------------------------------------

/**
 * Cheap per-tool wire-identity key: every field normalizeTools and
 * computeFingerprint read. The resolved parameters contribute by object
 * identity — the wire-schema memo is stamp-keyed on the parameters object,
 * so identity equals normalized bytes (modulo intent injection, a pure
 * function of the mode flags compared separately). `customFormat` and
 * `examples` contribute by reference: both are treated as immutable config
 * (a registry swap replaces the object), matching how the snapshot consumes
 * them. `intent` functions are compared by reference — same closure means
 * same mode resolution. `deferLoading` and `native` change the request shape
 * without touching name, description, or schema, so they key the fast path
 * by value.
 */
function toolKeyForPrefix(tool: AgentTool): string {
	const params = toolWireSchema(tool);
	const customFormat = tool.customFormat;
	const examples = (tool as { examples?: unknown }).examples;
	// Identity strings for objects (Map-assigned ids, no string-build cost
	// on the hot path beyond the first sighting per object).
	return [
		tool.name ?? "",
		tool.description ?? "",
		String(tool.strict ?? ""),
		String(tool.deferLoading ?? ""),
		tool.native ? JSON.stringify(tool.native) : "",
		tool.customWireName ?? "",
		typeof tool.intent === "function" ? `fn:${objectId(tool.intent)}` : `mode:${tool.intent ?? "require"}`,
		objectId(params),
		objectId(customFormat),
		objectId(examples),
	].join("\u0000");
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

function objectId(obj: unknown): number {
	if (obj === null || obj === undefined || (typeof obj !== "object" && typeof obj !== "function")) {
		// Primitives contribute by value below via String(); the id path is
		// only for reference-identity comparison of config objects.
		return 0;
	}
	let id = objectIds.get(obj);
	if (id === undefined) {
		id = nextObjectId++;
		objectIds.set(obj, id);
	}
	return id;
}

/** Frozen system prompt + tool spec snapshot. */
export interface StablePrefixSnapshot {
	systemPrompt: string[];
	tools: Tool[];
	fingerprint: string;
}

/** Options threaded through `build()` so the snapshot reflects loop-time settings. */
export interface BuildOptions {
	/** Inject the `i` intent field into tool schemas (must match agent-loop's normalizeTools). */
	intentTracing: boolean;
	/** Schema description of the injected `i` field (must match agent-loop's normalizeTools). */
	intentDescription?: string;
	/** Strip tool descriptions from the provider-bound specs (must match normalizeTools). */
	pruneToolDescriptions?: boolean;
	/** A fork's owner-worded descriptions (must match normalizeTools). */
	inheritedToolDescriptions?: InheritedToolDescriptions;
	/** Keep native `video_read` tools only when the active model supports them (must match normalizeTools). */
	supportsVideoRead?: boolean;
}

/**
 * A frozen prefix (system prompt + tools) that produces stable byte
 * sequences across `build()` calls.
 *
 * The first `build()` snapshots the live state. Subsequent calls reuse
 * the cached copy until `invalidate()` is called or the live state's
 * fingerprint changes.
 */
export class StablePrefix {
	#snapshot: StablePrefixSnapshot | null = null;
	#version = 0;

	get fingerprint(): string {
		return this.#snapshot?.fingerprint ?? "<unbuilt>";
	}
	get version(): number {
		return this.#version;
	}
	get built(): boolean {
		return this.#snapshot !== null;
	}

	/**
	 * Build or rebuild from live context.
	 * Returns `true` if the prefix actually changed (cache miss imminent).
	 *
	 * Steady-state fast path: when the live prompt has the same segments as
	 * last build AND every tool resolves to the same normalized parameters
	 * identity, the fingerprint cannot have changed, so the full snapshot +
	 * stringify is skipped. Comparing resolved parameters (not the tool
	 * container) is load-bearing: tools like ReadTool expose `parameters` as
	 * a getter over live settings (`skillful`, `memory.backend`), so the
	 * schema can swap under stable tool references when a setting toggles.
	 * Any other in-place mutation must go through `invalidate()`.
	 */
	// Segment-level prompt copy: the prompt array is caller-owned and
	// mutable in place (Agent.setSystemPrompt stores the caller's array;
	// anyone holding it can push/splice), so reference equality alone cannot
	// prove the bytes are unchanged. Comparing the recorded segments against
	// the live ones roots out that mutation without concatenating the whole
	// prompt just to compare it — segments are immutable strings, so `!==`
	// on two strings is a byte comparison.
	#lastPromptSegments: readonly string[] | undefined;
	// Per-tool wire-identity snapshot: every field normalizeTools and
	// computeFingerprint read (name, description, resolved parameters,
	// strict, customFormat, customWireName, intent mode, examples
	// reference). A registry swap that keeps name/description/parameters
	// but changes any of these must miss the fast path.
	#lastToolKey: readonly string[] | undefined;
	#lastIntentTracing: boolean | undefined;
	#lastIntentDescription: string | undefined;
	#lastPruneToolDescriptions: boolean | undefined;
	#lastInheritedToolDescriptions: InheritedToolDescriptions | undefined;

	build(context: AgentContext, options: BuildOptions): boolean {
		const prev = this.#snapshot;
		// The per-tool keys are rendered once per build and thread from the
		// fast-path check into the recorded key, so a miss does not re-render
		// every live tool description a second time (`normalizeTools` reads
		// the same getters inside takeSnapshot). `prev === null` skips the
		// check entirely — there is nothing to compare against.
		const toolKeys = (context.tools ?? []).map(tool => toolKeyForPrefix(tool));
		if (prev !== null && this.#fastPathHit(context, options, toolKeys)) {
			return false;
		}
		const snapshot = takeSnapshot(context, options);
		this.#recordFastPathKey(context, options, toolKeys);
		if (prev && prev.fingerprint === snapshot.fingerprint && Bun.deepEquals(prev, snapshot, true)) {
			// Identity changed but bytes did not (e.g. equivalent rebuild):
			// keep serving the cached snapshot so downstream memo identity
			// (stamp-keyed schema caches) stays stable.
			return false;
		}
		this.#snapshot = snapshot;
		this.#version++;
		return true;
	}

	/** True when the cheap key matches: prompt segments + per-tool identity. */
	#fastPathHit(context: AgentContext, options: BuildOptions, toolKeys: readonly string[]): boolean {
		if (
			this.#lastIntentTracing !== options.intentTracing ||
			this.#lastIntentDescription !== options.intentDescription ||
			this.#lastPruneToolDescriptions !== options.pruneToolDescriptions ||
			this.#lastInheritedToolDescriptions !== options.inheritedToolDescriptions
		) {
			return false;
		}
		// Prompt segments: the caller may push/splice the live array in place
		// without any reference change, so compare the recorded segments
		// rather than concatenating the whole prompt just to compare it.
		const liveSegments = context.systemPrompt;
		const cachedSegments = this.#lastPromptSegments;
		if (cachedSegments === undefined || cachedSegments.length !== liveSegments.length) {
			return false;
		}
		for (let i = 0; i < cachedSegments.length; i++) {
			if (cachedSegments[i] !== liveSegments[i]) return false;
		}
		const recorded = this.#lastToolKey;
		if (recorded === undefined || recorded.length !== toolKeys.length) {
			return false;
		}
		for (let i = 0; i < toolKeys.length; i++) {
			if (recorded[i] !== toolKeys[i]) {
				return false;
			}
		}
		return true;
	}

	#recordFastPathKey(context: AgentContext, options: BuildOptions, renderedToolKeys: readonly string[]): void {
		this.#lastPromptSegments = [...context.systemPrompt];
		this.#lastIntentTracing = options.intentTracing;
		this.#lastIntentDescription = options.intentDescription;
		this.#lastPruneToolDescriptions = options.pruneToolDescriptions;
		this.#lastInheritedToolDescriptions = options.inheritedToolDescriptions;
		this.#lastToolKey = renderedToolKeys;
	}

	/** Force rebuild on the next `build()` call. */
	invalidate(): void {
		this.#snapshot = null;
		this.#lastPromptSegments = undefined;
		this.#lastToolKey = undefined;
		this.#lastIntentTracing = undefined;
		this.#lastPruneToolDescriptions = undefined;
		this.#lastInheritedToolDescriptions = undefined;
	}

	/**
	 * Returns the cached prefix.
	 * @throws if `build()` was never called.
	 */
	toContext(): { systemPrompt: string[]; tools: Tool[] } {
		const s = this.#snapshot;
		if (!s) throw new Error("StablePrefix.toContext() called before build()");
		return { systemPrompt: s.systemPrompt, tools: s.tools };
	}
}

// ---------------------------------------------------------------------------
// AppendOnlyLog
// ---------------------------------------------------------------------------

/**
 * Append-only message log at the `Message[]` (provider-level) layer.
 *
 * The only mutation path is `replaceTail()`, reserved for compaction.
 * Every other operation is append-only.
 */
export class AppendOnlyLog {
	#entries: Message[] = [];

	get length(): number {
		return this.#entries.length;
	}

	append(message: any): void {
		this.#entries.push(message);
	}

	extend(messages: any[]): void {
		for (const m of messages) this.#entries.push(m);
	}

	/** Replace the last entry — only legal for compaction. */
	replaceTail(replacement: any): void {
		const idx = this.#entries.length - 1;
		if (idx >= 0) this.#entries[idx] = replacement;
	}

	/** Returns a shallow copy of all entries. */
	toMessages(): Message[] {
		return this.#entries.slice();
	}

	/** Direct readonly access for in-place inspection. */
	entries(): readonly Message[] {
		return this.#entries;
	}

	/** Drop entries past index `count`, keeping the first `count` byte-stable.
	 * Used by {@link AppendOnlyContextManager.syncMessages} to preserve the
	 * already-on-the-wire prefix when a later message diverges. */
	truncate(count: number): void {
		if (count < 0) count = 0;
		if (count >= this.#entries.length) return;
		this.#entries.length = count;
	}

	clear(): void {
		this.#entries = [];
	}
}

// ---------------------------------------------------------------------------
// AppendOnlyContextManager
// ---------------------------------------------------------------------------

/**
 * Manages a stable prefix + append-only log for the agent loop.
 *
 * Call `build(context)` each turn to get a `Context` with stable
 * `systemPrompt` and `tools` and append-only messages. Call
 * `syncMessages(normalizedMessages)` after `convertToLlm` each
 * turn to keep the log in sync.
 *
 * Example:
 * ```
 * const mgr = new AppendOnlyContextManager();
 * const ctx = mgr.build(context);  // first call snapshots prefix
 * mgr.syncMessages(normalized);    // grow the log
 * ctx = mgr.build(context);        // subsequent calls use cache
 * ```
 */
export class AppendOnlyContextManager {
	readonly prefix = new StablePrefix();
	readonly log = new AppendOnlyLog();
	/** How many normalized messages were synced into the log as of the last sync. */
	#lastSyncCount = 0;

	build(context: AgentContext, options: BuildOptions): Context {
		this.prefix.build(context, options);
		const { systemPrompt, tools } = this.prefix.toContext();
		return { systemPrompt, messages: this.log.toMessages(), tools };
	}

	/**
	 * Sync normalized (provider-level) messages into the append-only log.
	 *
	 * Three cases:
	 *
	 * 1. **Append**: same prefix, new tail → push the new entries.
	 * 2. **Compaction**: shorter array → clear the log and replay.
	 * 3. **In-place rewrite** (per-turn pruning, transformContext re-render,
	 *    image strip, etc.): find the longest byte-stable prefix between
	 *    the previously-synced messages and the new ones, drop the log
	 *    down to that prefix, then append the diverged tail. Earlier
	 *    revisions cleared the whole log on any digest change, which on
	 *    llama.cpp / local backends forced a full ~40k-token re-prefill
	 *    every turn that an extension, prune pass, or steering re-wrap
	 *    rewrote a single message (#3406). Preserving the stable prefix
	 *    lets the provider's KV cache stay warm up to the divergence
	 *    point — the model only re-prefills from the changed message on.
	 */
	syncMessages(normalizedMessages: any[]): void {
		// Compaction (array shrunk) — every previously-synced message is gone,
		// so the log can't carry any byte-stable bytes forward.
		if (normalizedMessages.length < this.#lastSyncCount) {
			this.log.clear();
			this.#lastSyncCount = 0;
		}

		// In-place rewrite: trim the log down to the longest byte-stable prefix
		// that both the previous sync and the new messages share. Bound it by
		// the current log length because `log.clear()` is public; direct clears
		// (advisor reset) can leave the sync cursor ahead of the physical log.
		// Anything past that point will be re-appended below with the new bytes.
		if (this.#lastSyncCount > 0) {
			const stableCount = this.#longestStablePrefix(normalizedMessages);
			if (stableCount < this.#lastSyncCount) {
				this.log.truncate(stableCount);
				this.#lastSyncCount = stableCount;
			}
		}

		// Append the diverged tail (or the full delta on a normal turn).
		for (let i = this.#lastSyncCount; i < normalizedMessages.length; i++) {
			this.log.append(normalizedMessages[i]);
		}
		this.#lastSyncCount = normalizedMessages.length;
	}

	/** Reset prefix + log for a model/provider switch while mode stays active. */
	invalidateForModelChange(): void {
		this.prefix.invalidate();
		this.log.clear();
		this.#lastSyncCount = 0;
	}

	/** Reset the sync cursor AND clear the log. */
	resetSyncCursor(): void {
		this.log.clear();
		this.#lastSyncCount = 0;
	}

	appendMessage(message: any): void {
		this.log.append(message);
	}

	replaceTailMessage(message: any): void {
		this.log.replaceTail(message);
	}

	invalidate(): void {
		this.prefix.invalidate();
	}

	reset(context: AgentContext, options: BuildOptions): void {
		this.prefix.invalidate();
		this.log.clear();
		this.#lastSyncCount = 0;
		this.prefix.build(context, options);
	}

	/** Index of the first message that is not deep-equal to its previously-synced
	 * log entry; equals `min(lastSyncCount, normalizedMessages.length, log.length)`
	 * when nothing diverged. */
	#longestStablePrefix(normalizedMessages: readonly unknown[]): number {
		const entries = this.log.entries();
		const bound = Math.min(this.#lastSyncCount, normalizedMessages.length, entries.length);
		for (let i = 0; i < bound; i++) {
			// The log holds the actual message object, so an in-place change is already
			// reflected there. For a replacement, compare content, not a lossy hash.
			if (entries[i] !== normalizedMessages[i] && !Bun.deepEquals(entries[i], normalizedMessages[i], true)) {
				return i;
			}
		}
		return bound;
	}
}

// ---------------------------------------------------------------------------
// Snapshot helpers
// ---------------------------------------------------------------------------

function takeSnapshot(context: AgentContext, options: BuildOptions): StablePrefixSnapshot {
	const systemPrompt = [...context.systemPrompt];
	const tools = normalizeWireTools(context.tools, options);
	return {
		systemPrompt,
		tools,
		fingerprint: computeFingerprint(systemPrompt, tools, options),
	};
}

function normalizeWireTools(tools: AgentContext["tools"], options: BuildOptions): Tool[] {
	return (
		normalizeTools(tools, {
			injectIntent: options.intentTracing,
			intentDescription: options.intentDescription,
			pruneDescriptions: options.pruneToolDescriptions,
			inheritedDescriptions: options.inheritedToolDescriptions,
			supportsVideoRead: options.supportsVideoRead,
		}) ?? []
	);
}

/** The fields of a provider-bound tool spec the wire carries; `normalizeTools` has rendered `examples` into the description. */
function wireToolFields(t: Tool) {
	return {
		n: t.name,
		d: t.description,
		p: t.parameters,
		s: t.strict,
		dl: t.deferLoading,
		nt: t.native,
		cf: t.customFormat,
		cw: t.customWireName,
	};
}

/**
 * Fingerprint of the tool specs a request built with `options` sends: the
 * tools half of the prefix fingerprint, for a caller that compares tool sets
 * across requests. A same-name tool whose description, schema, examples,
 * `strict`, `deferLoading`, `native`, `customFormat` or `customWireName`
 * changed makes another one.
 */
export function wireToolsFingerprint(tools: AgentContext["tools"], options: BuildOptions): string {
	return hashPayload(JSON.stringify(normalizeWireTools(tools, options).map(wireToolFields)));
}

function computeFingerprint(systemPrompt: string[], tools: Tool[], options: BuildOptions): string {
	return hashPayload(
		JSON.stringify({
			s: systemPrompt,
			t: tools.map(wireToolFields),
			i: options.intentTracing,
			pd: options.pruneToolDescriptions,
		}),
	);
}

function hashPayload(payload: string): string {
	let hash = 0;
	for (let i = 0; i < payload.length; i++) {
		hash = ((hash << 5) - hash + payload.charCodeAt(i)) | 0;
	}
	return (hash >>> 0).toString(36);
}
