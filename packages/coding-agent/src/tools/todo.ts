import {
	type TodoStatus,
	type TodoOperation,
	type TodoItem,
	type TodoPhase,
	type TodoCompletionTransition,
	type TodoToolDetails,
	todoTaskTargets,
} from "./details/todo";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";

import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { earlierCalls, everyCall, type FileTouchingTool } from "./earlier-calls";

import todoDescription from "../prompts/tools/todo.md" with { type: "text" };
import type { ToolSession } from "../sdk";
import type { SessionEntry } from "../session/session-entries";

import { normalizePathLikeInput, resolveToCwd } from "./path-utils";

/** Whether an unknown value is a persisted todo phase. */
export function isTodoPhase(value: unknown): value is TodoPhase {
	if (!isRecord(value) || typeof value.name !== "string" || !Array.isArray(value.tasks)) return false;
	return value.tasks.every(
		task =>
			isRecord(task) &&
			typeof task.content === "string" &&
			(task.status === "pending" ||
				task.status === "in_progress" ||
				task.status === "completed" ||
				task.status === "abandoned"),
	);
}

/**
 * Phases a successful, state-changing `todo` result committed, or undefined
 * for errors and pure `view` reads. A direct call lands these on the branch
 * through its own toolResult entry; a caller that produces no `todo`
 * toolResult (the eval bridge) must persist them itself or the next branch
 * rehydration (resume, rewind, fork, /btw) silently reverts the change.
 */
export function committedTodoPhases(result: AgentToolResult): TodoPhase[] | undefined {
	if (result.isError || !isRecord(result.details)) return undefined;
	const { op, phases } = result.details;
	if (op === "view" || !Array.isArray(phases) || !phases.every(isTodoPhase)) return undefined;
	return phases;
}

// =============================================================================
// Schema
// =============================================================================

const TodoOp = type('"init" | "start" | "done" | "rm" | "drop" | "append" | "view"');

const InitListEntry = type({
	phase: type("string"),
	items: type("string").array().atLeastLength(1),
});

const todoSchema = type({
	op: TodoOp,
	"list?": InitListEntry.array(),
	"task?": type("string | string[]"),
	"phase?": type("string"),
	// No `atLeastLength(1)` here: `items` is only meaningful for `init`/`append`,
	// and both enforce non-empty with op-specific errors. A stray `items: []` on
	// an op that ignores it (e.g. `view`) must not be a hard schema rejection.
	"items?": type("string").array(),
	"quiet?": type("boolean"),
});

type TodoParams = TodoSchema;
type TodoSchema = typeof todoSchema.infer;
/** A single todo op entry (the params object itself). */
type TodoOpEntryValue = TodoParams;

// =============================================================================
// State helpers
// =============================================================================

function findTaskByContent(phases: TodoPhase[], content: string): { task: TodoItem; phase: TodoPhase } | undefined {
	for (const phase of phases) {
		const task = phase.tasks.find(t => t.content === content);
		if (task) return { task, phase };
	}
	return undefined;
}

function findPhaseByName(phases: TodoPhase[], name: string): TodoPhase | undefined {
	return phases.find(phase => phase.name === name);
}

function cloneTask(task: TodoItem): TodoItem {
	return { content: task.content, status: task.status };
}

function clonePhases(phases: TodoPhase[]): TodoPhase[] {
	return phases.map(phase => ({ name: phase.name, tasks: phase.tasks.map(cloneTask) }));
}

function todoTransitionKey(phase: string, content: string): string {
	return `${phase}\u0000${content}`;
}

function getCompletionTransitions(previous: TodoPhase[], updated: TodoPhase[]): TodoCompletionTransition[] {
	const previousStatuses = new Map<string, TodoStatus>();
	for (const phase of previous) {
		for (const task of phase.tasks) {
			previousStatuses.set(todoTransitionKey(phase.name, task.content), task.status);
		}
	}

	const transitions: TodoCompletionTransition[] = [];
	for (const phase of updated) {
		for (const task of phase.tasks) {
			if (task.status !== "completed") continue;
			const previousStatus = previousStatuses.get(todoTransitionKey(phase.name, task.content));
			if (previousStatus && previousStatus !== "completed") {
				transitions.push({ phase: phase.name, content: task.content });
			}
		}
	}
	return transitions;
}

function normalizeInProgressTask(phases: TodoPhase[]): void {
	const orderedTasks = phases.flatMap(phase => phase.tasks);
	if (orderedTasks.length === 0) return;

	const inProgressTasks = orderedTasks.filter(task => task.status === "in_progress");
	if (inProgressTasks.length > 1) {
		for (const task of inProgressTasks.slice(1)) {
			task.status = "pending";
		}
	}

	if (inProgressTasks.length > 0) return;

	const firstPendingTask = orderedTasks.find(task => task.status === "pending");
	if (firstPendingTask) firstPendingTask.status = "in_progress";
}

