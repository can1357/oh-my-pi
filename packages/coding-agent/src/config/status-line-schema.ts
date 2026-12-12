/** Status line segment identifiers accepted by custom status-line settings. */
export const STATUS_LINE_SEGMENT_IDS = [
	"pi",
	"status",
	"model",
	"mode",
	"path",
	"git",
	"pr",
	"subagents",
	"token_in",
	"token_out",
	"token_total",
	"token_rate",
	"cost",
	"context_pct",
	"context_total",
	"time_spent",
	"time",
	"session",
	"hostname",
	"cache_read",
	"cache_write",
	"cache_hit",
	"cache",
	"session_name",
	"usage",
	"collab",
	"stream",
	"vim",
	"tree",
] as const;

/** One identifier from the supported status-line segment catalog. */
export type StatusLineSegmentId = (typeof STATUS_LINE_SEGMENT_IDS)[number];

/** Baseline segments used when Custom is selected without segment overrides. */
export const CUSTOM_STATUS_LINE_DEFAULTS: {
	readonly left: StatusLineSegmentId[];
	readonly right: StatusLineSegmentId[];
} = {
	left: ["vim", "model", "mode", "path", "git", "pr"],
	right: ["session_name", "token_total", "cost", "context_pct"],
};

export const CONTEXT_LINE_MODE_VALUES = ["off", "percentage", "annotated", "embedded"] as const;

export type ContextLineMode = (typeof CONTEXT_LINE_MODE_VALUES)[number];

export const STATUS_LINE_PRESET_VALUES = ["default", "minimal", "compact", "full", "nerd", "ascii", "custom"] as const;

export type StatusLinePreset = (typeof STATUS_LINE_PRESET_VALUES)[number];

export const STATUS_LINE_SEPARATOR_VALUES = [
	"powerline",
	"powerline-thin",
	"slash",
	"pipe",
	"block",
	"none",
	"ascii",
] as const;

export type StatusLineSeparatorStyle = (typeof STATUS_LINE_SEPARATOR_VALUES)[number];

export const USAGE_ACCOUNT_LABEL_VALUES = ["short", "email", "index"] as const;

export type UsageAccountLabelMode = (typeof USAGE_ACCOUNT_LABEL_VALUES)[number];

export interface UsageSegmentSchemaOptions {
	showResetCredits?: boolean;
	multiAccount?: boolean;
	/** Maximum per-account entries rendered before folding the rest into `+N` (`0` renders only `+N`). */
	maxAccounts?: number;
	accountLabel?: UsageAccountLabelMode;
}
