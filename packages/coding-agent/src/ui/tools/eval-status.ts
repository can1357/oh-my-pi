/**
 * How eval status events read: one {@link StatusFace} per helper op (`read`,
 * `sh`, `commit.take`, `%pip`, …), so the native view (`eval.tsx`) and the
 * terminal look (`src/ui/styles/tools/eval.ts`) name the same facts.
 *
 * Every op a cell can emit has a face here; an op this module does not know
 * (a session tool, an older build's helper) reads as its name, its `detail`
 * or `path`, and its scalar fields.
 */
import { formatBytes, formatDuration, formatNumber, pluralize, sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import type { EvalStatusEvent } from "../../tools/details/eval";
import { splitPathAndSel } from "../../tools/details/read";
import { shortenPath } from "../../utils/render-utils";

/**
 * Look of a run of a status line: `code` is plain monospace, `chip` a short
 * id set apart (a hunk, an env key), the syntax inks color a call's parts.
 */
export type StatusInk = "text" | "muted" | "path" | "code" | "chip" | "string" | "number" | "fn" | "punct";

/** One styled run of a status line. */
export interface StatusRun {
	readonly t: string;
	readonly ink: StatusInk;
	/** The file a path run names, as written (absolute when the helper resolved it). */
	readonly file?: string;
}

/** An outcome fact (`2.1K chars`, `exit 1`): quiet unless it has a tone. */
export interface StatusFact {
	readonly t: string;
	readonly tone?: "success" | "warning" | "error";
}

/** A status event as renderers draw it: one line, plus what an expanded cell shows under it. */
export interface StatusFace {
	/** Theme symbol key of the op (`icon.file`); the native host resolves the same key to its icon. */
	readonly icon: string;
	/** The helper or call (`read`, `commit.take`); a `phase()` title for a heading. */
	readonly verb: string;
	/** What it acted on: a path, a command, a pattern, a call's arguments. */
	readonly target: readonly StatusRun[];
	readonly facts: readonly StatusFact[];
	/** The op failed (an error, a non-zero exit). */
	readonly failed: boolean;
	/** The failure's message, one line. */
	readonly error?: string;
	/** `phase()`: a section title over the lines after it. */
	readonly heading?: boolean;
	/** Share done of a progress snapshot, 0–1. */
	readonly progress?: number;
	/** Names an expanded cell lists (env keys, glob matches, installed packages) and how many more there are. */
	readonly items?: { readonly names: readonly string[]; readonly paths: boolean; readonly more: number };
	/** Text the op returned (file text, command output), shown under an expanded line. */
	readonly preview?: { readonly text: string; readonly path?: string };
}

/** Longest target, error or preview line a face keeps, in cells. */
const MAX_TEXT = 200;

/** Theme symbol of each op, and of the session tools a cell calls by name. */
const OP_ICONS: Readonly<Record<string, string>> = {
	read: "icon.file",
	write: "tool.write",
	writefile: "tool.write",
	env: "cmd.gear",
	grep: "icon.search",
	glob: "icon.search",
	find: "icon.search",
	ast_grep: "icon.search",
	run: "tool.bash",
	bash: "tool.bash",
	todo: "tool.todo",
	tool_define: "icon.extensionTool",
	log: "cmd.prompt",
	phase: "icon.pin",
	output: "icon.output",
	pip: "icon.package",
	cd: "icon.folder",
	pwd: "icon.folder",
	ls: "icon.folder",
	time: "icon.time",
	timeit: "icon.time",
	reset: "cmd.restart",
	workpool: "icon.agents",
	mcp_progress: "mcp",
	commit: "icon.git",
	dsm: "cmd.stethoscope",
	browser: "cmd.globe",
	computer: "cmd.computer",
	archive: "cmd.history",
	ratchet: "cmd.shield",
	edit: "tool.edit",
	apply_patch: "tool.edit",
	ast_edit: "tool.edit",
	ask: "tool.ask",
	task: "tool.task",
	web_search: "tool.webSearch",
	lsp: "tool.lsp",
	debug: "tool.debug",
	github: "tool.gh",
	gitlab: "tool.gl",
	wait: "tool.job",
	goal: "tool.goal",
	resolve: "tool.resolve",
	recall: "tool.memory",
	reflect: "tool.memory",
	search_mental_models: "tool.memory",
	retain: "tool.memory",
	eval: "tool.eval",
};

/** Fields a face reads or never shows; the rest of an unknown op's scalars become facts. */
const CONSUMED: Readonly<Record<string, true>> = {
	op: true,
	preview: true,
	resolvedThinkingLevel: true,
	hasError: true,
	error: true,
	detail: true,
	path: true,
	count: true,
	chars: true,
};

/** The non-empty string field `key` of `event`. */
export function eventText(event: Readonly<Record<string, unknown>>, key: string): string | undefined {
	const value = event[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The finite number field `key` of `event`. */
export function eventNumber(event: Readonly<Record<string, unknown>>, key: string): number | undefined {
	const value = event[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function names(event: EvalStatusEvent, key: string): string[] {
	const value = event[key];
	return Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
}

/** `value` on one line: control characters out, whitespace runs collapsed, cut to `max` cells. */
function oneLine(value: string, max = MAX_TEXT): string {
	return truncate(replaceTabs(sanitizeText(value)).replace(/\s+/g, " ").trim(), max);
}

/** `3 files`, with the count shortened (`1.2K files`). */
function counted(count: number, noun: string): StatusFact {
	return { t: `${formatNumber(count)} ${pluralize(noun, count)}` };
}

/** A path run: home shortened, the read selector (`:1-50`) kept for the host to set apart. */
function pathRun(path: string): StatusRun {
	return { t: shortenPath(path), ink: "path", file: splitPathAndSel(path).path };
}

/** A wall time in ms at a precision its size calls for: `840µs`, `12.3ms`, `1.4s`. */
export function formatMs(ms: number): string {
	if (ms < 1) return `${Math.round(ms * 1000)}µs`;
	if (ms < 1000) return `${Number(ms.toPrecision(3))}ms`;
	return formatDuration(ms);
}

/** The `exit N` fact of a non-zero exit code, else none. */
function exitFact(code: number | undefined): StatusFact[] {
	return code === undefined || code === 0 ? [] : [{ t: `exit ${code}`, tone: "error" }];
}

/** MCP progress of an `mcp_progress` event. */
export function mcpProgress(
	event: Readonly<Record<string, unknown>>,
): { progress: number; total?: number; message?: string } | undefined {
	if (typeof event.progress !== "number" || !Number.isFinite(event.progress)) return undefined;
	return {
		progress: event.progress,
		...(typeof event.total === "number" && Number.isFinite(event.total) ? { total: event.total } : {}),
		...(typeof event.message === "string" ? { message: event.message } : {}),
	};
}

/** `message (p/t)`, at most `max` cells; the count stays when the message is cut. */
export function formatMcpProgress(progress: { progress: number; total?: number; message?: string }, max = 200): string {
	const message = progress.message === undefined ? "" : progress.message.replace(/\s+/g, " ").trim();
	const amount = progress.total === undefined ? `${progress.progress}` : `${progress.progress}/${progress.total}`;
	if (!message) return truncate(amount, max);
	if (progress.total === undefined) return truncate(message, max);
	const suffix = ` (${amount})`;
	const room = max - suffix.length;
	return room > 0 ? `${truncate(message, room)}${suffix}` : truncate(amount, max);
}

const NUMBER = /^-?\d+(?:\.\d+)?$/;
/** A change id `commit.take()` names: `4a`, `24b`. */
const UNIT = /^\d+[a-z]+$/;

/**
 * Runs of a preformatted call (`commit.take(src/a.ts 4a 4b)`, `main.id(5).click()`):
 * strings, numbers, called names and punctuation inked, path-like words as paths,
 * change ids as chips.
 */
export function callRuns(call: string): StatusRun[] {
	const runs: StatusRun[] = [];
	const source = oneLine(call);
	let i = 0;
	while (i < source.length) {
		const ch = source[i]!;
		if (ch === '"' || ch === "'") {
			let end = i + 1;
			while (end < source.length && source[end] !== ch) end += source[end] === "\\" ? 2 : 1;
			runs.push({ t: source.slice(i, end + 1), ink: "string" });
			i = end + 1;
		} else if (/[\s(),→]/.test(ch)) {
			let end = i + 1;
			while (end < source.length && /[\s(),→]/.test(source[end]!)) end++;
			const gap = source.slice(i, end);
			runs.push({ t: gap, ink: gap.trim() ? "punct" : "text" });
			i = end;
		} else {
			let end = i + 1;
			while (end < source.length && !/[\s(),"'→]/.test(source[end]!)) end++;
			runs.push(...wordRuns(source.slice(i, end), source[end] === "("));
			i = end;
		}
	}
	return runs;
}

/** Runs of one bare word of a call; `called` when a `(` follows it. */
function wordRuns(word: string, called: boolean): StatusRun[] {
	if (called) {
		const dot = word.lastIndexOf(".");
		if (dot < 0) return [{ t: word, ink: "fn" }];
		return [
			{ t: word.slice(0, dot + 1), ink: "code" },
			{ t: word.slice(dot + 1), ink: "fn" },
		];
	}
	const eq = word.indexOf("=");
	if (eq > 0)
		return [{ t: word.slice(0, eq), ink: "code" }, { t: "=", ink: "punct" }, ...wordRuns(word.slice(eq + 1), false)];
	if (NUMBER.test(word)) return [{ t: word, ink: "number" }];
	if (UNIT.test(word)) return [{ t: word, ink: "chip" }];
	if (word.includes("://")) return [{ t: word, ink: "code" }];
	if (word.includes("/") || word.startsWith("~")) return [pathRun(word)];
	return [{ t: word, ink: "code" }];
}

/**
 * A prelude's call description split into its callee and the runs after it:
 * `commit.take(a.ts 4a)` → `commit.take` and `a.ts 4a`. A chain or a phrase
 * (`main.id(5).click()`, `open main https://…`) has no single callee.
 */
function splitCall(detail: string): { callee: string; rest: string } | undefined {
	const callee = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?=\()/.exec(detail)?.[0];
	if (!callee) return undefined;
	let depth = 0;
	for (let i = callee.length; i < detail.length; i++) {
		const ch = detail[i]!;
		if (ch === '"' || ch === "'") {
			for (i++; i < detail.length && detail[i] !== ch; i++) if (detail[i] === "\\") i++;
		} else if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) {
			const after = detail.slice(i + 1);
			if (after && !after.startsWith(" → ")) return undefined;
			return { callee, rest: `${detail.slice(callee.length + 1, i)}${after}` };
		}
	}
	return undefined;
}

/** A failed op's message, else none; a bare `hasError` reads as `failed`. */
function failure(event: EvalStatusEvent): string | undefined {
	const error = eventText(event, "error");
	if (error) return oneLine(error);
	return event.hasError === true ? "failed" : undefined;
}

/**
 * Theme icon name of `op`: an eval op, or a session tool called by name (eval cells, bash tool commands);
 * the extension tool icon for any other.
 */
export function opIcon(op: string): string {
	return OP_ICONS[op] ?? (op.startsWith("mcp__") ? "mcp" : "icon.extensionTool");
}

/** The face of `event`. */
export function statusFace(event: EvalStatusEvent): StatusFace {
	const { op } = event;
	const error = failure(event);
	const face: StatusFace = {
		icon: opIcon(op),
		verb: op,
		target: [],
		facts: [],
		failed: error !== undefined,
		...(error ? { error } : {}),
	};
	return { ...face, ...opFace(op, event, face) };
}

/** What `op` adds to or changes on the generic `face`. */
function opFace(op: string, event: EvalStatusEvent, face: StatusFace): Partial<StatusFace> {
	const path = eventText(event, "path");
	const target = path ? [pathRun(path)] : [];
	// A failed call returned its error, not content: its size says nothing.
	const chars = face.failed ? undefined : eventNumber(event, "chars");
	const count = eventNumber(event, "count");
	// A tool command `sh()` ran (`read --help`): its mode and exit code, whatever the tool.
	if (typeof event.mode === "string") {
		const code = eventNumber(event, "code");
		return {
			target: event.mode === "help" ? [{ t: "--help", ink: "code" }] : [],
			facts: exitFact(code),
			failed: face.failed || (code !== undefined && code !== 0),
		};
	}
	switch (op) {
		case "read": {
			const bytes = eventNumber(event, "bytes");
			const preview = eventText(event, "preview");
			return {
				target,
				facts: [
					...(chars === undefined ? [] : [counted(chars, "char")]),
					...(bytes === undefined ? [] : [{ t: formatBytes(bytes) }]),
				],
				...(preview ? { preview: { text: preview, ...(path ? { path: splitPathAndSel(path).path } : {}) } } : {}),
			};
		}
		case "write":
		case "writefile": {
			const bytes = eventNumber(event, "bytes");
			return {
				verb: op === "writefile" ? "%%writefile" : op,
				target,
				facts:
					bytes !== undefined ? [{ t: formatBytes(bytes) }] : chars !== undefined ? [counted(chars, "char")] : [],
			};
		}
		case "env": {
			const key = eventText(event, "key") ?? "";
			const value = event.value;
			if (event.action === "set")
				return {
					target: [
						{ t: key, ink: "chip" },
						{ t: " = ", ink: "punct" },
						{ t: oneLine(String(value ?? "")), ink: "string" },
					],
				};
			if (event.action === "get")
				return typeof value === "string"
					? {
							target: [
								{ t: key, ink: "chip" },
								{ t: " = ", ink: "punct" },
								{ t: oneLine(value), ink: "string" },
							],
						}
					: { target: [{ t: key, ink: "chip" }], facts: [{ t: "unset" }] };
			const keys = names(event, "keys");
			return {
				facts: count === undefined ? [] : [counted(count, "variable")],
				items: { names: keys, paths: false, more: Math.max(0, (count ?? keys.length) - keys.length) },
			};
		}
		case "grep": {
			const runs: StatusRun[] = [{ t: oneLine(eventText(event, "pattern") ?? ""), ink: "string" }];
			if (path) runs.push({ t: " in ", ink: "muted" }, pathRun(path));
			return { target: runs, facts: count === undefined ? [] : [counted(count, "match")] };
		}
		case "glob": {
			const matches = names(event, "matches");
			return {
				target: [{ t: oneLine(eventText(event, "pattern") ?? ""), ink: "string" }],
				facts: count === undefined ? [] : [counted(count, "file")],
				items: { names: matches, paths: true, more: Math.max(0, (count ?? matches.length) - matches.length) },
			};
		}
		case "run": {
			const code = eventNumber(event, "code");
			const output = eventText(event, "output");
			const timedOut = event.error === "timed out";
			// The exit code or the timeout says it; a failure's message is otherwise its output, which the preview shows.
			const quiet = timedOut || code !== undefined || (output !== undefined && face.error === oneLine(output));
			return {
				verb: "sh",
				target: [{ t: oneLine(eventText(event, "cmd") ?? ""), ink: "code" }],
				facts: timedOut ? [{ t: "timed out", tone: "warning" }] : exitFact(code),
				failed: face.failed || (code !== undefined && code !== 0),
				error: quiet ? undefined : face.error,
				...(output ? { preview: { text: output } } : {}),
			};
		}
		case "todo":
			return {
				facts:
					event.committed === true
						? [{ t: "list updated", tone: "success" }]
						: chars === undefined
							? []
							: [counted(chars, "char")],
			};
		case "tool_define":
			return {
				verb: "tool",
				target: [
					{ t: eventText(event, "name") ?? "", ink: "fn" },
					{ t: "(", ink: "punct" },
					{ t: names(event, "params").join(", "), ink: "code" },
					{ t: ")", ink: "punct" },
				],
			};
		case "log": {
			const message = eventText(event, "message") ?? "";
			return {
				target: [{ t: oneLine(message), ink: "text" }],
				...(message.trim().includes("\n") ? { preview: { text: message } } : {}),
			};
		}
		case "phase":
			return { verb: oneLine(eventText(event, "title") ?? ""), heading: true };
		case "output": {
			const id = eventText(event, "id");
			const total = eventNumber(event, "total_chars");
			const missing = names(event, "not_found");
			const available = eventNumber(event, "available_count");
			return {
				target: id ? [{ t: id, ink: "chip" }] : target,
				facts: [
					...(count === undefined ? [] : [counted(count, "output")]),
					...(chars === undefined ? [] : [counted(chars, "char")]),
					...(total === undefined ? [] : [counted(total, "char")]),
					...(available === undefined ? [] : [{ t: `${formatNumber(available)} available` }]),
				],
				...(missing.length > 0 ? { failed: true, error: `not found: ${oneLine(missing.join(", "))}` } : {}),
			};
		}
		case "pip": {
			const installed = names(event, "installed");
			const code = eventNumber(event, "exit_code");
			const facts = exitFact(code);
			if (installed.length > 0) facts.unshift({ t: `${installed.length} installed`, tone: "success" });
			return {
				verb: "%pip",
				target: [{ t: oneLine(eventText(event, "args") ?? ""), ink: "code" }],
				facts,
				failed: face.failed || (code !== undefined && code !== 0),
				...(installed.length > 0 ? { items: { names: installed, paths: false, more: 0 } } : {}),
			};
		}
		case "cd":
		case "pwd":
			return { verb: `%${op}`, target };
		case "ls":
			return { verb: "%ls", target, facts: count === undefined ? [] : [counted(count, "entry")] };
		case "time": {
			const elapsed = eventNumber(event, "elapsed_ms");
			return { verb: "%time", facts: elapsed === undefined ? [] : [{ t: formatMs(elapsed) }] };
		}
		case "timeit": {
			const loops = eventNumber(event, "loops");
			const totalMs = eventNumber(event, "total_ms");
			return {
				verb: "%timeit",
				facts: [
					...(totalMs !== undefined && loops ? [{ t: `${formatMs(totalMs / loops)} per loop` }] : []),
					...(loops === undefined ? [] : [counted(loops, "loop")]),
				],
			};
		}
		case "reset":
			return { verb: "%reset", target: [{ t: "namespace cleared", ink: "muted" }] };
		case "workpool": {
			const action = eventText(event, "action") ?? "";
			const noun = action === "create" ? "worker" : action === "close" ? "dropped item" : "item";
			return {
				verb: action ? `workpool.${action}` : op,
				target: [{ t: oneLine(eventText(event, "pool") ?? ""), ink: "string" }],
				facts: count === undefined ? [] : [counted(count, noun)],
			};
		}
		case "mcp_progress": {
			const progress = mcpProgress(event);
			const message = progress?.message ? oneLine(progress.message) : "";
			return {
				verb: oneLine(eventText(event, "tool") ?? op),
				target: message ? [{ t: message, ink: "muted" }] : [],
				facts: progress
					? [
							{
								t:
									progress.total === undefined
										? `${progress.progress}`
										: `${progress.progress}/${progress.total}`,
							},
						]
					: [],
				...(progress?.total ? { progress: Math.min(1, Math.max(0, progress.progress / progress.total)) } : {}),
			};
		}
		case "web_search":
			return { target: [{ t: oneLine(eventText(event, "query") ?? ""), ink: "string" }] };
	}
	// A prelude call (`commit`, `dsm`, `browser`, …) describes itself.
	const detail = eventText(event, "detail");
	if (detail) {
		const call = splitCall(oneLine(detail));
		return call && call.callee.split(".")[0] === op
			? { verb: call.callee, target: callRuns(call.rest) }
			: { target: callRuns(detail) };
	}
	// A session tool or an op of an older build: its path, count and size, then its other scalars.
	const facts: StatusFact[] = [];
	if (count !== undefined) facts.push({ t: formatNumber(count) });
	if (chars !== undefined) facts.push(counted(chars, "char"));
	for (const key in event) {
		if (CONSUMED[key]) continue;
		const value = event[key];
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
			facts.push({ t: `${key} ${oneLine(String(value), 60)}` });
	}
	return { target, facts };
}