/** Return the active todo task, preferring an in-progress item over the first pending item. */
export function nextActionableTask(phases: readonly TodoPhase[]): TodoItem | undefined {
	let firstPending: TodoItem | undefined;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status === "in_progress") return task;
			if (!firstPending && task.status === "pending") firstPending = task;
		}
	}
	return firstPending;
}

export const USER_TODO_EDIT_CUSTOM_TYPE = "user_todo_edit";

export const TODO_HUD_STATE_CUSTOM_TYPE = "todo_hud_state";

export type TodoHudVisibility = "dismissed" | "revealed";

export interface TodoSnapshotIdentity {
	sourceEntryId: string;
	fingerprint: string;
}

export interface TodoHudStateEntryData extends TodoSnapshotIdentity {
	visibility: TodoHudVisibility;
}

function todoPhasesFingerprint(phases: readonly TodoPhase[]): string {
	return JSON.stringify(
		phases.map(phase => ({
			name: phase.name,
			tasks: phase.tasks.map(task => ({ content: task.content, status: task.status })),
		})),
	);
}

/** Snapshots saved before the `blocked` status was removed read back with those tasks `pending`. */
function withoutBlocked(phases: TodoPhase[]): TodoPhase[] {
	return phases.map(phase => ({
		name: phase.name,
		tasks: phase.tasks.map(task => {
			const status: string = task.status;
			return status === "blocked" ? { content: task.content, status: "pending" } : task;
		}),
	}));
}

function canonicalTodoPhases(entry: SessionEntry): TodoPhase[] | undefined {
	if (entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
		const phases = (entry.data as { phases?: unknown } | undefined)?.phases;
		return Array.isArray(phases) ? withoutBlocked(phases as TodoPhase[]) : undefined;
	}
	if (entry.type !== "message") return undefined;
	const message = entry.message as {
		role?: string;
		toolName?: string;
		details?: { op?: unknown; phases?: unknown };
		isError?: boolean;
	};
	if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError) return undefined;
	if (message.details?.op === "view") return undefined;
	const phases = message.details?.phases;
	return Array.isArray(phases) ? withoutBlocked(phases as TodoPhase[]) : undefined;
}

/** Identify the latest durable canonical todo snapshot on the active branch. */
export function getLatestTodoSnapshotIdentity(entries: SessionEntry[]): TodoSnapshotIdentity | undefined {
	let latest: TodoPhase[] | undefined;
	let sourceEntryId: string | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const phases = canonicalTodoPhases(entries[i]);
		if (phases) {
			latest = phases;
			sourceEntryId = entries[i].id;
			break;
		}
	}
	if (!latest || !sourceEntryId) return undefined;
	return { sourceEntryId, fingerprint: todoPhasesFingerprint(latest) };
}

/** Return the persisted HUD choice only when it targets the current canonical snapshot exactly. */
export function getTodoHudVisibility(
	entries: SessionEntry[],
	phases: readonly TodoPhase[],
): TodoHudVisibility | undefined {
	const snapshot = getLatestTodoSnapshotIdentity(entries);
	if (!snapshot || snapshot.fingerprint !== todoPhasesFingerprint(phases)) return undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== TODO_HUD_STATE_CUSTOM_TYPE) continue;
		const data = entry.data as Partial<TodoHudStateEntryData> | undefined;
		if (
			data?.sourceEntryId === snapshot.sourceEntryId &&
			data.fingerprint === snapshot.fingerprint &&
			(data.visibility === "dismissed" || data.visibility === "revealed")
		) {
			return data.visibility;
		}
	}
	return undefined;
}

/** Build persisted HUD metadata only for phases matching the latest durable canonical snapshot. */
export function createTodoHudStateData(
	entries: SessionEntry[],
	phases: readonly TodoPhase[],
	visibility: TodoHudVisibility,
): TodoHudStateEntryData | undefined {
	const snapshot = getLatestTodoSnapshotIdentity(entries);
	if (!snapshot || snapshot.fingerprint !== todoPhasesFingerprint(phases)) return undefined;
	return { ...snapshot, visibility };
}

export function getLatestTodoPhasesFromEntries(entries: SessionEntry[]): TodoPhase[] {
	for (let i = entries.length - 1; i >= 0; i--) {
		const phases = canonicalTodoPhases(entries[i]);
		if (phases) return clonePhases(phases);
	}
	return [];
}

