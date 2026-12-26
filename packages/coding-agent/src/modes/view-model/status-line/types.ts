import type { Model } from "@oh-my-pi/pi-ai";
import type { SessionState } from "@oh-my-pi/pi-wire";
import type { ActiveTime } from "../../../session/active-time-clock";
import type { UserWaits } from "../../../session/user-wait-clock";
import type {
	ContextLineMode,
	StatusLinePreset,
	StatusLineSegmentId,
	StatusLineSeparatorStyle,
} from "../../../config/status-line-schema";

/** Context-window occupancy shown by the status line and exposed to extensions. */
export interface ContextUsage {
	/** Estimated context tokens. */
	tokens: number;
	contextWindow: number;
	/** Context usage as percentage of context window. */
	percent: number;
}

/** Debounced footer snapshot a collab host broadcasts to guests. */
export type CollabSessionState = SessionState & {
	/**
	 * Host model (full catalog object). Guests apply it to their replica
	 * agent state so model display and context-window math are native.
	 */
	model?: Model;
	/** Host status-line context numbers (guest system prompt/tools differ, so local estimates drift). */
	contextUsage?: ContextUsage;
	/** The run's waits for the user's answers since that prompt (host clock); absent before the first or from an older host. */
	userWaits?: UserWaits;
	/** Time omp worked in the host's session over all its runs (host clock); absent from an older host. */
	activeTime?: ActiveTime;
};

export interface StatusLineSegmentOptions {
	pi?: { showProfile?: boolean };
	model?: {
		showThinkingLevel?: boolean;
		showProvider?: boolean;
		display?: "name" | "id" | "full";
		maxLength?: number;
	};
	/** `truncate` picks the end cut past `maxLength`: `start` (default) keeps the tail, `end` keeps the head. */
	path?: { abbreviate?: boolean; maxLength?: number; stripWorkPrefix?: boolean; truncate?: "start" | "end" };
	git?: { showBranch?: boolean; showStaged?: boolean; showUnstaged?: boolean; showUntracked?: boolean };
	time?: { format?: "12h" | "24h"; showSeconds?: boolean };
	/** `showResetCredits: false` drops the saved-reset badge (`✦ 2 exp 12d 5h`), keeping the quota windows. */
	usage?: { showResetCredits?: boolean };
}

export interface StatusLineSettings {
	preset?: StatusLinePreset;
	leftSegments?: StatusLineSegmentId[];
	rightSegments?: StatusLineSegmentId[];
	separator?: StatusLineSeparatorStyle;
	segmentOptions?: StatusLineSegmentOptions;
	showHookStatus?: boolean;
	sessionAccent?: boolean;
	/** Drop the theme's `statusLineBg` fill and powerline caps so the bar
	 *  inherits the terminal's default background. */
	transparent?: boolean;
	/** Replace the model-segment icon with the thinking-level glyph and drop the
	 *  " · <level>" suffix, so the thinking level reads as a single compact icon. */
	compactThinkingLevel?: boolean;
	/** How the gap line between the left and right groups reacts to context
	 *  usage. `embedded` moves configured context segments into the annotated
	 *  gauge as percentage and window labels. Box composer only. */
	contextLine?: ContextLineMode;
}

/** How close an account's saved resets are to expiring, when it is worth a warning. */
export interface StatusResetExpiry {
	/** `soon`: within 7 days; `imminent`: within 24 hours. */
	tier: "soon" | "imminent";
	count: number;
	/** Expiry of the reset the warning is about (epoch ms); it can be later than the soonest banked one. */
	expiresAtMs: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Preset Definition
// ═══════════════════════════════════════════════════════════════════════════

export interface PresetDef {
	leftSegments: StatusLineSegmentId[];
	rightSegments: StatusLineSegmentId[];
	separator: StatusLineSeparatorStyle;
	segmentOptions?: StatusLineSegmentOptions;
}
