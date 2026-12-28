import { judgeQuestions } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { combine, register } from "../config/registry";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { cfgBashEnabled } from "../exec/settings";
import { cfgEditMode } from "../edit/settings";
import { cfgCompactionExperimentalContextManagement } from "../session/context-settings";
import { cfgEvalJs, cfgEvalPy } from "../eval/settings";
import { cfgLspEnabled } from "../lsp/settings";
import toolInterceptorQuestionsFile from "../prompts/judge/tool-interceptor.json" with { type: "json" };
import { cfgTaskMaxRecursionDepth } from "../task/settings";

const EMPTY_STRING_ARRAY: string[] = [];
const TOOL_INTERCEPTOR_QUESTIONS = judgeQuestions(toolInterceptorQuestionsFile);

/**
 * One tool-interceptor rule (`toolInterceptor.rules`).
 *
 * Applies to tools matching `tools` (omitted matches all tools, `*` wildcards supported).
 * - `pattern` alone: blocks synchronously when the regex matches.
 * - `question` alone: asks the `judge` model role whether the yes/no question holds (`P(yes) >= threshold`).
 * - `pattern` + `question`: `pattern` is a fast regex prefilter; the judge is queried only when `pattern` matches.
 */
export interface ToolInterceptorRule {
	/** Tool name(s) or `*` glob pattern(s) this rule applies to (e.g. `"eval"`, `["eval", "bash"]`, `"mcp__*"`). */
	tools?: string | readonly string[];
	/** Optional replacement tool that must be active in the session for the rule to fire. */
	suggestedTool?: string;
	/** Optional resolved approval policy filter (`"prompt"` or `"allow"`). */
	whenPolicy?: "prompt" | "allow";
	/** Optional JavaScript regex pattern (standalone match when `question` is omitted, or prefilter when `question` is set). */
	pattern?: string;
	/** Optional regex flags for `pattern` (e.g. `"i"`, `"m"`). */
	flags?: string;
	/** Natural-language yes/no question evaluated by the session's `judge` model role. */
	question?: string;
	/** Minimum yes-probability (0–1) for `question` to block. Default: 0.7 (`JUDGED_RULE_THRESHOLD`). */
	threshold?: number;
	/** Guidance message returned to the agent when the call is intercepted. */
	message: string;
}

type DefaultToolInterceptorRuleId = keyof typeof toolInterceptorQuestionsFile;

export const DEFAULT_TOOL_INTERCEPTOR_RULES: ToolInterceptorRule[] = (
	Object.keys(toolInterceptorQuestionsFile) as DefaultToolInterceptorRuleId[]
).map(id => {
	const spec = toolInterceptorQuestionsFile[id];
	return {
		tools: spec.tools,
		...("suggestedTool" in spec ? { suggestedTool: spec.suggestedTool } : {}),
		pattern: spec.pattern,
		question: TOOL_INTERCEPTOR_QUESTIONS[id].instructions,
		message: spec.message,
	};
});

const PATH_SCOPE_KEYS = new Set(["path", "paths", "pathPrefix", "pathPrefixes", "rules", "values", "items"]);

function hasUsablePathScope(entry: Record<string, unknown>): boolean {
	for (const key of ["path", "paths", "pathPrefix", "pathPrefixes"] as const) {
		const raw = entry[key];
		if (typeof raw === "string" && raw.trim().length > 0) return true;
		if (Array.isArray(raw) && raw.some(item => typeof item === "string" && item.trim().length > 0)) return true;
	}
	return false;
}

