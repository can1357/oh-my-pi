/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

// Auto-Learn (experimental): post-stop nudge to capture lessons to memory
// and mint/enhance isolated managed skills under ~/.omp/agent/managed-skills.
// Master flag is default-off → inert (read live at every stop); sub-flags gate behaviour.
export const cfgAutolearnEnabled = register({
	id: "autolearn.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "memory",
		group: "Auto-Learn",
		label: "Auto-Learn (experimental)",
		description:
			"After the agent stops, nudge it to capture lessons to memory and create/enhance isolated managed skills",
	},
});

export const cfgAutolearnAutoContinue = register({
	id: "autolearn.autoContinue",
	type: "boolean",
	default: false,
	ui: {
		tab: "memory",
		group: "Auto-Learn",
		label: "Auto-run capture at stop",
		description:
			"When on, auto-run one private capture turn at stop (uses extra tokens). When off, only standing auto-learn guidance remains.",
		condition: "autolearnActive",
	},
});

// Config-file-only knob (numbers without `options` are hidden from the UI).
export const cfgAutolearnMinToolCalls = register({ id: "autolearn.minToolCalls", type: "number", default: 5 });
// Config-file-only bound on one detached capture run: model requests before it is stopped.
export const cfgAutolearnMaxTurns = register({ id: "autolearn.maxTurns", type: "number", default: 10 });

/** Read-only built-ins a capture turn may be given to check a lesson against current files. */
export const AUTOLEARN_CAPTURE_READ_TOOLS = ["read", "grep", "glob", "ast_grep"] as const;
export type AutolearnCaptureReadTool = (typeof AUTOLEARN_CAPTURE_READ_TOOLS)[number];

// Config-file-only: the capture turn runs hidden, so these tools send file, URL, and internal-resource
// content to the model without a visible request. Unknown names warn at load and are ignored.
export const cfgAutolearnCaptureTools = register({
	id: "autolearn.captureTools",
	type: "array",
	default: [] as readonly string[],
	items: { values: AUTOLEARN_CAPTURE_READ_TOOLS, label: "Auto-Learn capture tool" },
	operatorOnly: true,
});