/** Max open-task labels quoted in a not-found hint; keeps repeated misses cheap. */
const NOT_FOUND_LABEL_LIMIT = 5;

/**
 * One hint per failed lookup batch: says `task` takes exact task text (never an
 * index or ID) and quotes the first few open labels so the model can retry
 * without a `view` round trip.
 */
function taskNotFoundHint(phases: TodoPhase[], missing: readonly string[]): string {
	let total = 0;
	const open: string[] = [];
	for (const phase of phases) {
		for (const task of phase.tasks) {
			total++;
			if (task.status === "pending" || task.status === "in_progress") open.push(task.content);
		}
	}
	if (total === 0) return "The todo list is empty — was it replaced or not yet created?";
	const byIndexOrId = missing.some(content => /^(?:task-)?\d+$/.test(content));
	const lead = byIndexOrId
		? "Tasks are referenced by their exact text, not by index or ID (task-1)."
		: "`task` must be a task's exact text.";
	if (open.length === 0) return `${lead} No open tasks remain; use view to list all tasks.`;
	const shown = open
		.slice(0, NOT_FOUND_LABEL_LIMIT)
		.map(content => JSON.stringify(content))
		.join(", ");
	const more = open.length > NOT_FOUND_LABEL_LIMIT ? ` (+${open.length - NOT_FOUND_LABEL_LIMIT} more; use view)` : "";
	return `${lead} Open tasks: ${shown}${more}`;
}

function resolveTaskOrError(
	phases: TodoPhase[],
	content: string | undefined,
	errors: string[],
): { task: TodoItem; phase: TodoPhase } | undefined {
	return resolveTasksOrError(phases, content ? [content] : [], errors)[0];
}

/** Resolve every targeted task, recording one error per missing content. */
function resolveTasksOrError(
	phases: TodoPhase[],
	contents: string[],
	errors: string[],
): { task: TodoItem; phase: TodoPhase }[] {
	if (contents.length === 0) {
		errors.push("Missing task content");
		return [];
	}
	const hits: { task: TodoItem; phase: TodoPhase }[] = [];
	const missing: string[] = [];
	for (const content of contents) {
		const hit = findTaskByContent(phases, content);
		if (hit) {
			hits.push(hit);
		} else {
			missing.push(content);
			errors.push(`Task "${content}" not found`);
		}
	}
	if (missing.length > 0) errors.push(taskNotFoundHint(phases, missing));
	return hits;
}

function resolvePhaseOrError(phases: TodoPhase[], name: string | undefined, errors: string[]): TodoPhase | undefined {
	if (!name) {
		errors.push("Missing phase name");
		return undefined;
	}
	const phase = findPhaseByName(phases, name);
	if (!phase) errors.push(`Phase "${name}" not found`);
	return phase;
}

/** The tasks `done`/`drop`/`rm` name: `task`, else `items` (the list models pass alongside), as contents. */
function namedTaskContents(phases: TodoPhase[], entry: TodoOpEntryValue): string[] {
	const contents = todoTaskTargets(phases, entry.task);
	return contents.length > 0 ? contents : (entry.items ?? []);
}

function getTaskTargets(phases: TodoPhase[], entry: TodoOpEntryValue, errors: string[]): TodoItem[] {
	const contents = namedTaskContents(phases, entry);
	if (contents.length > 0) return resolveTasksOrError(phases, contents, errors).map(hit => hit.task);
	if (entry.phase) {
		const phase = resolvePhaseOrError(phases, entry.phase, errors);
		return phase ? [...phase.tasks] : [];
	}
	errors.push(`${entry.op} needs a task, items or a phase`);
	return [];
}

/**
 * Whether a task entry is a JSON object/array rather than task text. The
 * argument repair layer stringifies non-string entries of a string array (a
 * phase object passed in `items`), so by the time they reach the tool they are
 * JSON text; storing that as a task label makes the task unaddressable.
 */
function isEncodedContainer(content: string): boolean {
	const trimmed = content.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return typeof parsed === "object" && parsed !== null;
	} catch {
		return false;
	}
}

/** Reject task entries that are not plain text, naming the op's accepted shape; returns whether any were found. */
function rejectNonTextTasks(items: readonly string[], shapeHint: string, errors: string[]): boolean {
	let rejected = false;
	for (const content of items) {
		if (!isEncodedContainer(content)) continue;
		const preview = content.length > 80 ? `${content.slice(0, 80)}…` : content;
		errors.push(`Task entries must be plain strings, got ${preview}; ${shapeHint}`);
		rejected = true;
	}
	return rejected;
}

