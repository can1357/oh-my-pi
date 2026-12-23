/**
 * Dependency-free leaf types for the unified compaction subsystem.
 *
 * Kept free of `AgentSession` and `SessionMaintenance` so slash-command
 * registries, interactive controllers, settings schemas, and session storage
 * can all import method metadata, `/compact` modes, and shake summaries
 * without creating circular dependencies.
 */

/** Persisted sparse shake journal discriminator shared by replay and display. */
export const SHAKE_DELTA_TYPE = "shake-delta-v1";

/** Every selectable compaction method across `compaction.methodOrder`, `compaction.idleMethodOrder`, and `/compact <mode>`. */
export type CompactionMethod = "remote" | "snapcompact" | "handoff" | "soft" | "spotlight" | "shake" | "smolscan";

/** Subcommand selecting a one-off compaction mode for manual `/compact`. */
export type CompactMode = CompactionMethod;

/** Reason an automatic compaction pass was triggered. */
export type AutoCompactionReason = "threshold" | "overflow" | "idle" | "incomplete";

/** Action label emitted in `auto_compaction_start` / `auto_compaction_end` events and RPC frames. */
export type AutoCompactionAction =
	| "context-full"
	| "remote"
	| "handoff"
	| "shake"
	| "spotlight"
	| "smolscan"
	| "snapcompact";

/** Per-invocation ordered methods merged over `compaction.methodOrder` for one manual run. */
export interface CompactionOverride {
	methodOrder?: CompactionMethod[];
}

/** Static metadata describing one compaction method in the unified registry. */
export interface CompactionMethodDef {
	readonly value: CompactionMethod;
	readonly label: string;
	readonly description: string;
	/** Short description surfaced in `/compact <mode>` autocomplete and help. */
	readonly modeDescription: string;
	/**
	 * Whether this method reads the active model's cached conversation prefix.
	 *
	 * - `true` (`remote`, `handoff`, `soft`): during idle compaction, MUST run on
	 *   the idle timer before the prompt cache expires so it reads the warm prefix.
	 * - `false` (`spotlight`, `shake`, `smolscan`, `snapcompact`): does not depend
	 *   on a warm main-model prefix; during idle compaction, defers to cold
	 *   resumption (when the user actually returns with a cold cache and a followup
	 *   query) instead of firing speculatively on abandoned sessions.
	 */
	readonly requiresWarmPrefix: boolean;
	/**
	 * Whether the active model itself must serve this method, so it cannot run once that model has failed.
	 * Methods that run locally or pick their own model (`soft` walks a candidate list) declare `false`.
	 */
	readonly runsOnActiveModel: boolean;
	/** Event action name used in `auto_compaction_start` / `auto_compaction_end`. */
	readonly autoAction: AutoCompactionAction;
	/** Engine strategy mapped onto `EngineCompactionSettings.strategy`. */
	readonly engineStrategy: "context-full" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
	/** Prepare the summary without interrupting the live turn. */
	readonly background?: boolean;
	/** True when trailing focus text is meaningless and rejected by `/compact <mode> <text>`. */
	readonly rejectsFocus?: boolean;
	/** Settings override applied for one-off `/compact <mode>`. */
	readonly manualOverrides: CompactionOverride;
	/** Settings-panel condition name (`config/settings-ui.ts`) under which the method-order pickers offer the method. */
	readonly condition?: string;
}

/** Parsed `/compact` arguments: an optional mode plus optional focus/query text. */
export interface ParsedCompactArgs {
	mode?: CompactMode;
	instructions?: string;
}

/** Runtime session facts that determine whether capability-gated methods (such as Spotlight) can run. */
export interface CompactionAvailabilityContext {
	/**
	 * Whether Spotlight may serve the session: its access is not `unavailable`
	 * ({@link spotlightSessionAccess}). Omitted defaults to `true` (pure static checks).
	 */
	spotlightAvailable?: boolean;
}

/** Reason a deferred pre-prompt idle compaction will fire on the next user turn. */
export type PendingIdleCompactionReason = "expired" | "refresh-missed" | "idle-timeout" | "model-switch";

/** Deferred prefix-free compaction queued for the next user turn (cold resume or model switch). */
export interface PendingColdCompaction {
	/** First eligible method that will run (e.g. `"spotlight"` or `"shake"`). */
	readonly method: CompactionMethod;
	/** Ordered fallback methods evaluated by the idle gate. */
	readonly methods: readonly CompactionMethod[];
	/** Why the gate will run on the next user turn. */
	readonly reason: PendingIdleCompactionReason;
	/** Target token budget when the method trims to a target (`spotlight`, `shake`, `smolscan`). */
	readonly targetTokens?: number;
	/** Current context tokens, at or over `thresholdTokens`. */
	readonly contextTokens: number;
	/** Token count this pass runs from: the idle threshold, or after a switch the model's lower compaction trigger. */
	readonly thresholdTokens: number;
}

/** Mode selector for `AgentSession.shake`. */
export type ShakeMode = "elide" | "images" | "thinking";

