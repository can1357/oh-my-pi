import type { TaskItem, TaskParams } from "./task-details";

/** A backslash that escapes a structural char — `\"`, `\\`, `\/`, or `\uXXXX`. */
const STRUCTURAL_ESCAPE = /\\(?:["\\/]|u[0-9a-fA-F]{4})/;

/**
 * Whether `value` carries the signature of whole-string double-encoding rather
 * than an incidental escape mention. A lone `\n`/`\t` in an instruction (e.g.
 * "split lines on \n") is far more likely a literal mention than a
 * double-encoded document, so it is left alone; a structural escape (`\"`,
 * `\\`, `\uXXXX`) or two-plus escape sequences indicates a re-escaped payload.
 */
function hasDoubleEncodeSignature(value: string): boolean {
	if (STRUCTURAL_ESCAPE.test(value)) return true;
	let count = 0;
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) === 0x5c /* \ */) {
			count += 1;
			if (count >= 2) return true;
			i += 1; // skip the escaped char so `\\` counts once
		}
	}
	return false;
}

/**
 * Return the once-unescaped string when `value` is uniformly double-encoded
 * JSON (a well-formed JSON string body that decodes to a different string);
 * otherwise return `value` unchanged.
 *
 * The `JSON.parse(\`"${value}"\`)` round-trip is the safety net: it only
 * succeeds when *every* backslash begins a valid JSON escape and no bare
 * double-quote exists — exactly the signature of double-encoding. Genuine
 * prose with a Windows path (`C:\Users`), a regex (`\d+`), an embedded quote,
 * or a real (already-decoded) newline makes the parse throw, so the value is
 * returned untouched.
 */
export function repairDoubleEncodedJsonString(value: string): string {
	// Fast path: no backslash → nothing was escaped → the parse can never differ.
	if (!value.includes("\\")) return value;
	if (!hasDoubleEncodeSignature(value)) return value;
	let decoded: unknown;
	try {
		decoded = JSON.parse(`"${value}"`);
	} catch {
		return value;
	}
	return typeof decoded === "string" && decoded !== value ? decoded : value;
}

/** `schema` is the stale alias whose presence is still refused. */
type TaskFieldKey = keyof TaskParams | keyof TaskItem | "schema";

/**
 * Every field a task call or a `tasks[]` item can carry that something downstream reads.
 *
 * A field missing here survives {@link copyTaskFields} only while the caller happens to store it
 * as an own enumerable property, and nothing observable fails in the meantime: every wire call and
 * every test keeps passing while the internal-caller case the helper exists for is quietly broken.
 * A comment asking the next person to keep a list in step is exactly what did not hold last time,
 * so the types do it: `satisfies` rejects an unknown name, and {@link TASK_FIELD_KEYS_ARE_COMPLETE}
 * rejects a missing one. Both are checked — the first version of that second guard was a bare
 * conditional type, which resolves silently and never fired.
 */
export const TASK_FIELD_KEYS = [
	"name",
	"agent",
	"task",
	"steps",
	"solutionSpace",
	"effort",
	"outputSchema",
	"schemaMode",
	"tools",
	"model",
	"isolated",
	"context",
	"tasks",
	"schema",
] as const satisfies readonly TaskFieldKey[];

/**
 * Fails to compile when a field is added to `TaskParams`/`TaskItem` and not to
 * {@link TASK_FIELD_KEYS}.
 *
 * The constraint is what does the work. A bare conditional type here resolves to its false branch
 * and TypeScript reports nothing, so the guard reads as though it fires and never does; handing
 * the leftover keys to a `T extends never` parameter is what turns a missing name into a `TS2344`.
 */
type AssertNoMissingTaskFieldKey<T extends never> = T;
export type TASK_FIELD_KEYS_ARE_COMPLETE = AssertNoMissingTaskFieldKey<
	Exclude<TaskFieldKey, (typeof TASK_FIELD_KEYS)[number]>
>;

/**
 * Copy a call or an item, applying `changes`, and keep every field it carries however the caller
 * stores it.
 *
 * A spread takes own enumerable properties only. An internal caller bypassing the wire schema may
 * hold a real `model` on a class prototype or as a non-enumerable own property, and a spread drops
 * it: the per-call gate then sees no selector, the spawn runs on the agent's configured model, and
 * the approval prompt — built from the raw arguments — still names the one that was requested.
 * Every copy of a call or an item on the dispatch path goes through here for that reason.
 */
export function copyTaskFields<T extends object>(source: T, changes: Record<string, unknown>): T {
	const reachable = source as unknown as Record<string, unknown>;
	const copy: Record<string, unknown> = { ...reachable };
	for (const name of TASK_FIELD_KEYS) {
		if (!Object.hasOwn(copy, name) && name in reachable) copy[name] = reachable[name];
	}
	return Object.assign(copy, changes) as T;
}

/** Repair each string of a (possibly partial) `steps` list; the same reference when nothing changed. */
function repairSteps(steps: string[] | undefined): string[] | undefined {
	if (!Array.isArray(steps)) return steps;
	let changed = false;
	const repaired = steps.map(step => {
		if (typeof step !== "string") return step;
		const next = repairDoubleEncodedJsonString(step);
		if (next !== step) changed = true;
		return next;
	});
	return changed ? repaired : steps;
}

/** Repair a single (possibly partial) task item's prose fields (`task`, `steps`). */
function repairTaskItem(item: TaskItem): TaskItem {
	if (item === null || typeof item !== "object") return item;
	const task = typeof item.task === "string" ? repairDoubleEncodedJsonString(item.task) : item.task;
	const steps = repairSteps(item.steps);
	if (task === item.task && steps === item.steps) return item;
	return copyTaskFields(item, { task, steps });
}

/** Promote a JSON-string `tasks` payload to an array when it is unambiguously one. */
function parseStringTasks(tasks: string): TaskItem[] | undefined {
	const trimmed = tasks.trim();
	if (trimmed.length < 2 || trimmed[0] !== "[" || trimmed[trimmed.length - 1] !== "]") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	return Array.isArray(parsed) ? (parsed as TaskItem[]) : undefined;
}

/**
 * Repair double-encoded prose in task-tool params (flat `task`/`steps`, shared
 * `context`, and each batch task item's `task`/`steps`), and promote a JSON-string
 * `tasks` payload back to a real array. Returns the same reference when nothing
 * changed so callers can cheaply skip work. Defensive against partially-streamed
 * args (missing/undefined fields, partial task arrays) so it is safe on the render
 * path as well as on execution.
 */
export function repairTaskParams(params: TaskParams): TaskParams {
	if (params === null || typeof params !== "object") return params;

	const task = typeof params.task === "string" ? repairDoubleEncodedJsonString(params.task) : params.task;
	const context = typeof params.context === "string" ? repairDoubleEncodedJsonString(params.context) : params.context;
	const steps = repairSteps(params.steps);

	let tasks: unknown = params.tasks;
	if (typeof tasks === "string") tasks = parseStringTasks(tasks) ?? tasks;
	if (Array.isArray(tasks)) {
		let changed = false;
		const repaired = tasks.map(item => {
			const next = repairTaskItem(item as TaskItem);
			if (next !== item) changed = true;
			return next;
		});
		if (changed) tasks = repaired;
	}
	const finalTasks = tasks as TaskParams["tasks"];

	if (task === params.task && steps === params.steps && context === params.context && finalTasks === params.tasks) {
		return params;
	}
	return copyTaskFields(params, { task, steps, context, tasks: finalTasks });
}