const INIT_SHAPE_HINT =
	'init wants list: [{"phase": "Name", "items": ["task", ...]}] or flat items: ["task", ...] (JSON arrays, not strings)';

const APPEND_SHAPE_HINT = 'append wants items: ["task", ...] and optional phase: "Name" (one phase per call)';

const TODO_FIELDS = new Set(["op", "list", "task", "phase", "items", "quiet"]);

/** Default phase name for flat `init` and `append` to an empty list; imported foreign plans land in it too. */
export const DEFAULT_INIT_PHASE = "Tasks";

function initPhases(entry: TodoOpEntryValue, errors: string[]): TodoPhase[] {
	// Models routinely flatten the single-phase init into `{op:"init", items:[...]}`
	// (optionally with a bare `phase`) instead of the canonical
	// `list: [{phase, items}]`. Accept that shape by synthesizing a one-phase list
	// so a common, recoverable mistake isn't a hard error. Models also fill unused
	// params with `[]`, so an empty `list` must not shadow non-empty `items`.
	const flat = entry.items && entry.items.length > 0 ? [{ phase: entry.phase, items: entry.items }] : undefined;
	const list = entry.list?.length ? entry.list : (flat ?? entry.list);
	if (!list) {
		errors.push(`Missing list for init operation; ${INIT_SHAPE_HINT}`);
		return [];
	}
	// An empty phase name cannot be explicitly targeted, so it gets the default.
	// Duplicate phase names / task contents would be permanently unaddressable
	// too (every targeting op resolves the first match), so reject them up front.
	const phases: TodoPhase[] = [];
	const seenPhases = new Set<string>();
	const seenTasks = new Set<string>();
	for (const listEntry of list) {
		if (rejectNonTextTasks(listEntry.items, INIT_SHAPE_HINT, errors)) continue;
		const name = listEntry.phase || DEFAULT_INIT_PHASE;
		if (seenPhases.has(name)) {
			errors.push(`Duplicate phase "${name}" in init list`);
		}
		seenPhases.add(name);
		const tasks: TodoItem[] = [];
		for (const content of listEntry.items) {
			if (seenTasks.has(content)) {
				errors.push(`Duplicate task "${content}" in init list`);
			}
			seenTasks.add(content);
			tasks.push({ content, status: "pending" });
		}
		phases.push({ name, tasks });
	}
	return phases;
}

function appendItems(phases: TodoPhase[], entry: TodoOpEntryValue, errors: string[]): TodoPhase[] {
	if (!entry.items || entry.items.length === 0) {
		errors.push("Missing items for append operation");
		return phases;
	}
	if (rejectNonTextTasks(entry.items, APPEND_SHAPE_HINT, errors)) return phases;

	// Validate the whole batch before mutating so a failing op reports every
	// duplicate and leaves nothing half-applied.
	const seen = new Set<string>();
	let hasDuplicate = false;
	for (const content of entry.items) {
		if (seen.has(content) || findTaskByContent(phases, content)) {
			errors.push(`Task "${content}" already exists`);
			hasDuplicate = true;
		}
		seen.add(content);
	}
	if (hasDuplicate) return phases;

	// A blank `phase` is how schema-filling models spell "omitted"; both pick the default phase.
	const requested = entry.phase?.trim() ? entry.phase : undefined;
	const active = requested === undefined ? nextActionableTask(phases) : undefined;
	const name =
		requested ??
		(active ? phases.find(phase => phase.tasks.includes(active))?.name : phases.at(-1)?.name) ??
		DEFAULT_INIT_PHASE;
	let phase = findPhaseByName(phases, name);
	if (!phase) {
		phase = { name, tasks: [] };
		phases.push(phase);
	}

	for (const content of entry.items) {
		phase.tasks.push({ content, status: "pending" });
	}
	return phases;
}

function removeTasks(phases: TodoPhase[], entry: TodoOpEntryValue, errors: string[]): TodoPhase[] {
	const contents = namedTaskContents(phases, entry);
	if (contents.length > 0) {
		for (const hit of resolveTasksOrError(phases, contents, errors)) {
			hit.phase.tasks = hit.phase.tasks.filter(candidate => candidate !== hit.task);
		}
		return phases;
	}
	if (entry.phase) {
		const phase = resolvePhaseOrError(phases, entry.phase, errors);
		if (!phase) return phases;
		phase.tasks = [];
		return phases;
	}
	errors.push("rm needs a task, items or a phase");
	return phases;
}