function validateToolInterceptorRuleEntry(entry: unknown): void {
	if (!isRecord(entry)) {
		throw new Error("toolInterceptor.rules entries must be objects");
	}
	for (const nestedKey of ["rules", "values", "items"] as const) {
		const nested = entry[nestedKey];
		if (nested !== undefined) {
			if (!Array.isArray(nested)) {
				throw new Error(`toolInterceptor.rules scoped '${nestedKey}' must be an array`);
			}
			for (const child of nested) validateToolInterceptorRuleEntry(child);
		}
	}
	const hasInlineRuleKeys = Object.keys(entry).some(key => !PATH_SCOPE_KEYS.has(key));
	const hasNestedList = entry.rules !== undefined || entry.values !== undefined || entry.items !== undefined;
	if (hasNestedList) {
		if (!hasUsablePathScope(entry)) {
			throw new Error(
				"toolInterceptor.rules nested list container must specify a non-empty 'path', 'paths', 'pathPrefix', or 'pathPrefixes'",
			);
		}
		if (!hasInlineRuleKeys) return;
	}
	if (typeof entry.message !== "string" || entry.message.trim().length === 0) {
		throw new Error("toolInterceptor.rules entry must specify a non-empty string 'message'");
	}
	const hasPattern = entry.pattern !== undefined;
	const hasQuestion = entry.question !== undefined;
	if (!hasPattern && !hasQuestion) {
		throw new Error("toolInterceptor.rules entry must specify 'pattern' and/or 'question'");
	}
	if (hasPattern) {
		if (typeof entry.pattern !== "string" || entry.pattern.length === 0) {
			throw new Error("toolInterceptor.rules 'pattern' must be a non-empty string");
		}
		const flags = entry.flags ?? "";
		if (typeof flags !== "string") {
			throw new Error("toolInterceptor.rules 'flags' must be a string");
		}
		try {
			new RegExp(entry.pattern, flags);
		} catch (error) {
			throw new Error(
				`toolInterceptor.rules invalid regex '${entry.pattern}': ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (hasQuestion && (typeof entry.question !== "string" || entry.question.trim().length === 0)) {
		throw new Error("toolInterceptor.rules 'question' must be a non-empty string");
	}
	if (entry.threshold !== undefined) {
		if (
			typeof entry.threshold !== "number" ||
			!Number.isFinite(entry.threshold) ||
			entry.threshold < 0 ||
			entry.threshold > 1
		) {
			throw new Error("toolInterceptor.rules 'threshold' must be a number between 0 and 1");
		}
	}
	if (entry.whenPolicy !== undefined && entry.whenPolicy !== "prompt" && entry.whenPolicy !== "allow") {
		throw new Error("toolInterceptor.rules 'whenPolicy' must be 'prompt' or 'allow'");
	}
	if (
		entry.suggestedTool !== undefined &&
		(typeof entry.suggestedTool !== "string" || entry.suggestedTool.trim().length === 0)
	) {
		throw new Error("toolInterceptor.rules 'suggestedTool' must be a non-empty string");
	}
	if (entry.tools !== undefined) {
		const validTools =
			(typeof entry.tools === "string" && entry.tools.trim().length > 0) ||
			(Array.isArray(entry.tools) &&
				entry.tools.length > 0 &&
				entry.tools.every(tool => typeof tool === "string" && tool.trim().length > 0));
		if (!validTools) {
			throw new Error("toolInterceptor.rules 'tools' must be a non-empty string or array of non-empty strings");
		}
	}
}

export const cfgToolsArtifactSpillThreshold = register({
	id: "tools.artifactSpillThreshold",
	type: "number",
	default: 50,
	ui: {
		tab: "tools",
		group: "Output Limits",
		label: "Artifact Spill Threshold (KB)",
		description: "Tool output above this size is saved as an artifact; tail is kept inline",
		options: [
			{ value: "1", label: "1 KB", description: "~250 tokens" },
			{ value: "2.5", label: "2.5 KB", description: "~625 tokens" },
			{ value: "5", label: "5 KB", description: "~1.25K tokens" },
			{ value: "10", label: "10 KB", description: "~2.5K tokens" },
			{ value: "20", label: "20 KB", description: "~5K tokens" },
			{ value: "30", label: "30 KB", description: "~7.5K tokens" },
			{ value: "50", label: "50 KB", description: "Default; ~12.5K tokens" },
			{ value: "75", label: "75 KB", description: "~19K tokens" },
			{ value: "100", label: "100 KB", description: "~25K tokens" },
			{ value: "200", label: "200 KB", description: "~50K tokens" },
			{ value: "500", label: "500 KB", description: "~125K tokens" },
			{ value: "1000", label: "1 MB", description: "~250K tokens" },
		],
	},
});

export const cfgToolsArtifactTailBytes = register({
	id: "tools.artifactTailBytes",
	type: "number",
	default: 20,
	ui: {
		tab: "tools",
		group: "Output Limits",
		label: "Artifact Tail Size (KB)",
		description: "Amount of tail content kept inline when output spills to artifact",
		options: [
			{ value: "1", label: "1 KB", description: "~250 tokens" },
			{ value: "2.5", label: "2.5 KB", description: "~625 tokens" },
			{ value: "5", label: "5 KB", description: "~1.25K tokens" },
			{ value: "10", label: "10 KB", description: "~2.5K tokens" },
			{ value: "20", label: "20 KB", description: "Default; ~5K tokens" },
			{ value: "50", label: "50 KB", description: "~12.5K tokens" },
			{ value: "100", label: "100 KB", description: "~25K tokens" },
			{ value: "200", label: "200 KB", description: "~50K tokens" },
		],
	},
});

export const cfgToolsArtifactHeadBytes = register({
	id: "tools.artifactHeadBytes",
	type: "number",
	default: 20,
	ui: {
		tab: "tools",
		group: "Output Limits",
		label: "Artifact Head Size (KB)",
		description:
			"Amount of head content kept inline alongside the tail when output spills to artifact (middle elision). 0 disables — keep tail only.",
		options: [
			{ value: "0", label: "0 KB", description: "Disabled; tail-only truncation" },
			{ value: "1", label: "1 KB", description: "~250 tokens" },
			{ value: "2.5", label: "2.5 KB", description: "~625 tokens" },
			{ value: "5", label: "5 KB", description: "~1.25K tokens" },
			{ value: "10", label: "10 KB", description: "~2.5K tokens" },
			{ value: "20", label: "20 KB", description: "Default; ~5K tokens" },
			{ value: "50", label: "50 KB", description: "~12.5K tokens" },
			{ value: "100", label: "100 KB", description: "~25K tokens" },
			{ value: "200", label: "200 KB", description: "~50K tokens" },
		],
	},
});

export const cfgToolsOutputMaxColumns = register({
	id: "tools.outputMaxColumns",
	type: "number",
	default: 768,
	ui: {
		tab: "tools",
		group: "Output Limits",
		label: "Output Column Cap",
		description:
			"Per-line byte cap for streaming tool outputs (bash, python, js eval) and `read`. Lines wider than this are ellipsis-truncated; remaining bytes up to the next newline are dropped. 0 disables.",
		options: [
			{ value: "0", label: "Off", description: "No per-line cap" },
			{ value: "256", label: "256", description: "Tight" },
			{ value: "512", label: "512" },
			{ value: "768", label: "768", description: "Default" },
			{ value: "1024", label: "1024" },
			{ value: "2048", label: "2048" },
			{ value: "4096", label: "4096", description: "Loose" },
		],
	},
});

export const cfgToolsArtifactTailLines = register({
	id: "tools.artifactTailLines",
	type: "number",
	default: 500,
	ui: {
		tab: "tools",
		group: "Output Limits",
		label: "Artifact Tail Lines",
		description: "Maximum lines of tail content kept inline when output spills to artifact",
		options: [
			{ value: "50", label: "50 lines", description: "~250 tokens" },
			{ value: "100", label: "100 lines", description: "~500 tokens" },
			{ value: "250", label: "250 lines", description: "~1.25K tokens" },
			{ value: "500", label: "500 lines", description: "Default; ~2.5K tokens" },
			{ value: "1000", label: "1000 lines", description: "~5K tokens" },
			{ value: "2000", label: "2000 lines", description: "~10K tokens" },
			{ value: "5000", label: "5000 lines", description: "~25K tokens" },
		],
	},
});

export const cfgToolsArtifactMaxBytes = register({
	id: "tools.artifactMaxBytes",
	type: "number",
	default: 16,
	ui: {
		tab: "tools",
		group: "Output Limits",
		label: "Artifact File Cap (MB)",
		description:
			"Maximum size of the artifact file saved for streaming tool output (bash, python, js eval). Larger output keeps its beginning (up to 3 MB) and its most recent remainder, with a truncation notice between them. 0 = unlimited.",
		options: [
			{ value: "0", label: "Unlimited", description: "Save the complete output" },
			{ value: "4", label: "4 MB" },
			{ value: "16", label: "16 MB", description: "Default" },
			{ value: "64", label: "64 MB" },
			{ value: "256", label: "256 MB" },
			{ value: "1024", label: "1 GB" },
		],
	},
});

export const cfgReadLineNumbers = register({
	id: "readLineNumbers",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "Reading",
		label: "Line Numbers",
		description: "Prepend line numbers to read tool output by default",
	},
});

export const cfgReadDefaultLimit = register({
	id: "read.defaultLimit",
	type: "number",
	default: 300,
	ui: {
		tab: "files",
		group: "Reading",
		label: "Default Read Limit",
		description: "Default number of lines returned when agent calls read without a limit",
		options: [
			{ value: "200", label: "200 lines" },
			{ value: "300", label: "300 lines" },
			{ value: "500", label: "500 lines" },
			{ value: "1000", label: "1000 lines" },
			{ value: "5000", label: "5000 lines" },
		],
	},
});

export const cfgReadRenderMarkdown = register({
	id: "read.renderMarkdown",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "Reading",
		label: "Markdown Previews",
		description: "Render Markdown read results as formatted terminal Markdown previews instead of raw source",
	},
});

export const cfgReadSummarizeEnabled = register({
	id: "read.summarize.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Read Summaries",
		description: "Return structural code summaries when read is called without an explicit selector",
	},
});

export const cfgReadSummarizeProse = register({
	id: "read.summarize.prose",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Prose Summaries",
		description: "Return structural summaries for Markdown and plain text reads",
	},
});

export const cfgReadSummarizeMinBodyLines = register({
	id: "read.summarize.minBodyLines",
	type: "number",
	default: 4,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Read Summary Body Lines",
		description: "Minimum multiline body or literal length before read summaries collapse it",
	},
});

export const cfgReadSummarizeMinCommentLines = register({
	id: "read.summarize.minCommentLines",
	type: "number",
	default: 6,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Read Summary Comment Lines",
		description: "Minimum multiline block comment length before read summaries collapse it",
	},
});

export const cfgReadSummarizeMinTotalLines = register({
	id: "read.summarize.minTotalLines",
	type: "number",
	default: 100,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Read Summary Minimum File Length",
		description: "Files with fewer total lines are read verbatim instead of structurally summarized",
	},
});

export const cfgReadSummarizeUnfoldUntil = register({
	id: "read.summarize.unfoldUntil",
	type: "number",
	default: 50,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Read Summary Unfold Target",
		description:
			"BFS-unfold elidable spans until the summary is at least this many visible lines. 0 keeps only the outermost elisions.",
	},
});

export const cfgReadSummarizeUnfoldLimit = register({
	id: "read.summarize.unfoldLimit",
	type: "number",
	default: 100,
	ui: {
		tab: "files",
		group: "Read Summaries",
		label: "Read Summary Unfold Ceiling",
		description:
			"Hard ceiling on summary size while BFS-unfolding. An unfold whose revealed lines would exceed this is skipped (that span stays folded) and unfolding continues with the remaining spans.",
	},
});

export const cfgReadToolResultPreview = register({
	id: "read.toolResultPreview",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "Reading",
		label: "Inline Read Previews",
		description: "Render read tool results inline in the transcript instead of summary rows",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Tools
// ────────────────────────────────────────────────────────────────────────

// Tool approval policies
export const cfgToolsApproval = register({
	id: "tools.approval",
	type: "record",
	default: {},
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Tool Approval Policies",
		description:
			"Per-tool approval policies. Set to 'allow' to auto-approve, 'prompt' to require confirmation, or 'deny' to block. Overrides are honored in every approval mode.",
	},
});

// Default tool approval mode (interaction tab, but governs the tool wrapper).
//   "always-ask"        — auto-approves read-tier tools only; prompts for write/exec.
//   "always-ask-cached" — like always-ask, but file reads and writes can be approved
//                         for a file or folder, this session or across sessions.
//   "write"             — auto-approves read and write-tier tools; prompts for exec.
//   "yolo"              — auto-approves every tier.
export const cfgToolsApprovalMode = register({
	id: "tools.approvalMode",
	type: "enum",
	values: ["always-ask", "always-ask-cached", "write", "yolo"] as const,
	default: "yolo",
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Tool Approval",
		description:
			"Default approval behavior for tool calls. 'Always ask' auto-approves read-only tools only. 'Ask and remember' also asks before file reads, and can remember a file or folder. 'Write' auto-approves read and workspace-write tools. 'Yolo' auto-approves all tiers; user policy may still prompt or block.",
		options: [
			{
				value: "always-ask",
				label: "Always ask",
				description: "Auto-approve read-only tools; require confirmation for write and exec tools.",
			},
			{
				value: "always-ask-cached",
				label: "Ask and remember",
				description:
					"Ask before reading or writing a file, with answers that remember the file or its folder for this session or every session; require confirmation for exec tools.",
			},
			{
				value: "write",
				label: "Write",
				description:
					"Auto-approve read-only and write tools; require confirmation for exec tools such as bash, eval, browser, and task.",
			},
			{
				value: "yolo",
				label: "Yolo",
				description:
					"Auto-approve read, write, and exec tools. User policy can still require confirmation or block calls.",
			},
		],
	},
});

// Which keys answer an approval prompt in the interactive TUI.
//   "default" — Enter takes the highlighted choice, arrows move it; with a draft, Enter
//               sends it (denying the pending calls).
//   "strict"  — only a click, `app.approval.approve` and Esc answer; Enter does nothing.
export const cfgToolsApprovalKeys = register({
	id: "tools.approvalKeys",
	type: "enum",
	values: ["default", "strict"] as const,
	default: "default",
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Approval Keys",
		description:
			"Keys that answer an approval prompt. 'Strict' ignores Enter and leaves the arrow keys to the editor, so a habitual Enter cannot approve, deny, or send a half-written draft; approve with a click or the approve key (Ctrl+Enter), deny with Esc.",
		options: [
			{
				value: "default",
				label: "Default",
				description:
					"Enter takes the highlighted choice; with a draft, Enter sends it and denies the pending calls.",
			},
			{
				value: "strict",
				label: "Strict",
				description:
					"Only a click, the approve key (Ctrl+Enter) and Esc answer; Enter does nothing and the arrows stay with the editor.",
			},
		],
	},
});

// Folders where every action asks, in every approval mode and whatever was remembered.
export const cfgToolsRestrictedFolders = register({
	id: "tools.restrictedFolders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Restricted Folders",
		editor: "json",
		description:
			'Folders where every read, write, edit, search, or command needs an explicit approval, whatever the approval mode or a remembered grant. The folder and everything under it is restricted; commands are matched by the directory they run in. A JSON list of paths, e.g. ["~/secrets"].',
		condition: "restrictedFoldersNotProject",
	},
	validate: raw => {
		if (raw === undefined) return;
		if (!Array.isArray(raw) || raw.some(entry => typeof entry !== "string" || entry.trim().length === 0)) {
			throw new Error("tools.restrictedFolders must be a list of folder paths");
		}
	},
});

// Tool interceptor
export const cfgToolInterceptorEnabled = register({
	id: "toolInterceptor.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Tool Interceptor",
		description: "Block tool calls that match interceptor patterns or judge questions before prompting for approval",
	},
});

function validateToolInterceptorRules(raw: unknown): void {
	if (raw === undefined) return;
	if (!Array.isArray(raw)) {
		throw new Error("toolInterceptor.rules must be an array");
	}
	for (const entry of raw) validateToolInterceptorRuleEntry(entry);
}

export const cfgToolInterceptorRules = register({
	id: "toolInterceptor.rules",
	type: "array",
	default: DEFAULT_TOOL_INTERCEPTOR_RULES,
	pathScoped: { valuesKey: "rules", itemType: "object" },
	merge: "prepend",
	validate: validateToolInterceptorRules,
	validateRaw: validateToolInterceptorRules,
});

// Todo tool
// Todo settings deliberately have no `protocolDefault`: protocol embedders need project-level opt-outs
// for reminder/prelude prompt injection.
export const cfgTodoEnabled = register({
	id: "todo.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Todos",
		description: "Enable the todo tool for task tracking",
	},
});

export const cfgTodoReminders = register({
	id: "todo.reminders",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Todos",
		label: "Todo Reminders",
		description: "Remind the agent about open todos before stopping and mid-run; off also disables mid-run nudges",
	},
});

export const cfgTodoRemindersMax = register({
	id: "todo.remindersMax",
	type: "number",
	default: 3,
	ui: {
		tab: "tools",
		group: "Todos",
		label: "Todo Reminder Limit",
		description: "Maximum number of todo reminders before giving up",
		options: [
			{ value: "1", label: "1 reminder" },
			{ value: "2", label: "2 reminders" },
			{ value: "3", label: "3 reminders" },
			{ value: "5", label: "5 reminders" },
		],
	},
});

export const cfgTodoMidRunNudges = register({
	id: "todo.midRunNudges",
	type: "enum",
	values: ["off", "capped", "backoff"] as const,
	default: "capped",
	ui: {
		tab: "tools",
		group: "Todos",
		label: "Mid-Run Todo Nudges",
		description:
			"Requires Todo Reminders. How often a long turn is reminded to update its todo list while it keeps changing things",
		options: [
			{ value: "off", label: "Off", description: "Never nudge mid-run" },
			{
				value: "capped",
				label: "Capped",
				description:
					"Nudge after 12 edits or commands, at most twice until the todo list changes or you send a message",
			},
			{
				value: "backoff",
				label: "Backoff",
				description: "Keep nudging with a doubling gap: after 12, 24, 48, 96, then every 192 edits or commands",
			},
		],
	},
});

export const cfgTodoEager = register({
	id: "todo.eager",
	type: "enum",
	values: ["default", "preferred", "always"] as const,
	default: "default",
	ui: {
		tab: "tools",
		group: "Todos",
		label: "Create Todos Automatically",
		description: "How strongly to push automatic todo-list creation after the first message",
		options: [
			{ value: "default", label: "Default", description: "Model decides; no automatic todo list" },
			{
				value: "preferred",
				label: "Preferred",
				description: "Suggests a todo list on the first message (reminder, not forced)",
			},
			{ value: "always", label: "Always", description: "Forces a comprehensive todo list on the first message" },
		],
	},
});

/** `todo.backend` value for omp's own todo list, with no extension backend. */
export const NATIVE_TODO_BACKEND = "native";

export const cfgTodoBackend = register({
	id: "todo.backend",
	type: "string",
	default: NATIVE_TODO_BACKEND,
	ui: {
		tab: "tools",
		group: "Todos",
		label: "Todo Backend",
		description: "Extension that the todo list is mirrored to; Native keeps it in the session only",
		options: "runtime",
	},
});

export const cfgTasksTodoClearDelay = register({
	id: "tasks.todoClearDelay",
	type: "number",
	default: 60,
	ui: {
		tab: "tools",
		group: "Todos",
		label: "Todo Auto-Clear Delay",
		description: "Delay before completed or abandoned todos are removed from the todo widget",
		options: [
			{ value: "0", label: "Instant" },
			{ value: "60", label: "1 minute", description: "Default" },
			{ value: "300", label: "5 minutes" },
			{ value: "900", label: "15 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
			{ value: "-1", label: "Never" },
		],
	},
});

// Grep, glob, and AST tools
export const cfgGlobEnabled = register({
	id: "glob.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Glob",
		description: "Enable the glob tool for glob-based file lookup",
	},
});

export const cfgGrepEnabled = register({
	id: "grep.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Grep",
		description: "Enable the grep tool for regex content search",
	},
});

export const cfgGrepContextBefore = register({
	id: "grep.contextBefore",
	type: "number",
	default: 0,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Grep Context Before",
		description: "Lines of context before each grep match",
		options: [
			{ value: "0", label: "0 lines" },
			{ value: "1", label: "1 line" },
			{ value: "2", label: "2 lines" },
			{ value: "3", label: "3 lines" },
			{ value: "5", label: "5 lines" },
		],
	},
});

export const cfgGrepContextAfter = register({
	id: "grep.contextAfter",
	type: "number",
	default: 0,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Grep Context After",
		description: "Lines of context after each grep match",
		options: [
			{ value: "0", label: "0 lines" },
			{ value: "1", label: "1 line" },
			{ value: "2", label: "2 lines" },
			{ value: "3", label: "3 lines" },
			{ value: "5", label: "5 lines" },
			{ value: "10", label: "10 lines" },
		],
	},
});

export const cfgAstGrepEnabled = register({
	id: "astGrep.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "AST Grep",
		description: "Enable the ast_grep tool for structural AST search",
	},
});

export const cfgAstEditEnabled = register({
	id: "astEdit.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "AST Edit",
		description: "Enable the ast_edit tool for structural AST rewrites",
	},
});

export const cfgFindVerifyModel = register({
	id: "find.verifyModel",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Find",
		label: "Find Verification Model",
		description:
			"Model selector (e.g. openrouter/liquid/d1-ultra) tried first for find's passage verification, before the judge role; filename and sketch ranking stay on the judge role. Unset: the judge role verifies too",
	},
});

export const cfgFindEnabled = register({
	id: "find.enabled",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Find (semantic grep)",
		description:
			"Enable the find tool: natural-language search for files and line ranges, judged by the judge model role. Auto enables it when the first usable judge is native",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Enable when the first usable judge is native",
			},
			{ value: "on", label: "On", description: "Always enable, whichever model the judge role resolves to" },
			{ value: "off", label: "Off", description: "Disable the find tool" },
		],
	},
});

export const cfgActEnabled = register({
	id: "act.enabled",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Act (judge-picked clicks)",
		description:
			"Enable tab.act/tab.expect in browser use and win.act/win.expect in computer use: the judge model role picks the element an intent names, or checks the screen. Auto enables them when the first usable judge is native",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Enable when the first usable judge is native",
			},
			{ value: "on", label: "On", description: "Always enable, whichever model the judge role resolves to" },
			{ value: "off", label: "Off", description: "Disable the act helpers" },
		],
	},
});

/**
 * Verified-passage probability at or above which `find` reports a file as a hit, and the floor for the
 * line ranges it lists. Unset keeps the cascade's built-in threshold (0.2), which suits TypeSafe Jev; other
 * decision models calibrate differently, so a judge that scores unrelated passages high needs a higher one.
 */
export const cfgFindHitThreshold = register({
	id: "find.hitThreshold",
	type: "number",
	default: undefined,
	// The registry reads a non-number config value as the default, so quoted text must fail here.
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !(raw > 0 && raw <= 1)) {
			throw new Error(`Invalid find.hitThreshold: expected a number above 0, up to 1, got ${Bun.inspect(raw)}.`);
		}
	},
});

/** Bounds for {@link cfgFindTimeoutMs}, in milliseconds. */
const FIND_TIMEOUT_MIN_MS = 1_000;
const FIND_TIMEOUT_MAX_MS = 600_000;

/**
 * Wall-clock budget for one `find` tool call; a stalled judge ends it with the hits verified so far instead
 * of blocking the turn. A slow or serial judge (one request at a time) needs a longer one. `omp find` is unbounded.
 */
export const cfgFindTimeoutMs = register({
	id: "find.timeoutMs",
	type: "number",
	default: 20_000,
	// The registry reads a non-number config value as the default, so quoted text must fail here.
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < FIND_TIMEOUT_MIN_MS || raw > FIND_TIMEOUT_MAX_MS) {
			throw new Error(
				`Invalid find.timeoutMs: expected an integer from ${FIND_TIMEOUT_MIN_MS} to ${FIND_TIMEOUT_MAX_MS} milliseconds, got ${Bun.inspect(raw)}.`,
			);
		}
	},
	ui: {
		tab: "tools",
		group: "Find",
		label: "Find Timeout",
		description:
			"Wall-clock budget for one find tool call, in milliseconds (1000 to 600000). Raise it for a slow or serial judge; on expiry find returns the hits verified so far",
		options: [
			{ value: "20000", label: "20 seconds" },
			{ value: "60000", label: "1 minute" },
			{ value: "120000", label: "2 minutes" },
			{ value: "300000", label: "5 minutes" },
			{ value: "600000", label: "10 minutes" },
		],
	},
});

// Optional tools

export const cfgDebugEnabled = register({
	id: "debug.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Debug",
		description: "Enable the debug tool for DAP-based debugging",
	},
});

export const cfgLaunchEnabled = register({
	id: "launch.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Services",
		description: "Enable named bash services and proc:// supervision for shared long-running project processes",
	},
});

// A service normally ends with the last omp process in its project: the broker shuts
// down once no client remains and stops every non-persistent service. Print, RPC and
// ACP hosts override this on: their caller outlives the omp process and uses the
// servers a run left running.
export const cfgLaunchPersist = register({
	id: "launch.persist",
	type: "boolean",
	default: false,
});

// Off: services this session starts or adopts are registered without an owner, so no
// session receives their exit or notify events (status and logs stay in proc://). A
// service started with an explicit `notify` regex keeps its owner so the regex can fire.
export const cfgLaunchOwnerNotifications = register({
	id: "launch.ownerNotifications",
	type: "boolean",
	default: true,
});

export const cfgSpeechgenEnabled = register({
	id: "speechgen.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Speech Generation",
		description: "Enable the tts tool for on-device (Phonon) or xAI Grok Voice speech-file synthesis",
	},
});

export const cfgGenerateImageEnabled = register({
	id: "generate_image.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Generate Image",
		description:
			"Enable the generate_image tool (text-to-image generation and editing). Mounted as a tool command when tools.commands is on.",
	},
});

export const cfgComputerEnabled = register({
	id: "computer.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Computer",
		description: "Enable the scriptable host-desktop eval prelude (screenshots, input, accessibility)",
	},
});

export const cfgRatchetEnabled = register({
	id: "ratchet.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Ratchet",
		description: "Enable the ratchet eval/hillclimb prelude; /ratchet turns it on for the current session",
	},
});

export const cfgArchiveEnabled = register({
	id: "archive.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Archive",
		description:
			"Enable the read-only archive eval prelude: prompt history, recent projects, past sessions and recaps",
	},
});

export const cfgCommitEnabled = register({
	id: "commit.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Selective commit",
		description:
			"Enable the commit eval prelude and /commit: commit only the lines this agent and its subagents wrote",
	},
});

export const cfgComputerDisplay = register({
	id: "computer.display",
	type: "string",
	default: "active",
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Display",
		description: "Active window's display (active), all displays (all), or a native display id",
	},
});

export const cfgComputerMaxWidth = register({
	id: "computer.maxWidth",
	type: "number",
	default: 3840,
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Screenshot Width",
		description: "Maximum screenshot width in pixels",
	},
});

export const cfgComputerMaxHeight = register({
	id: "computer.maxHeight",
	type: "number",
	default: 2400,
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Screenshot Height",
		description: "Maximum screenshot height in pixels",
	},
});

export const cfgAgentCursorStyle = register({
	id: "tools.agentCursorStyle",
	type: "enum",
	values: ["raster", "umbra"] as const,
	default: "raster",
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Agent Cursor Style",
		description: "Arrow style for computer use and the Chrome relay, independent of the terminal theme",
		options: [
			{ value: "raster", label: "Raster", description: "Light arrow with a dark outline" },
			{ value: "umbra", label: "Umbra", description: "Dark arrow with a light tip and a bright inner edge" },
		],
	},
});

export const cfgComputerAgentCursor = register({
	id: "computer.agentCursor",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Agent Cursor",
		description:
			"Show a separate animated cursor where the agent points, clicks and drags (never moves your pointer; hidden from screenshots). Applies to the next desktop session",
	},
});

export const cfgComputerTakeover = register({
	id: "computer.takeover",
	type: "enum",
	values: ["fallback", "foreground", "always", "refuse"] as const,
	default: "fallback",
	ui: {
		tab: "tools",
		group: "Computer",
		label: "Computer Takeover",
		description:
			"When window input takes over (the real pointer and keyboard; your Escape stops it) instead of running in the background",
		options: [
			{
				value: "fallback",
				label: "Fallback",
				description:
					"Background first; a call whose background route is unavailable briefly brings the target forward, then returns focus to your app (on macOS even if you kept typing). The agent may also ask for takeover on a call",
			},
			{
				value: "foreground",
				label: "Foreground",
				description:
					"omp, never the agent, decides: take over input to a window already in front of you, and a call whose background route is unavailable; stay in the background otherwise",
			},
			{
				value: "always",
				label: "Always",
				description:
					"omp, never the agent, decides: take over every window and element input call, bringing the target forward for that call and then returning focus to your app",
			},
			{
				value: "refuse",
				label: "Refuse",
				description:
					"Never take over: a call whose background route is unavailable fails, and the agent's own takeover, raise, activating open, desktop input and macOS menus (context menus, popup and menu buttons; they take your keyboard while open) are refused too",
			},
		],
	},
});

export const cfgImagesQuestionTimeoutMs = register({
	id: "images.questionTimeoutMs",
	type: "number",
	default: 300_000,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Image Question Timeout",
		description:
			"Per-request timeout for the model call behind read's ?q= image questions and :transcript, in milliseconds. A stalled provider fails fast with a timeout error instead of blocking until manual abort. Set to 0 to disable the timeout.",
		options: [
			{ value: "0", label: "Disabled" },
			{ value: "60000", label: "1 minute" },
			{ value: "120000", label: "2 minutes" },
			{ value: "180000", label: "3 minutes" },
			{ value: "300000", label: "5 minutes" },
		],
	},
});

export const cfgImagesQuestionRouting = register({
	id: "images.questionRouting",
	type: "enum",
	values: ["auto", "active"] as const,
	default: "auto",
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Image Question Routing",
		description:
			"Which model answers read's ?q= image questions and writes its :transcript of a recording. Auto sends images to the vision role, the default role, the active model, then any available vision model, possibly on another provider; recordings go to the active model, else only to a model you set for the vision or default role. Active only uses the active model and fails if it cannot.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Images: any available vision model. Recordings: only the active model or one you configured.",
			},
			{
				value: "active",
				label: "Active Model Only",
				description: "Never send images or recordings to another model or provider.",
			},
		],
	},
});

export const cfgCheckpointEnabled = register({
	id: "checkpoint.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Checkpoint/Rewind",
		description: "Enable the checkpoint and rewind tools for context checkpointing",
	},
});

// Fetching and browser
export const cfgFetchEnabled = register({
	id: "fetch.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Read URLs",
		description: "Allow the read tool to fetch and process URLs",
	},
});

export const cfgVaultEnabled = register({
	id: "vault.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Obsidian Vault",
		description:
			"Enable the vault:// internal URL for reading and editing Obsidian vault content via the Obsidian CLI. When disabled, vault:// resolution is refused and the vault:// entry is omitted from the system prompt.",
	},
});

export const cfgGithubEnabled = register({
	id: "github.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "GitHub CLI",
		description:
			"Enable the github tool (op-based dispatch for repository, issue, pull request, diff, search, checkout, push, and Actions watch workflows)",
	},
});

export const cfgGitlabEnabled = register({
	id: "gitlab.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "GitLab CLI",
		description:
			"Enable the gitlab tool (op-based dispatch for project, file, issue, merge request, discussion, search, checkout, push, and CI pipeline workflows)",
	},
});

export const cfgGithubCacheEnabled = register({
	id: "github.cache.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "GitHub",
		label: "GitHub View Cache",
		description: "Cache forge overviews and diffs in ~/.omp/cache/github-cache.db",
	},
});

export const cfgGithubCacheSoftTtlSec = register({
	id: "github.cache.softTtlSec",
	type: "number",
	default: 300,
	ui: {
		tab: "tools",
		group: "GitHub",
		label: "GitHub Cache Soft TTL",
		description:
			"Revalidate cached forge overviews after this many seconds; diffs check revisions on every live read",
	},
});

export const cfgGithubCacheHardTtlSec = register({
	id: "github.cache.hardTtlSec",
	type: "number",
	default: 604800,
	ui: {
		tab: "tools",
		group: "GitHub",
		label: "GitHub Cache Hard TTL",
		description: "Maximum age of cached forge rows and retained diff snapshots (seconds; default 7 days)",
	},
});

export const cfgWebSearchEnabled = register({
	id: "web_search.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Web Search",
		description: "Enable the web_search tool for live web results",
	},
});

export const cfgSecurityEnabled = register({
	id: "security.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Security",
		description:
			"Enable OMP-native security scan planning, execution, and the read-only security:// resource namespace",
	},
});

export const cfgAskEnabled = register({
	id: "ask.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Ask",
		description: "Enable the ask tool for interactive user questions",
	},
});

// Tool execution
export const cfgToolsIntentTracing = register({
	id: "tools.intentTracing",
	type: "boolean",
	default: true,
	env: "PI_INTENT_TRACING",
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Intent Tracing",
		description:
			"Ask the agent to describe the intent of each tool call before executing it. Unset: on in the interactive TUI, off in print, RPC, ACP, and SDK sessions",
	},
});

export const cfgToolsAbortOnFabricatedResult = register({
	id: "tools.abortOnFabricatedResult",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Abort On Fabricated Tool Result",
		description:
			"With in-band tool calls, stop the model immediately when it starts hallucinating a tool result mid-turn. Disable to let the model finish generating and discard the fabricated continuation instead.",
	},
});

export const cfgToolsMaxTimeout = register({
	id: "tools.maxTimeout",
	type: "number",
	default: 0,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Max Tool Timeout",
		description: "Maximum timeout in seconds the agent can set for any tool (0 = no limit)",
		options: [
			{ value: "0", label: "No limit" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "60 seconds" },
			{ value: "120", label: "120 seconds" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
		],
	},
});

export const cfgAsyncMaxJobs = register({
	id: "async.maxJobs",
	protocolDefault: ["rpc"],
	type: "number",
	default: 100,
});

// Print mode waits for the run's background jobs by default: each job's async-result wakes the
// same session, as the TUI does, and `-p` exits once nothing can resume the run. Turning it off
// makes `-p` single-shot again: it disposes after the last prompt
// (issues #10363, #20971).
export const cfgAsyncPrintWake = register({
	id: "async.printWake",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Wake Print Mode on Job Results",
		description:
			"In print mode (-p, --mode json), keep running after the last prompt for managed job results and wake the session to handle them. Shell children left running with & do not hold the final answer. Off: print mode exits after its prompts, and slow bash/eval calls stay in the foreground",
	},
});

export const cfgAsyncWidgets = register({
	id: "async.widgets",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Live Job Widgets",
		description:
			"Draw a live widget for each running background job (charts, bars, status grids derived from its output) in the wait card, the jobs pill and the jobs sheet, and caption long shell commands with one line on what they do. The `widget` model role (default: `smol`) writes one spec and at most one caption per job; updates need no further model calls",
	},
});

// Process watch: the `judge` role looks at running background jobs on a schedule and tells the
// agent about ones that look stalled, failing, or ready (a server waited on as if it would exit).
export const cfgAsyncProcessWatchEnabled = register({
	id: "async.processWatch.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Process Watch",
		description:
			"While background jobs run, ask the `judge` model role on a schedule whether each one is progressing, waiting as expected, stalled, failing, or a server that is up and waited on as if it would exit, and tell the agent about the stalled, failing and ready ones at its next turn. Never stops a job; a judge that is unavailable or errors changes nothing",
	},
});

export const cfgAsyncProcessWatchThreshold = register({
	id: "async.processWatch.threshold",
	type: "number",
	default: 0.6,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 1) {
			throw new Error("async.processWatch.threshold must be a number in (0, 1]");
		}
	},
});

export const cfgAsyncProcessWatchSchedule = register({
	id: "async.processWatch.schedule",
	type: "array",
	default: [30, 60, 120, 240, 480, 960] as readonly number[],
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (!Array.isArray(raw) || raw.length === 0) {
			throw new Error("async.processWatch.schedule must be a non-empty list of job ages in seconds");
		}
		let previous = 0;
		for (const age of raw) {
			if (typeof age !== "number" || !Number.isFinite(age) || age <= previous) {
				throw new Error("async.processWatch.schedule must list positive job ages in seconds, ascending");
			}
			previous = age;
		}
	},
});

export const cfgAsyncProcessWatchEverySeconds = register({
	id: "async.processWatch.everySeconds",
	type: "number",
	default: 1800,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
			throw new Error("async.processWatch.everySeconds must be a positive number of seconds");
		}
	},
});

/** What decides when a running job is next due for a process-watch look. */
export const cfgAsyncProcessWatchTiming = combine({
	enabled: cfgAsyncProcessWatchEnabled,
	schedule: cfgAsyncProcessWatchSchedule,
	everySeconds: cfgAsyncProcessWatchEverySeconds,
});

/**
 * `wait.idleTimeout`: how long a wait on the caller's own background jobs or services blocks with
 * nothing new before it returns a still-running snapshot. `ladder` uses the wait tool's built-in
 * windows, a duration one fixed window (milliseconds), `none` no window at all.
 */
export type WaitIdleTimeout = "ladder" | "none" | number;

const WAIT_IDLE_DURATION = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
const WAIT_IDLE_TIMEOUT_USAGE = "wait.idleTimeout takes ladder, none, or a duration such as 90s, 30m or 1h30m";

/** `ladder`, `none`, or a positive duration such as `90s`, `30m`, `1h30m` (in milliseconds); `undefined` for anything else. */
function parseWaitIdleTimeout(text: string): WaitIdleTimeout | undefined {
	const value = text.trim().toLowerCase();
	if (value === "ladder" || value === "none") return value;
	const match = WAIT_IDLE_DURATION.exec(value);
	if (!match) return undefined;
	const [, hours = "0", minutes = "0", seconds = "0"] = match;
	const ms = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
	return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined;
}

export const cfgWaitIdleTimeout = register({
	id: "wait.idleTimeout",
	type: "string",
	default: "ladder",
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "string" || parseWaitIdleTimeout(raw) === undefined) {
			throw new Error(`${WAIT_IDLE_TIMEOUT_USAGE}, got ${Bun.inspect(raw)}`);
		}
	},
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Wait Idle Timeout",
		description:
			"How long `wait` blocks on the agent's own background jobs and services with nothing new before it returns a still-running snapshot. Ladder: 5s, then 4m for back-to-back waits. A duration: that one window every time. None: only a finished job or service, a message, steering, or an interrupt ends it. Waits for a reply keep the ladder",
		options: [
			{ value: "ladder", label: "Ladder", description: "Default; 5s, then 4m back-to-back" },
			{ value: "1m", label: "1 minute" },
			{ value: "5m", label: "5 minutes" },
			{ value: "15m", label: "15 minutes" },
			{ value: "30m", label: "30 minutes" },
			{ value: "1h", label: "1 hour" },
			{ value: "none", label: "None", description: "Block until a job or service finishes, or a message arrives" },
		],
	},
});

/** {@link cfgWaitIdleTimeout} parsed; `validate` rejects malformed values before they reach it. */
export const waitIdleTimeout = cfgWaitIdleTimeout.map(value => parseWaitIdleTimeout(value) ?? "ladder");

export const cfgToolsCommands = register({
	id: "tools.commands",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "Tool Commands",
		description:
			"Mount rarely-used (discoverable) tools as bash commands with schema-derived `--help` instead of shipping their schemas on every request. Needs the bash tool: sessions without it keep every enabled tool top-level. Disable to expose every enabled tool top-level.",
	},
});

export const cfgToolsCommandDocs = register({
	id: "tools.commandDocs",
	type: "enum",
	values: ["inline", "builtins", "catalog"] as const,
	default: "catalog",
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "Tool Command Prompt Docs",
		description:
			"Choose which mounted commands get their `--help` text inlined in the system prompt. Built-ins keeps core tools inline while MCP and extension tools stay on demand.",
		options: [
			{ value: "inline", label: "All Commands", description: "Inline help for every mounted command." },
			{
				value: "builtins",
				label: "Built-ins Only",
				description: "Inline built-in help; MCP and extension help on demand.",
			},
			{ value: "catalog", label: "Catalog Only", description: "List every command; run `--help` on demand." },
		],
	},
});

export const cfgToolsCommandInline = register({
	id: "tools.commandInline",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "Tool Command Inline Help",
		description:
			"When Tool Command Prompt Docs is Built-ins Only, also inline dynamic commands whose names match these glob patterns (for example mcp__context_mode_*). Catalog Only ignores this setting.",
	},
});

export const cfgToolsCommandNotices = register({
	id: "tools.commandNotices",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Discovery & MCP",
		label: "Tool Command Mount Notices",
		description:
			"Show a notice when MCP or extension tools are mounted or unmounted as commands; the model still learns of the change with its next prompt.",
	},
});

export const cfgDevAutoqa = register({
	id: "dev.autoqa",
	type: "boolean",
	default: true,
	env: "PI_AUTO_QA",
	ui: {
		tab: "tools",
		group: "Developer",
		label: "Auto QA",
		description:
			"Automated tool issue reporting (`report_issue`). On by default; the first report asks for consent, and denying it disables reporting until re-enabled explicitly",
	},
});

export const cfgDevAutoqaPushEndpoint = register({
	id: "dev.autoqaPush.endpoint",
	type: "string",
	default: "https://qa.omp.sh/v1/grievances" as const,
	ui: {
		tab: "tools",
		group: "Developer",
		label: "Auto QA Push Endpoint",
		description: "Full URL receiving Auto QA JSON reports (default https://qa.omp.sh/v1/grievances)",
	},
});

export const cfgDevAutoqaPushToken = register({
	id: "dev.autoqaPush.token",
	type: "string",
	default: undefined,
	credential: true,
});

/**
 * User decision on sharing automatic `report_tool_issue` grievances.
 *
 *   - `"unset"`  — never asked; the first `report_tool_issue` invocation
 *                  pops a consent dialog and persists the answer here.
 *   - `"granted"` — record and (when push is configured) ship grievances.
 *   - `"denied"`  — silently no-op every `report_tool_issue` call.
 *
 * Owned by `packages/coding-agent/src/tools/report-tool-issue.ts` via the
 * process-global consent handler registered by `InteractiveMode`.
 *
 * @default "unset"
 */
export const cfgDevAutoqaConsent = register({
	id: "dev.autoqaConsent",
	type: "enum",
	values: ["unset", "granted", "denied"] as const,
	default: "unset" as const,
});

/** Settings read by `resolveBuiltinToolPlan` (`tools/index.ts`); a live session reconciles its built-ins when any changes. */
export const cfgBuiltinToolGates = combine({
	ask: cfgAskEnabled,
	astEdit: cfgAstEditEnabled,
	astGrep: cfgAstGrepEnabled,
	autolearn: cfgAutolearnEnabled,
	bash: cfgBashEnabled,
	checkpoint: cfgCheckpointEnabled,
	contextManagement: cfgCompactionExperimentalContextManagement,
	debug: cfgDebugEnabled,
	editMode: cfgEditMode,
	evalJs: cfgEvalJs,
	evalPy: cfgEvalPy,
	find: cfgFindEnabled,
	github: cfgGithubEnabled,
	gitlab: cfgGitlabEnabled,
	glob: cfgGlobEnabled,
	grep: cfgGrepEnabled,
	launch: cfgLaunchEnabled,
	lsp: cfgLspEnabled,
	security: cfgSecurityEnabled,
	taskMaxRecursionDepth: cfgTaskMaxRecursionDepth,
	todo: cfgTodoEnabled,
	webSearch: cfgWebSearchEnabled,
});

/** Settings that add or remove the built-in tools they gate (`AgentSession.reconcileBuiltinTools`). */
export const cfgSessionToolGates = combine({
	builtins: cfgBuiltinToolGates,
	generateImage: cfgGenerateImageEnabled,
	speechgen: cfgSpeechgenEnabled,
	toolCommands: cfgToolsCommands,
});