/** Outcome of an `AgentSession.shake` (or Spotlight/Shake compaction) run. */
export interface ShakeResult {
	mode: ShakeMode;
	/** Whole tool-call results dropped (including collapsed exchanges). */
	toolResultsDropped: number;
	/** Tool-call results structurally compacted (head/tail + anchors kept). */
	toolResultsCompacted?: number;
	/** Large fenced/XML blocks or oversized tool-call arguments dropped. */
	blocksDropped: number;
	/** Large fenced/XML blocks or oversized tool-call arguments structurally compacted. */
	blocksCompacted?: number;
	/** Long non-tail prose blocks dropped during deep trim. */
	proseDropped?: number;
	/** Long non-tail prose blocks structurally compacted during deep trim. */
	proseCompacted?: number;
	/** Image blocks removed (images mode only). */
	imagesDropped?: number;
	/** Thinking blocks dropped. */
	thinkingBlocksDropped?: number;
	/** Separate interrupted-thinking continuity notes cleared (thinking mode only). */
	interruptedThinkingNotesDropped?: number;
	/** Thinking blocks the provider replays from its payload, left in place (thinking mode only). */
	thinkingBlocksKept?: number;
	/** Estimated context tokens reclaimed. */
	tokensFreed: number;
	/** Session artifact holding the dropped/compacted originals, when persisted. */
	artifactId?: string;
	/** Whether Spotlight relevance scores guided this pass. */
	usedSpotlight?: boolean;
	/** Total Spotlight ranking latency in ms, when used. */
	spotlightMs?: number;
	/** Spotlight ranking cost in USD, when used. */
	spotlightCostUsd?: number;
	/** Cause code when Spotlight was requested but could not rank (`no_credential`, `waitlisted`, `forbidden`, `policy`, …). */
	spotlightFallbackCause?: string;
}

/** Total count of elided/compacted/dropped regions reported by a {@link ShakeResult}. */
export function countShakenItems(result: ShakeResult): number {
	return (
		result.toolResultsDropped +
		(result.toolResultsCompacted ?? 0) +
		result.blocksDropped +
		(result.blocksCompacted ?? 0) +
		(result.proseDropped ?? 0) +
		(result.proseCompacted ?? 0) +
		(result.imagesDropped ?? 0) +
		(result.thinkingBlocksDropped ?? 0) +
		(result.interruptedThinkingNotesDropped ?? 0)
	);
}

/** Use a display heading for human output; the unadorned summary is also persisted in session results. */
export function formatShakeSummary(result: ShakeResult, doneLabel?: string): string {
	if (result.mode === "images") {
		const n = result.imagesDropped ?? 0;
		return n === 0
			? "No images in the model context."
			: `${doneLabel ? `${doneLabel}: dropped` : "Dropped"} ${n} image${n === 1 ? "" : "s"} from the model context.`;
	}
	if (result.mode === "thinking") {
		const dropped = result.thinkingBlocksDropped ?? 0;
		const kept = result.thinkingBlocksKept ?? 0;
		const notes = result.interruptedThinkingNotesDropped ?? 0;
		if (dropped === 0 && kept === 0 && notes === 0) return "No thinking blocks in the model context.";
		const keptText = `${kept} thinking block${kept === 1 ? "" : "s"} ${kept === 1 ? "was" : "were"} kept because removing ${
			kept === 1 ? "it" : "them"
		} would not change what the model receives`;
		if (dropped === 0 && notes === 0) return `${keptText}.`;
		const parts = [];
		if (dropped > 0) parts.push(`${dropped} thinking block${dropped === 1 ? "" : "s"}`);
		if (notes > 0) parts.push(`${notes} interrupted-thinking note${notes === 1 ? "" : "s"}`);
		const droppedText = `${doneLabel ? `${doneLabel}: dropped` : "Dropped"} ${parts.join(" and ")} from the model context${result.tokensFreed > 0 ? ` (~${result.tokensFreed} tokens freed)` : ""}`;
		return kept === 0 ? `${droppedText}.` : `${droppedText}; ${keptText}.`;
	}
	const parts: string[] = [];
	const toolResults = result.toolResultsDropped + (result.toolResultsCompacted ?? 0);
	const blocks = result.blocksDropped + (result.blocksCompacted ?? 0);
	const prose = (result.proseDropped ?? 0) + (result.proseCompacted ?? 0);
	if (toolResults > 0) {
		parts.push(`${toolResults} tool result${toolResults === 1 ? "" : "s"}`);
	}
	if (blocks > 0) {
		parts.push(`${blocks} block${blocks === 1 ? "" : "s"}`);
	}
	if (prose > 0) {
		parts.push(`${prose} prose block${prose === 1 ? "" : "s"}`);
	}
	const thinking = result.thinkingBlocksDropped ?? 0;
	if (thinking > 0) {
		parts.push(`${thinking} thinking block${thinking === 1 ? "" : "s"}`);
	}
	if (parts.length === 0) return "Nothing to shake.";
	const compacted = (result.toolResultsCompacted ?? 0) + (result.blocksCompacted ?? 0) + (result.proseCompacted ?? 0);
	const detail = compacted > 0 ? ` (${compacted} compacted)` : "";
	const prefix = doneLabel ? `${doneLabel}:` : result.usedSpotlight ? "Spotlight-compacted" : "Shook";
	return `${prefix} ${parts.join(" + ")}${detail} (~${result.tokensFreed} tokens freed).`;
}