function applyEntry(phases: TodoPhase[], entry: TodoOpEntryValue, errors: string[]): TodoPhase[] {
	switch (entry.op) {
		case "init":
			return initPhases(entry, errors);
		case "start": {
			const contents = todoTaskTargets(phases, entry.task);
			if (contents.length > 1) {
				errors.push("start takes a single task: only one task can be in progress");
				return phases;
			}
			const hit = resolveTaskOrError(phases, contents[0], errors);
			if (!hit) return phases;
			for (const phase of phases) {
				for (const candidate of phase.tasks) {
					if (candidate.status === "in_progress" && candidate !== hit.task) {
						candidate.status = "pending";
					}
				}
			}
			hit.task.status = "in_progress";
			return phases;
		}
		case "done": {
			for (const task of getTaskTargets(phases, entry, errors)) {
				task.status = "completed";
			}
			return phases;
		}
		case "drop": {
			for (const task of getTaskTargets(phases, entry, errors)) {
				task.status = "abandoned";
			}
			return phases;
		}
		case "rm":
			return removeTasks(phases, entry, errors);
		case "append":
			return appendItems(phases, entry, errors);
		case "view":
			return phases;
	}
}

/**
 * Infer a missing `op` from the raw argument shape. Only unambiguous shapes
 * are inferred:
 * - `list` → `init` (list is init-only)
 * - `items` + `phase` → `append` (lazily creates the phase, so the result
 *   matches a single-phase init when nothing exists yet)
 * - bare `items` with no existing todos → `init` (nothing to overwrite)
 * Targeting args alone (`task`/`phase`) map to several ops and stay an error.
 */
function inferTodoOp(args: Record<string, unknown>, hasExistingPhases: boolean): TodoOperation | undefined {
	if (Array.isArray(args.list) && args.list.length > 0) return "init";
	if (Array.isArray(args.items) && args.items.length > 0) {
		if (typeof args.phase === "string" && args.phase) return "append";
		if (!hasExistingPhases) return "init";
	}
	return undefined;
}

const MAX_ENCODED_OP_DEPTH = 3;

/**
 * Models occasionally JSON-encode the whole operation into `op`
 * (`{op: "{\"op\":\"init\",\"list\":[...]}"}`) instead of sending its fields at
 * the top level. Unwrap that object so validation sees the shape they meant.
 */
function unwrapEncodedOp(raw: unknown): unknown {
	let args = raw;
	for (let depth = 0; depth < MAX_ENCODED_OP_DEPTH; depth++) {
		if (!isRecord(args) || typeof args.op !== "string") break;
		const trimmed = args.op.trim();
		if (!trimmed.startsWith("{")) break;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			break;
		}
		if (!isRecord(parsed)) break;
		const { op: _encoded, ...outer } = args;
		args = { ...outer, ...parsed };
	}
	return args;
}

/**
 * Validate execute-time arguments, repairing shapes models routinely send: an
 * omitted `op` alongside an unambiguous payload (`{list:[...]}`), or the whole
 * operation JSON-encoded into `op`. The tool sets `lenientArgValidation`, so
 * the agent loop hands `execute()` the raw arguments when schema validation
 * fails. Anything else returns the schema error text for a normal model retry.
 */
function resolveTodoParams(raw: unknown, hasExistingPhases: boolean): TodoOpEntryValue | string {
	const args = unwrapEncodedOp(raw);
	// Undeclared keys are otherwise dropped silently, so `{op:"init", tasks:[...]}`
	// would fail as "missing list" without telling the model which key was wrong.
	if (isRecord(args) && (args.op === "init" || args.op === "append")) {
		const unknown = Object.keys(args).filter(key => !TODO_FIELDS.has(key));
		if (unknown.length > 0) {
			const names = unknown.map(key => `"${key}"`).join(", ");
			return `Invalid todo arguments: unknown field ${names}; ${args.op === "init" ? INIT_SHAPE_HINT : APPEND_SHAPE_HINT}`;
		}
		// `list` is init-only: ignoring it would drop its tasks. An empty one is a filled-in unused param.
		if (args.op === "append" && Array.isArray(args.list) && args.list.length > 0) {
			return `Invalid todo arguments: list is only for init; ${APPEND_SHAPE_HINT}`;
		}
	}
	const direct = todoSchema(args);
	if (!(direct instanceof type.errors)) return direct;
	if (isRecord(args) && args.op === undefined) {
		const inferred = inferTodoOp(args, hasExistingPhases);
		if (inferred) {
			const repaired = todoSchema({ ...args, op: inferred });
			if (!(repaired instanceof type.errors)) return repaired;
		}
	}
	return `Invalid todo arguments: ${direct.summary}`;
}

