/**
 * Dependency-free leaf types for the unified compaction subsystem.
 *
 * Kept free of `AgentSession` and `SessionMaintenance` so slash-command
 * registries, interactive controllers, settings schemas, and session storage
 * can all import method metadata, `/compact` modes, and shake summaries
 * without creating circular dependencies.
 */

import type { CompactionResult, SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import type { CompactionSettings } from "../context-settings";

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
}

/** Parsed `/compact` arguments: an optional mode plus optional focus/query text. */
export interface ParsedCompactArgs {
	mode?: CompactMode;
	instructions?: string;
}

/** Runtime session facts that determine whether capability-gated methods (such as Spotlight) can run. */
export interface CompactionAvailabilityContext {
	/**
	 * Whether Spotlight is allowed by policy, has a Stencil credential, and is
	 * not currently under a 403 `waitlisted`/`forbidden` denial.
	 * Omitted defaults to `true` (pure static checks).
	 */
	spotlightAvailable?: boolean;
}

/** Availability check inputs for a compaction driver. */
export interface CompactionDriverAvailabilityInput extends CompactionAvailabilityContext {
	reason: AutoCompactionReason | "manual";
	model: Model | undefined;
	settings: CompactionSettings;
	excludeMedia?: boolean;
}

/**
 * Unified contract implemented by every compaction method driver under
 * `session/compaction/`.
 *
 * Each driver declares its method identity, prefix requirement, and
 * availability predicate alongside its method-specific execution helpers.
 */
export interface CompactionDriver {
	readonly method: CompactionMethod;
	/** Mirrors {@link CompactionMethodDef.requiresWarmPrefix}. */
	readonly requiresWarmPrefix: boolean;
	/** Whether this driver can run for `input` (model capabilities, reason, media exclusions). */
	canRun(input: CompactionDriverAvailabilityInput): boolean;
}

/** Outcome of an in-place rewrite compaction (`shake`, `spotlight`) vs summary-entry compaction (`remote`, `soft`, `handoff`, `snapcompact`, `smolscan`). */
export type CompactionDriverOutcome =
	| { kind: "summary"; result: CompactionResult }
	| { kind: "in-place"; shake: ShakeResult; tokensBefore: number; firstKeptEntryId: string }
	| { kind: "noop"; reason: string };

/** Inputs shared by query-aware non-prefix compaction drivers (`spotlight`, `smolscan`). */
export interface QueryCompactionInputs {
	entries: SessionEntry[];
	query?: string;
	targetTokens?: number;
	signal?: AbortSignal;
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

/** One-line operator summary of a {@link ShakeResult} (shared by TUI + ACP). */
export function formatShakeSummary(result: ShakeResult): string {
	if (result.mode === "images") {
		const n = result.imagesDropped ?? 0;
		return n === 0
			? "No images found in this session."
			: `Dropped ${n} image${n === 1 ? "" : "s"} from this session.`;
	}
	if (result.mode === "thinking") {
		const dropped = result.thinkingBlocksDropped ?? 0;
		const kept = result.thinkingBlocksKept ?? 0;
		const notes = result.interruptedThinkingNotesDropped ?? 0;
		if (dropped === 0 && kept === 0 && notes === 0) return "No thinking blocks found in this session.";
		const keptText = `${kept} thinking block${kept === 1 ? "" : "s"} ${kept === 1 ? "was" : "were"} kept because removing ${
			kept === 1 ? "it" : "them"
		} would not change what the model receives`;
		if (dropped === 0 && notes === 0) return `${keptText}.`;
		const parts = [];
		if (dropped > 0) parts.push(`${dropped} thinking block${dropped === 1 ? "" : "s"}`);
		if (notes > 0) parts.push(`${notes} interrupted-thinking note${notes === 1 ? "" : "s"}`);
		const droppedText = `Dropped ${parts.join(" and ")} from this session${result.tokensFreed > 0 ? ` (~${result.tokensFreed} tokens freed)` : ""}`;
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
	const prefix = result.usedSpotlight ? "Spotlight-compacted" : "Shook";
	return `${prefix} ${parts.join(" + ")}${detail} (~${result.tokensFreed} tokens freed).`;
}