function applyParams(phases: TodoPhase[], params: TodoOpEntryValue): { phases: TodoPhase[]; errors: string[] } {
	const errors: string[] = [];
	const next = applyEntry(phases, params, errors);
	normalizeInProgressTask(next);
	return { phases: next, errors };
}

/** Apply an array of `todo`-style ops to existing phases. Used by /todo slash command. */
export function applyOpsToPhases(
	currentPhases: TodoPhase[],
	ops: TodoOpEntryValue[],
): { phases: TodoPhase[]; errors: string[] } {
	const errors: string[] = [];
	let next = clonePhases(currentPhases);
	for (const op of ops) {
		next = applyEntry(next, op, errors);
	}
	normalizeInProgressTask(next);
	return { phases: next, errors };
}

// =============================================================================
// Markdown round-trip
// =============================================================================

const STATUS_TO_MARKER: Record<TodoStatus, string> = {
	pending: " ",
	in_progress: "/",
	completed: "x",
	abandoned: "-",
};

const TODO_CONTINUATION_INDENT = "  ";

export function resolveTodoMarkdownPath(input: string, cwd: string): string {
	const raw = normalizePathLikeInput(input) || "TODO.md";
	return resolveToCwd(raw, cwd);
}

/** Render todo phases as a Markdown checklist suitable for editing/copying. */
export function phasesToMarkdown(phases: TodoPhase[]): string {
	if (phases.length === 0) return "# Todos\n";
	const out: string[] = [];
	for (let i = 0; i < phases.length; i++) {
		if (i > 0) out.push("");
		out.push(`# ${phases[i].name}`);
		for (const task of phases[i].tasks) {
			const [firstLine, ...continuations] = task.content.split("\n");
			out.push(`- [${STATUS_TO_MARKER[task.status]}] ${firstLine}`);
			for (const line of continuations) {
				// Escape heading/list prefixes and mark blank lines that belong to the task.
				const escaped = line.replace(/^(\s*)(?=[#*+\\-]|$)/, "$1\\");
				out.push(`${TODO_CONTINUATION_INDENT}${escaped}`);
			}
		}
	}
	return `${out.join("\n")}\n`;
}

const MARKER_TO_STATUS: Record<string, TodoStatus> = {
	" ": "pending",
	"": "pending",
	x: "completed",
	X: "completed",
	"/": "in_progress",
	">": "in_progress",
	"-": "abandoned",
	"~": "abandoned",
};

const TODO_HEADING_PATTERN = /^#{1,6}\s+(.+?)\s*$/;
// Some editors and Markdown serializers escape the checkbox brackets.
const TODO_CHECKBOX_PATTERN = /^[-*+]\s*\\?\[(.?)\\?\](?:\s(.*))?$/s;

/** Parse a Markdown checklist back into todo phases. */
export function markdownToPhases(md: string): { phases: TodoPhase[]; errors: string[] } {
	const errors: string[] = [];
	const phases: TodoPhase[] = [];
	let currentPhase: TodoPhase | undefined;

	const lines = md.split(/\r?\n/);
	for (let lineNum = 0; lineNum < lines.length; lineNum++) {
		const raw = lines[lineNum];

		const trimmed = raw.trim();
		if (!trimmed) continue;

		const headingMatch = TODO_HEADING_PATTERN.exec(trimmed);
		if (headingMatch) {
			currentPhase = { name: headingMatch[1].trim(), tasks: [] };
			phases.push(currentPhase);
			continue;
		}

		const taskMatch = TODO_CHECKBOX_PATTERN.exec(raw.trimStart());
		const taskLine = lineNum + 1;
		if (!taskMatch) {
			errors.push(`Line ${taskLine}: unrecognized syntax "${trimmed}"`);
			continue;
		}

		const contentLines = [taskMatch[2] ?? ""];
		while (lines[lineNum + 1]?.startsWith(TODO_CONTINUATION_INDENT)) {
			const line = lines[lineNum + 1].slice(TODO_CONTINUATION_INDENT.length);
			// Preserve blank separators and indented headings and checkboxes.
			const trimmedLine = line.trim();
			if (!trimmedLine || TODO_HEADING_PATTERN.test(trimmedLine) || TODO_CHECKBOX_PATTERN.test(trimmedLine)) break;
			contentLines.push(line.replace(/^(\s*)\\(?=[#*+\\-]|$)/, "$1"));
			lineNum++;
		}
		const content = contentLines.length === 1 ? contentLines[0].trim() : contentLines.join("\n");
		if (!content) {
			errors.push(`Line ${taskLine}: unrecognized syntax "${trimmed}"`);
			continue;
		}
		if (!currentPhase) {
			currentPhase = { name: "Todos", tasks: [] };
			phases.push(currentPhase);
		}
		const marker = taskMatch[1];
		const status = MARKER_TO_STATUS[marker];
		if (!status) {
			errors.push(`Line ${taskLine}: unknown status marker "[${marker}]" (use [ ], [x], [/], [-])`);
			continue;
		}
		currentPhase.tasks.push({ content, status });
	}

	normalizeInProgressTask(phases);
	return { phases, errors };
}

/** The model-facing summary of a todo list (remaining items, then progress); imported foreign plans reuse it. */
export function formatTodoSummary(phases: TodoPhase[], errors: string[], readOnly = false): string {
	const tasks = phases.flatMap(phase => phase.tasks);
	if (tasks.length === 0) {
		if (errors.length > 0) return `Errors: ${errors.join("; ")}`;
		return readOnly ? "Todo list is empty." : "Todo list cleared.";
	}

	const remainingByPhase = phases
		.map(phase => ({
			name: phase.name,
			tasks: phase.tasks.filter(task => task.status === "pending" || task.status === "in_progress"),
		}))
		.filter(phase => phase.tasks.length > 0);
	const remainingTasks = remainingByPhase.flatMap(phase => phase.tasks.map(task => ({ ...task, phase: phase.name })));

	// The active phase holds the in-progress task (`start` can pick one in any phase); without one, the earliest
	// phase with open work.
	let currentIdx = phases.findIndex(phase => phase.tasks.some(task => task.status === "in_progress"));
	if (currentIdx === -1) {
		currentIdx = phases.findIndex(phase => phase.tasks.some(task => task.status === "pending"));
	}
	if (currentIdx === -1) currentIdx = phases.length - 1;
	const current = phases[currentIdx];
	const done = current.tasks.filter(task => task.status === "completed" || task.status === "abandoned").length;

	const lines: string[] = [];
	if (errors.length > 0) lines.push(`Errors: ${errors.join("; ")}`);
	if (remainingTasks.length === 0) {
		lines.push("Remaining items: none.");
	} else {
		lines.push(`Remaining items (${remainingTasks.length}):`);
		for (const task of remainingTasks) {
			lines.push(`  - ${task.content} [${task.status}] (${task.phase})`);
		}
	}
	// Closed = completed + abandoned, mirroring the per-phase `done` count.
	const closedAll = tasks.filter(task => task.status === "completed" || task.status === "abandoned").length;
	// The in-progress pointer can sit in a phase whose successors already have
	// completed tasks. Detect that "worked ahead" case to explain the
	// otherwise-surprising backward pointer instead of letting it read as a
	// completed task reverting to pending.
	const workedAhead = phases.some(
		(phase, idx) =>
			idx > currentIdx && phase.tasks.some(task => task.status === "completed" || task.status === "abandoned"),
	);
	lines.push(`Overall: ${closedAll}/${tasks.length} done, ${remainingTasks.length} open.`);
	lines.push(
		`Active phase ${currentIdx + 1}/${phases.length} "${current.name}" (${done}/${current.tasks.length})${
			workedAhead
				? " — the in-progress pointer auto-advances to the earliest open task on each completion, so it can sit behind out-of-order work (nothing was un-completed)."
				: "."
		}`,
	);
	for (const phase of phases) {
		lines.push(`  ${phase.name}:`);
		for (const task of phase.tasks) {
			const checkbox = task.status === "completed" ? "[X]" : "[ ]";
			const tag = task.status === "in_progress" ? " (in progress)" : task.status === "abandoned" ? " (dropped)" : "";
			lines.push(`    - ${checkbox} ${task.content}${tag}`);
		}
	}
	return lines.join("\n");
}

/**
 * Quiet mutation result: the tasks whose phase or status changed (or that were removed), then the same
 * `Overall` counter as `formatTodoSummary`. The full list is still available through `view`.
 */
function formatQuietSummary(previous: TodoPhase[], updated: TodoPhase[]): string {
	const key = (phase: string, content: string) => `${phase}\u0000${content}`;
	// Statuses of every not-yet-matched previous copy: identical tasks in one phase share a key.
	const before = new Map<string, TodoStatus[]>();
	for (const phase of previous) {
		for (const task of phase.tasks) {
			const taskKey = key(phase.name, task.content);
			const statuses = before.get(taskKey);
			if (statuses) statuses.push(task.status);
			else before.set(taskKey, [task.status]);
		}
	}
	const consume = (taskKey: string, status: TodoStatus): boolean => {
		const statuses = before.get(taskKey);
		const index = statuses?.indexOf(status) ?? -1;
		if (index !== -1) statuses?.splice(index, 1);
		return index !== -1;
	};
	// Unchanged copies claim their previous status first, so a changed copy cannot take it.
	const changed: [taskKey: string, line: string][] = [];
	for (const phase of updated) {
		for (const task of phase.tasks) {
			const taskKey = key(phase.name, task.content);
			if (!consume(taskKey, task.status))
				changed.push([taskKey, `  - ${task.content} [${task.status}] (${phase.name})`]);
		}
	}
	const lines: string[] = [];
	for (const [taskKey, line] of changed) {
		lines.push(line);
		before.get(taskKey)?.shift();
	}
	for (const phase of previous) {
		for (const task of phase.tasks) {
			if (consume(key(phase.name, task.content), task.status)) {
				lines.push(`  - removed: ${task.content} (${phase.name})`);
			}
		}
	}
	const tasks = updated.flatMap(phase => phase.tasks);
	const closed = tasks.filter(task => task.status === "completed" || task.status === "abandoned").length;
	lines.push(`Overall: ${closed}/${tasks.length} done, ${tasks.length - closed} open.`);
	return lines.join("\n");
}

// =============================================================================
// Tool Class
// =============================================================================

export class TodoTool implements AgentTool<typeof todoSchema, TodoToolDetails>, FileTouchingTool {
	readonly name = "todo";
	readonly approval = "read" as const;
	/** Touches no file: later edits and reads need not wait for it. */
	touchedFiles(): readonly string[] {
		return [];
	}
	readonly label = "Todo";
	readonly summary = "Write a structured todo list to track progress within a session";
	readonly description: string;
	readonly parameters = todoSchema;
	readonly strict = true;
	// Raw args reach execute() on schema failure; resolveTodoParams re-validates
	// and repairs the one recoverable shape (missing `op`, unambiguous payload).
	readonly lenientArgValidation = true;

	readonly loadMode = "discoverable";
	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(todoDescription);
	}

	async execute(
		_toolCallId: string,
		params: TodoParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<TodoToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<TodoToolDetails>> {
		// After every earlier call of the batch: each todo call rewrites the list the one before it left, and a
		// backend's `apply` sees the work the calls before it did (a `done` after the command that finished it).
		// It touches no file, so only later calls that follow every earlier call wait for it: this holds no other
		// call up.
		const earlier = earlierCalls(context, signal, everyCall);
		if (earlier) await earlier;
		const previousPhases = clonePhases(this.session.getTodoPhases?.() ?? []);
		const storage = this.session.getSessionFile() ? "session" : "memory";
		const resolved = resolveTodoParams(params, previousPhases.length > 0);
		if (typeof resolved === "string") {
			return {
				content: [{ type: "text", text: resolved }],
				details: { phases: previousPhases, storage },
				isError: true,
			};
		}
		const entry = resolved;
		const op = entry.op;
		// Pure-view calls are reads: no normalization, no state write.
		const readOnly = op === "view";
		const { phases: updated, errors } = readOnly
			? { phases: previousPhases, errors: [] as string[] }
			: applyParams(clonePhases(previousPhases), entry);
		let current = previousPhases;
		let uncommitted: TodoToolDetails["uncommitted"];
		if (op !== "view" && errors.length === 0) {
			const commit = () => this.session.setTodoPhases?.(updated);
			const asked = this.session.applyTodoChange?.({ op, previous: previousPhases, next: updated }, commit, signal);
			if (!asked) commit();
			else {
				// A decider that commits does so before returning, so awaiting a plain result adds no delay to the commit.
				const outcome = await asked;
				if (outcome.kind !== "committed") {
					errors.push(outcome.message);
					uncommitted = outcome.kind;
					current = clonePhases(this.session.getTodoPhases?.() ?? []);
				}
			}
		}
		// A batch with any error is discarded wholesale: persisting a
		// half-applied batch makes the natural retry hit "already exists" for
		// the ops that did land. State and rendered summary stay as they are.
		const failed = errors.length > 0;
		const effective = failed ? current : updated;
		const completedTasks = readOnly || failed ? [] : getCompletionTransitions(previousPhases, updated);
		const details: TodoToolDetails = { op, phases: effective, storage };
		if (uncommitted) details.uncommitted = uncommitted;
		if (completedTasks.length > 0) details.completedTasks = completedTasks;

		const summary =
			entry.quiet && !failed && !readOnly
				? formatQuietSummary(previousPhases, effective)
				: formatTodoSummary(effective, errors, readOnly);
		return {
			content: [{ type: "text", text: summary }],
			details,
			isError: errors.length > 0 ? true : undefined,
		};
	}
}
