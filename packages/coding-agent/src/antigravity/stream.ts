import { readFileSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { Database } from "bun:sqlite";
import type { ExtensionAgentMessage } from "@oh-my-pi/pi-coding-agent";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgyAccount } from "./accounts";
import { agyInvocation } from "./cli";
import type { PromptPart } from "./media";
import { materializePrompt } from "./media";
import { numberField, pick, stringField } from "./parse";
import { childProcessOptions, signalChildProcess } from "./process";

export interface NativeUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens: number;
	cachedWriteTokens: number;
	totalTokens: number;
	thoughtTokens: number;
}

export interface NativeResult {
	sessionId: string;
	stopReason: "end_turn" | "length";
	contextTokens?: number;
	usage?: NativeUsage;
	response?: string;
}

export interface NativeToolResult {
	content: { type: "text"; text: string }[];
	details?: unknown;
	isError?: boolean;
}

export interface MappedCall {
	name: string;
	arguments: Record<string, unknown>;
	defer?: boolean;
}

export interface NativeToolCall {
	id: string;
	nativeName: string;
	params: Record<string, unknown>;
	mapped: MappedCall;
	done: Promise<NativeToolResult>;
}

export type RunEvent =
	| { type: "text"; delta: string }
	| { type: "todo"; op: Record<string, unknown> }
	| { type: "tool"; call: NativeToolCall }
	| { type: "result"; result: FinalResult };

export interface FinalResult {
	status: "SUCCESS" | "ERROR";
	response?: string;
	error?: string;
	sessionId: string;
	stopReason: "end_turn" | "length";
	contextTokens?: number;
	usage?: NativeUsage;
	exitCode: number;
	stderr: string;
}

export interface PendingNativeTool {
	id: string;
	nativeName: string;
	params: Record<string, unknown>;
	mapped: MappedCall;
	cwd: string;
	stepIndex?: number;
	before?: string;
	dbArgs?: Record<string, unknown>;
	resolve(result: NativeToolResult): void;
}

export interface NativeSubagentSpec {
	typeName: string;
	role: string;
	prompt: string;
	conversationId?: string;
	logUri?: string;
}

export interface SubagentMirrorSpec {
	name: string;
	agent: string;
	role: string;
	prompt: string;
	logPaths: string[];
}

export interface SubagentCallMeta {
	specs: SubagentMirrorSpec[];
}

export interface SubagentTranscript {
	messages: ExtensionAgentMessage[];
	response: string;
	activity: string;
	terminal: boolean;
	sent: boolean;
	size: number;
	tokens: number;
	requests: number;
}

interface PendingToolHost {
	results: Map<string, Promise<NativeToolResult>>;
	toolCalls: Map<string, NativeToolCall>;
	resumes: Map<string, () => void>;
	runs: Map<string, AgyStreamRun>;
	sideRuns: Map<string, AgyStreamRun>;
	todoMirrors: Map<string, TodoPhase[]>;
	subagentMeta: Map<string, SubagentCallMeta>;
	seq: number;
}

const hostKey = Symbol.for("omp.antigravity.stream.host");
const host = ((globalThis as typeof globalThis & { [hostKey]?: PendingToolHost })[hostKey] ??= {
	results: new Map(),
	toolCalls: new Map(),
	resumes: new Map(),
	runs: new Map(),
	sideRuns: new Map(),
	todoMirrors: new Map(),
	subagentMeta: new Map(),
	seq: 0,
});

export function pendingToolResult(id: string) {
	return host.results.get(id);
}

export function pendingSubagentMeta(id: string) {
	return host.subagentMeta.get(id);
}

export function pendingToolCall(id: string) {
	return host.toolCalls.get(id);
}

export function cancelRunForTool(id: string) {
	for (const map of [host.runs, host.sideRuns]) {
		for (const [session, run] of map) {
			if (!run.hasPendingTool(id)) continue;
			map.delete(session);
			run.cancel();
			return true;
		}
	}
	return false;
}

export function resumePendingTool(id: string) {
	const resume = host.resumes.get(id);
	if (resume) {
		host.resumes.delete(id);
		resume();
	}
}

export function forgetPendingToolResult(id: string) {
	host.results.delete(id);
	host.toolCalls.delete(id);
	host.resumes.delete(id);
	host.subagentMeta.delete(id);
}

export function activeRun(session: string, side: boolean) {
	return side ? host.sideRuns.get(session) : host.runs.get(session);
}

export function setActiveRun(session: string, side: boolean, run: AgyStreamRun | undefined) {
	const map = side ? host.sideRuns : host.runs;
	if (run) map.set(session, run);
	else map.delete(session);
}

export function cancelRunForSession(session: string) {
	for (const map of [host.runs, host.sideRuns]) {
		const run = map.get(session);
		if (run) {
			map.delete(session);
			run.cancel();
		}
	}
}

export function removeRun(session: string, side: boolean, run: AgyStreamRun) {
	const map = side ? host.sideRuns : host.runs;
	if (map.get(session) === run) map.delete(session);
}

export function clearTodoMirror(session: string) {
	host.todoMirrors.delete(session);
}

class AsyncQueue<T> {
	#items: T[] = [];
	#waiters: ((value: T | undefined) => void)[] = [];
	#closed = false;
	#error: Error | undefined;

	push(item: T) {
		if (this.#closed) return;
		const waiter = this.#waiters.shift();
		if (waiter) waiter(item);
		else this.#items.push(item);
	}

	fail(error: Error) {
		if (!this.#error) this.#error = error;
		this.close();
	}

	close() {
		if (this.#closed) return;
		this.#closed = true;
		for (const waiter of this.#waiters.splice(0)) waiter(undefined);
	}

	async next(signal?: AbortSignal): Promise<T | undefined> {
		signal?.throwIfAborted();
		if (this.#items.length > 0) return this.#items.shift();
		if (this.#closed) {
			if (this.#error) throw this.#error;
			return undefined;
		}
		const result = Promise.withResolvers<T | undefined>();
		const onAbort = () => {
			const index = this.#waiters.indexOf(waiter);
			if (index >= 0) this.#waiters.splice(index, 1);
			result.reject(new DOMException("Cancelled.", "AbortError"));
		};
		const waiter = (value: T | undefined) => {
			signal?.removeEventListener("abort", onAbort);
			if (value === undefined) {
				if (this.#error) result.reject(this.#error);
				else result.resolve(undefined);
			} else result.resolve(value);
		};
		this.#waiters.push(waiter);
		signal?.addEventListener("abort", onAbort, { once: true });
		return await result.promise;
	}
}

function displayPath(path: string, cwd: string) {
	if (!path) return "";
	const absolute = resolve(cwd, path);
	const rel = relative(cwd, absolute);
	return rel && !rel.startsWith("..") ? rel : path;
}

function filePathOf(params: Record<string, unknown>, cwd: string) {
	const raw = pick(params, "Path", "AbsolutePath", "FilePath", "File", "path", "file_path", "filePath", "TargetFile");
	return typeof raw === "string" && raw ? resolve(cwd, raw) : undefined;
}

function readText(path: string | undefined) {
	if (!path) return undefined;
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return undefined;
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function normalizeOutput(value: unknown, error?: unknown) {
	if (typeof value === "string") return value;
	if (value !== undefined && value !== null) {
		try {
			return JSON.stringify(value);
		} catch {}
	}
	if (typeof error === "string") return error;
	return "";
}

function parseSubagentSpecs(raw: unknown): NativeSubagentSpec[] {
	if (!Array.isArray(raw)) return [];
	const specs: NativeSubagentSpec[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const value = entry;
		const typeName =
			typeof value.type_name === "string" && value.type_name.trim() ? value.type_name.trim() : "research";
		const role = typeof value.role === "string" && value.role.trim() ? value.role.trim() : typeName;
		const prompt = typeof value.initial_prompt === "string" ? value.initial_prompt : "";
		const spec: NativeSubagentSpec = { typeName, role, prompt };
		if (typeof value.conversation_id === "string" && value.conversation_id)
			spec.conversationId = value.conversation_id;
		if (typeof value.log_uri === "string" && value.log_uri) spec.logUri = value.log_uri;
		specs.push(spec);
	}
	return specs;
}

function subagentTaskNames(specs: readonly NativeSubagentSpec[]) {
	const used = new Map<string, number>();
	return specs.map((spec, index) => {
		const base =
			(spec.role || spec.typeName || "subagent")
				.replace(/[^A-Za-z0-9_-]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 48) || `Subagent${index + 1}`;
		const seen = used.get(base) ?? 0;
		used.set(base, seen + 1);
		return seen === 0 ? base : `${base}-${seen + 1}`;
	});
}

function transcriptTimestamp(value: unknown) {
	if (typeof value === "string" || typeof value === "number") {
		const parsed = typeof value === "number" ? value : Date.parse(value);
		if (Number.isFinite(parsed)) return parsed > 1e12 ? parsed : parsed * 1000;
	}
	return Date.now();
}

function transcriptUsage(input = 0, output = 0, cacheRead = 0): AssistantMessage["usage"] {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function transcriptAssistant(
	content: AssistantMessage["content"],
	model: string,
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
	usage?: AssistantMessage["usage"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "antigravity-native-acp",
		provider: "antigravity",
		model,
		usage: usage ?? transcriptUsage(),
		stopReason,
		timestamp,
	};
}

function filePathOfUri(uri: string | undefined) {
	if (!uri) return undefined;
	if (uri.startsWith("file://")) {
		try {
			return fileURLToPath(uri);
		} catch {
			return undefined;
		}
	}
	return uri.startsWith("/") ? uri : undefined;
}

export function readSubagentTranscript(logPaths: readonly string[], fallbackModel: string): SubagentTranscript {
	let raw: string | undefined;
	for (const path of logPaths) {
		try {
			const stat = statSync(path);
			if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
			raw = readFileSync(path, "utf8");
			break;
		} catch {}
	}
	if (raw === undefined)
		return {
			messages: [],
			response: "",
			activity: "starting",
			terminal: false,
			sent: false,
			size: 0,
			tokens: 0,
			requests: 0,
		};
	const messages: ExtensionAgentMessage[] = [];
	let sentMessage = "";
	let finalText = "";
	const pendingCalls: { id: string; name: string }[] = [];
	let lastToolName = "";
	let lastMeaningful: { type: string; content: string; toolCalls: number; status: string } | undefined;
	let sentGeneric = false;
	let tokens = 0;
	let requests = 0;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		const row = parsed;
		const source = stringField(row.source);
		const type = stringField(row.type);
		const status = stringField(row.status).toUpperCase();
		if (source === "SYSTEM" || type === "SYSTEM_MESSAGE") continue;
		const content = typeof row.content === "string" ? row.content : "";
		const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
		const timestamp = transcriptTimestamp(row.created_at);
		const model = typeof row.model === "string" && row.model ? row.model : fallbackModel;
		const input = numberField(row.input_tokens);
		const output = numberField(row.output_tokens);
		const cacheRead = numberField(row.cache_read_tokens);
		if (calls.length) {
			const blocks: AssistantMessage["content"] = [];
			if (content.trim()) blocks.push({ type: "text", text: content });
			for (const [callIndex, rawCall] of calls.entries()) {
				if (!isRecord(rawCall)) continue;
				const call = rawCall;
				const name = typeof call.name === "string" && call.name ? call.name : "tool";
				const args = isRecord(call.args) ? call.args : {};
				const id = `agy_sub_${String(row.step_index ?? requests)}_${callIndex}_${name}`;
				blocks.push({ type: "toolCall", id, name, arguments: args });
				pendingCalls.push({ id, name });
				lastToolName = name;
				if (name === "send_message") {
					const rawMessage = args.Message ?? args.message;
					if (typeof rawMessage === "string" && rawMessage.trim()) {
						let message = rawMessage;
						if (message.startsWith('"') && message.endsWith('"')) {
							try {
								const unquoted: unknown = JSON.parse(message);
								if (typeof unquoted === "string") message = unquoted;
							} catch {}
						}
						sentMessage = message;
					}
				}
			}
			if (blocks.length)
				messages.push(
					transcriptAssistant(blocks, model, "toolUse", timestamp, transcriptUsage(input, output, cacheRead)),
				);
		} else if (content.trim()) {
			const call = pendingCalls.shift();
			if (call) {
				messages.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: content }],
					isError: false,
					timestamp,
				});
			} else {
				messages.push(
					transcriptAssistant(
						[{ type: "text", text: content }],
						model,
						"stop",
						timestamp,
						transcriptUsage(input, output, cacheRead),
					),
				);
			}
		}
		if (type === "PLANNER_RESPONSE") {
			requests++;
			tokens += input + output;
			if (content.trim()) finalText = content.trim();
		}
		if (type === "GENERIC" && /Message sent to/i.test(content)) sentGeneric = true;
		lastMeaningful = { type, content: content.trim(), toolCalls: calls.length, status };
	}
	const terminal = Boolean(
		lastMeaningful &&
		lastMeaningful.type === "PLANNER_RESPONSE" &&
		lastMeaningful.status === "DONE" &&
		lastMeaningful.toolCalls === 0 &&
		lastMeaningful.content,
	);
	let activity = "starting";
	if (lastMeaningful) {
		if (lastMeaningful.type === "PLANNER_RESPONSE" && lastMeaningful.toolCalls > 0)
			activity = lastToolName ? `tool ${lastToolName}` : "running tools";
		else if (lastMeaningful.type === "PLANNER_RESPONSE") activity = "responding";
		else if (lastMeaningful.type === "GENERIC" && sentGeneric) activity = "message sent";
		else if (lastMeaningful.type === "ERROR_MESSAGE") activity = "retrying";
		else activity = "running";
	}
	return {
		messages,
		response: sentMessage || finalText,
		activity,
		terminal,
		sent: Boolean(sentMessage && sentGeneric),
		size: raw.length,
		tokens,
		requests,
	};
}

function mapStatus(status: unknown): TodoStatus {
	const text = String(status ?? "").toLowerCase();
	if (text === "done" || text === "completed" || text === "complete") return "completed";
	if (text === "in_progress" || text === "in-progress" || text === "active" || text === "running")
		return "in_progress";
	if (text === "cancelled" || text === "canceled" || text === "abandoned" || text === "dropped") return "abandoned";
	return "pending";
}

type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";
interface TodoPhase {
	name: string;
	tasks: { content: string; status: TodoStatus }[];
}

function cloneTodo(phases: TodoPhase[]): TodoPhase[] {
	return phases.map(phase => ({ name: phase.name, tasks: phase.tasks.map(task => ({ ...task })) }));
}

function normalizeTodo(phases: TodoPhase[]) {
	const tasks = phases.flatMap(phase => phase.tasks);
	const active = tasks.filter(task => task.status === "in_progress");
	for (const task of active.slice(1)) task.status = "pending";
	if (active.length === 0) {
		const first = tasks.find(task => task.status === "pending");
		if (first) first.status = "in_progress";
	}
}

function todoOp(phases: TodoPhase[], op: Record<string, unknown>) {
	const type = String(op.op);
	if (type === "init") {
		const items = Array.isArray(op.items) ? op.items.filter((item): item is string => typeof item === "string") : [];
		const next: TodoPhase[] = items.length
			? [{ name: "Tasks", tasks: items.map(content => ({ content, status: "pending" })) }]
			: [];
		normalizeTodo(next);
		return next;
	}
	const next = cloneTodo(phases);
	const target = (name: string) => {
		for (const phase of next) {
			const task = phase.tasks.find(item => item.content === name);
			if (task) return task;
		}
		return undefined;
	};
	if (type === "append") {
		const items = Array.isArray(op.items) ? op.items.filter((item): item is string => typeof item === "string") : [];
		if (items.length) {
			let phase = next.find(item => item.name === "Tasks");
			if (!phase) next.push((phase = { name: "Tasks", tasks: [] }));
			for (const content of items) phase.tasks.push({ content, status: "pending" });
		}
	} else if (type === "start") {
		const names = Array.isArray(op.task) ? op.task : [op.task];
		const name = typeof names[0] === "string" ? names[0] : undefined;
		if (name) {
			for (const phase of next)
				for (const task of phase.tasks)
					if (task.status === "in_progress" && task.content !== name) task.status = "pending";
			const task = target(name);
			if (task) task.status = "in_progress";
		}
	} else if (type === "done" || type === "drop" || type === "rm") {
		const names = Array.isArray(op.task)
			? op.task.filter((name): name is string => typeof name === "string")
			: typeof op.task === "string"
				? [op.task]
				: [];
		for (const name of names) {
			for (let p = next.length - 1; p >= 0; p--) {
				const phase = next[p];
				const index = phase.tasks.findIndex(task => task.content === name);
				if (index < 0) continue;
				if (type === "rm") phase.tasks.splice(index, 1);
				else phase.tasks[index].status = type === "done" ? "completed" : "abandoned";
				break;
			}
		}
		for (let p = next.length - 1; p >= 0; p--) if (next[p].tasks.length === 0) next.splice(p, 1);
	}
	normalizeTodo(next);
	return next;
}

export function translateTodoSteps(session: string, params: Record<string, unknown>): Record<string, unknown>[] {
	const rawSteps = Array.isArray(params.steps) ? params.steps : Array.isArray(params.Steps) ? params.Steps : [];
	const desired: TodoPhase[] = [];
	const tasks: { content: string; status: TodoStatus }[] = [];
	for (const raw of rawSteps) {
		if (!isRecord(raw)) continue;
		const step = raw;
		const content = stringField(pick(step, "title", "content", "name", "task")).trim();
		if (!content) continue;
		tasks.push({ content, status: mapStatus(pick(step, "status", "state")) });
	}
	if (tasks.length) desired.push({ name: "Tasks", tasks });
	const current = host.todoMirrors.get(session) ?? [];
	let mirror = cloneTodo(current);
	const ops: Record<string, unknown>[] = [];
	const emit = (op: Record<string, unknown>) => {
		ops.push(op);
		mirror = todoOp(mirror, op);
	};
	const desiredByName = new Map(
		desired.flatMap(phase => phase.tasks.map(task => [task.content, task.status] as const)),
	);
	const existingNames = new Set(mirror.flatMap(phase => phase.tasks.map(task => task.content)));
	const removed = [...existingNames].filter(name => !desiredByName.has(name));
	if (removed.length) emit({ op: "rm", task: removed });
	const newTasks = desired.flatMap(phase =>
		phase.tasks.filter(task => !existingNames.has(task.content)).map(task => task.content),
	);
	if (mirror.length === 0 && tasks.length) {
		emit({ op: "init", items: tasks.map(task => task.content) });
	} else if (newTasks.length) {
		emit({ op: "append", items: newTasks, phase: "Tasks" });
	}
	// Reconcile statuses after init/append to mirror TodoTool's automatic in-progress normalization.
	for (let guard = 0; guard < 32; guard++) {
		const flat = mirror.flatMap(phase => phase.tasks);
		const done = flat
			.filter(task => desiredByName.get(task.content) === "completed" && task.status !== "completed")
			.map(task => task.content);
		if (done.length) {
			emit({ op: "done", task: done });
			continue;
		}
		const abandoned = flat
			.filter(task => desiredByName.get(task.content) === "abandoned" && task.status !== "abandoned")
			.map(task => task.content);
		if (abandoned.length) {
			emit({ op: "drop", task: abandoned });
			continue;
		}
		const wantedActive = flat.find(task => desiredByName.get(task.content) === "in_progress");
		const currentActive = flat.find(task => task.status === "in_progress");
		if (wantedActive && currentActive?.content !== wantedActive.content) {
			emit({ op: "start", task: wantedActive.content });
			continue;
		}
		break;
	}
	return ops;
}

export function recordTodoApplied(session: string, op: Record<string, unknown>) {
	host.todoMirrors.set(session, todoOp(host.todoMirrors.get(session) ?? [], op));
}

export function mapNativeCall(nativeName: string, params: Record<string, unknown>, cwd: string): MappedCall | null {
	if (nativeName === "finish") return null;
	const pathRaw = pick(
		params,
		"Path",
		"AbsolutePath",
		"FilePath",
		"File",
		"path",
		"file_path",
		"filePath",
		"TargetFile",
	);
	const path = typeof pathRaw === "string" && pathRaw ? resolve(cwd, pathRaw) : "";
	const shownPath = path ? displayPath(path, cwd) : "";
	if (nativeName === "run_command") {
		const command = stringField(pick(params, "CommandLine", "command", "cmd", "Command"));
		const timeout = pick(params, "Timeout", "timeout");
		const cwdValue = pick(params, "Cwd", "cwds", "WorkingDirectory", "workingDirectory", "cwd");
		return {
			name: "bash",
			arguments: {
				command,
				...(typeof timeout === "number" ? { timeout } : {}),
				...(typeof cwdValue === "string" && cwdValue ? { cwd: cwdValue } : {}),
			},
		};
	}
	if (nativeName === "read_file" || nativeName === "view_file" || nativeName === "read_url_content") {
		const raw = stringField(pick(params, "Path", "AbsolutePath", "FilePath", "Url", "URL", "url", "path"));
		const target = raw && /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : shownPath || raw;
		const start = pick(params, "StartLine", "start_line", "startLine", "Offset", "offset");
		const end = pick(params, "EndLine", "end_line", "endLine", "Limit", "limit");
		const args: Record<string, unknown> = { path: target };
		if (typeof start === "number" && start > 0) args.offset = start;
		if (typeof end === "number" && end > 0)
			args.limit = typeof start === "number" && start > 0 ? Math.max(1, end - start + 1) : end;
		return { name: "read", arguments: args };
	}
	if (nativeName === "write_file" || nativeName === "write_to_file") {
		return { name: "write", arguments: { path: shownPath, content: "" }, defer: true };
	}
	if (
		nativeName === "edit_file" ||
		nativeName === "replace_file_content" ||
		nativeName === "multi_replace_file_content" ||
		nativeName === "sed_file"
	) {
		return { name: "edit", arguments: { path: shownPath }, defer: true };
	}
	if (nativeName === "grep_search") {
		const pattern = stringField(pick(params, "Pattern", "Query", "QueryPattern", "pattern", "query"));
		const target = pick(params, "Path", "SearchPath", "Directory", "path", "directory");
		const glob = pick(params, "Glob", "IncludePattern", "includePattern", "glob");
		const insensitive = pick(params, "CaseInsensitive", "caseInsensitive", "IgnoreCase");
		return {
			name: "grep",
			arguments: {
				pattern,
				...(typeof target === "string" && target ? { path: displayPath(resolve(cwd, target), cwd) } : {}),
				...(typeof glob === "string" && glob ? { glob } : {}),
				...(insensitive === true ? { case: false } : {}),
			},
		};
	}
	if (nativeName === "find_by_name") {
		const pattern = stringField(pick(params, "Pattern", "pattern", "Glob", "Name"));
		const target = pick(params, "Path", "SearchPath", "Directory", "path", "directory");
		return {
			name: "glob",
			arguments: {
				pattern: pattern || "*",
				...(typeof target === "string" && target ? { path: displayPath(resolve(cwd, target), cwd) } : {}),
			},
		};
	}
	if (nativeName === "list_dir") {
		const target = pick(params, "Path", "Directory", "path", "directory");
		return {
			name: "glob",
			arguments: {
				pattern: "*",
				...(typeof target === "string" && target ? { path: displayPath(resolve(cwd, target), cwd) } : {}),
			},
		};
	}
	if (nativeName === "ask_question" || nativeName === "ask_permission" || nativeName === "ask_custom_permission") {
		const question =
			stringField(
				pick(params, "Question", "Prompt", "Message", "Reason", "question", "prompt", "message", "reason"),
			) || nativeName;
		return { name: "ask", arguments: { questions: [{ id: "question", question, options: [] }] } };
	}
	if (nativeName === "search_web") {
		const query = stringField(pick(params, "Query", "query", "SearchTerm", "Prompt"));
		const domain = stringField(pick(params, "Domain", "domain"));
		return { name: "web_search", arguments: { query, ...(domain ? { domain } : {}) } };
	}
	if (nativeName === "invoke_subagent" && Array.isArray(params.subagents)) {
		const specs = parseSubagentSpecs(params.subagents);
		if (specs.length) {
			const names = subagentTaskNames(specs);
			return {
				name: "task",
				arguments: {
					context: "Antigravity native subagent",
					tasks: specs.map((spec, index) => ({
						name: names[index]!,
						agent: spec.typeName,
						task: spec.prompt || spec.role,
						solutionSpace: "Open-ended",
					})),
				},
			};
		}
	}
	if (
		nativeName === "invoke_subagent" ||
		nativeName === "define_subagent" ||
		nativeName === "manage_subagents" ||
		nativeName === "manage_task" ||
		nativeName === "browser_subagent"
	) {
		const description =
			stringField(pick(params, "Description", "Prompt", "Task", "Name", "description", "prompt", "task", "name")) ||
			nativeName;
		return {
			name: "task",
			arguments: { agent: "subagent", task: description, description, solutionSpace: "Open-ended" },
		};
	}
	const command = `${nativeName}${Object.keys(params).length ? ` ${JSON.stringify(params)}` : ""}`;
	return { name: "bash", arguments: { command } };
}

const ARG_OBJECT_KEYS: Record<string, true> = {
	Path: true,
	CommandLine: true,
	Content: true,
	Target: true,
	Replacement: true,
	OldString: true,
	NewString: true,
	Edits: true,
	steps: true,
	Pattern: true,
	Query: true,
	Prompt: true,
	Old: true,
	New: true,
	Find: true,
	Replace: true,
};

function extractJsonObjects(text: string): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (let start = 0; start < text.length; start++) {
		if (text[start] !== "{") continue;
		let depth = 0;
		let quoted = false;
		let escaped = false;
		const limit = Math.min(text.length, start + 500_000);
		for (let index = start; index < limit; index++) {
			const ch = text[index]!;
			if (quoted) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') quoted = false;
				continue;
			}
			if (ch === '"') {
				quoted = true;
				continue;
			}
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					try {
						const parsed: unknown = JSON.parse(text.slice(start, index + 1));
						if (isRecord(parsed)) {
							if (Object.keys(parsed).some(key => ARG_OBJECT_KEYS[key] === true)) out.push(parsed);
						}
					} catch {}
					start = index;
					break;
				}
			}
		}
	}
	return out;
}

function ompLineDiff(path: string, before: string, after: string) {
	const a = before.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
	const b = after.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
	const bounded = a.length > 600 || b.length > 600 || a.length * b.length > 250_000;
	const ops: { kind: " " | "-" | "+"; line: string; oldLine: number; newLine: number }[] = [];
	if (bounded) {
		let prefix = 0;
		while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
		let suffix = 0;
		while (
			suffix < a.length - prefix &&
			suffix < b.length - prefix &&
			a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
		)
			suffix++;
		for (let index = 0; index < prefix; index++)
			ops.push({ kind: " ", line: a[index]!, oldLine: index + 1, newLine: index + 1 });
		for (let index = prefix; index < a.length - suffix; index++)
			ops.push({ kind: "-", line: a[index]!, oldLine: index + 1, newLine: prefix + 1 });
		for (let index = prefix; index < b.length - suffix; index++)
			ops.push({ kind: "+", line: b[index]!, oldLine: a.length - suffix + 1, newLine: index + 1 });
		for (let index = 0; index < suffix; index++) {
			const oldIndex = a.length - suffix + index;
			const newIndex = b.length - suffix + index;
			ops.push({ kind: " ", line: a[oldIndex]!, oldLine: oldIndex + 1, newLine: newIndex + 1 });
		}
		const first = ops.find(op => op.kind !== " ");
		const diff = ops
			.map(op => {
				const number = op.kind === "-" ? op.oldLine : op.newLine;
				return `${op.kind}${number}|${op.line}`;
			})
			.join("\n");
		return { diff, firstChangedLine: first ? first.newLine : undefined };
	}
	const dp: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	let i = 0;
	let j = 0;
	let oldLine = 1;
	let newLine = 1;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			ops.push({ kind: " ", line: a[i]!, oldLine: oldLine++, newLine: newLine++ });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			ops.push({ kind: "-", line: a[i]!, oldLine: oldLine++, newLine });
			i++;
		} else {
			ops.push({ kind: "+", line: b[j]!, oldLine, newLine: newLine++ });
			j++;
		}
	}
	while (i < a.length) ops.push({ kind: "-", line: a[i++]!, oldLine: oldLine++, newLine });
	while (j < b.length) ops.push({ kind: "+", line: b[j++]!, oldLine, newLine: newLine++ });
	const first = ops.find(op => op.kind !== " ");
	const diff = ops
		.map(op => {
			const number = op.kind === "+" ? op.newLine : op.kind === "-" ? op.oldLine : op.newLine;
			return `${op.kind}${number}|${op.line}`;
		})
		.join("\n");
	return { diff, firstChangedLine: first ? (first.kind === "+" ? first.newLine : first.newLine) : undefined };
}

function mapNativeResult(
	tool: PendingNativeTool,
	outputText: string,
	failed: boolean,
	errorText: string,
	after: string | undefined,
): NativeToolResult {
	const { nativeName, params, mapped, cwd } = tool;
	const path = filePathOf(params, cwd);
	const shown = path ? displayPath(path, cwd) : stringField(pick(params, "Path", "path"));
	const pathTool =
		nativeName === "read_file" ||
		nativeName === "view_file" ||
		nativeName === "write_file" ||
		nativeName === "write_to_file" ||
		nativeName === "edit_file" ||
		nativeName === "replace_file_content" ||
		nativeName === "multi_replace_file_content" ||
		nativeName === "sed_file";
	if (failed || errorText) {
		const text = errorText || outputText || `${nativeName} failed`;
		return { content: [{ type: "text", text }], details: { path: shown }, isError: true };
	}
	if (nativeName === "run_command") {
		const match = outputText.match(/Command exited with code (-?\d+)/i);
		const exitCode = match ? Number(match[1]) : undefined;
		let text = outputText;
		const marker = text.indexOf("Command output:");
		if (marker >= 0) text = text.slice(marker + "Command output:".length).replace(/^\r?\n/, "");
		else if (match) text = text.replace(/^Command exited with code -?\d+\.?\r?\n*/i, "");
		text = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
		const details: Record<string, unknown> = {};
		if (exitCode && exitCode !== 0) details.exitCode = exitCode;
		return { content: [{ type: "text", text }], details, ...(exitCode && exitCode !== 0 ? { isError: true } : {}) };
	}
	if (nativeName === "read_file" || nativeName === "view_file") {
		if (tool.before !== undefined) {
			const normalized = tool.before.replace(/\r\n/g, "\n");
			const all = normalized.replace(/\n$/, "").split("\n");
			const rawStart = pick(params, "StartLine", "start_line", "startLine", "Offset", "offset");
			const rawEnd = pick(params, "EndLine", "end_line", "endLine", "Limit", "limit");
			const start = typeof rawStart === "number" && rawStart > 0 ? Math.min(all.length, rawStart) : 1;
			const end = typeof rawEnd === "number" && rawEnd > 0 ? Math.min(all.length, rawEnd) : all.length;
			const lines = all.slice(start - 1, Math.max(start, end));
			const display = lines.join("\n");
			return {
				content: [{ type: "text", text: display }],
				details: {
					totalLines: all.length,
					rowPrefixes: false,
					fileSize: Buffer.byteLength(tool.before),
					displayContent: { text: display, startLine: start, lineNumbers: lines.map((_, index) => start + index) },
					...(path ? { resolvedPath: path } : {}),
				},
			};
		}
		return { content: [{ type: "text", text: outputText }], details: { path: shown } };
	}
	if (nativeName === "write_file" || nativeName === "write_to_file") {
		const content = after ?? tool.before ?? "";
		mapped.arguments = { path: shown, content };
		return {
			content: [{ type: "text", text: `Successfully wrote ${Buffer.byteLength(content)} bytes to ${shown}` }],
			details: { resolvedPath: path },
		};
	}
	if (
		nativeName === "edit_file" ||
		nativeName === "replace_file_content" ||
		nativeName === "multi_replace_file_content" ||
		nativeName === "sed_file"
	) {
		const before = tool.before ?? "";
		const afterText = after ?? "";
		const diff = ompLineDiff(shown, before, afterText);
		const blocks: { removed: string[]; added: string[] }[] = [];
		let block: { removed: string[]; added: string[] } | undefined;
		for (const row of diff.diff ? diff.diff.split("\n") : []) {
			const kind = row[0];
			if (kind !== "-" && kind !== "+") {
				block = undefined;
				continue;
			}
			if (!block) {
				block = { removed: [], added: [] };
				blocks.push(block);
			}
			const line = row.slice(row.indexOf("|") + 1);
			if (kind === "-") block.removed.push(line);
			else block.added.push(line);
		}
		const hash =
			blocks.length > 0
				? `@@:open ${shown}\n${blocks.map(entry => `@@:find\n${entry.removed.join("\n")}\n@@:rep\n${entry.added.join("\n")}`).join("\n")}\n`
				: `@@:open ${shown}\n`;
		mapped.arguments = { input: hash };
		const preview = afterText
			.replace(/\r\n/g, "\n")
			.replace(/\n$/, "")
			.split("\n")
			.map((line, index) => `${index + 1}:${line}`)
			.join("\n");
		return {
			content: [{ type: "text", text: `[${shown}]${preview ? `\n${preview}` : ""}` }],
			details: {
				diff: diff.diff,
				firstChangedLine: diff.firstChangedLine,
				op: "update",
				path,
				oldText: before,
				newText: afterText,
			},
		};
	}
	if (nativeName === "grep_search" || nativeName === "find_by_name" || nativeName === "list_dir") {
		const lines = outputText
			.replace(/\r\n/g, "\n")
			.split("\n")
			.map(line => line.trimEnd())
			.filter(Boolean);
		if (nativeName === "find_by_name" || nativeName === "list_dir") {
			const files = lines.map(line => line.replace(/^[-*]\s*/, "")).filter(line => /[/.A-Za-z0-9_-]/.test(line));
			return {
				content: [{ type: "text", text: outputText.replace(/\r\n/g, "\n").replace(/\n$/, "") }],
				details: { files, fileCount: files.length, ...(path ? { cwd } : {}) },
			};
		}
		const matchLines = lines.filter(line => /^\S+:\d+:/.test(line));
		const files = [...new Set(matchLines.map(line => line.split(":")[0]!.replace(/^\.\//, "")))];
		return {
			content: [{ type: "text", text: outputText.replace(/\r\n/g, "\n").replace(/\n$/, "") }],
			details: { matchCount: matchLines.length, fileCount: files.length, files, ...(path ? { cwd } : {}) },
		};
	}
	return {
		content: [{ type: "text", text: outputText }],
		...(pathTool && path ? { details: { resolvedPath: path } } : {}),
	};
}

export interface StartRunInput {
	session: string;
	prefix: string;
	account: AgyAccount;
	cwd: string;
	model: string;
	effort?: string;
	prompt: PromptPart[];
	replay?: string;
	previous?: string;
	readOnly: boolean;
	noTools: boolean;
	unlock: () => void;
	onPermissionDenied?(): void;
}

export class AgyStreamRun {
	readonly session: string;
	readonly prefix: string;
	readonly account: AgyAccount;
	readonly cwd: string;
	readonly events = new AsyncQueue<RunEvent>();
	conversationId = "";
	anyText = false;
	lastEmittedToolId: string | undefined;
	lastExecutedToolId: string | undefined;
	final: FinalResult | undefined;
	error: Error | undefined;
	canceled = false;
	paused = false;
	#child: Subprocess<"pipe", "pipe", "pipe"> | undefined;
	#unlock: (() => void) | undefined;
	#attachmentDir: string | undefined;
	#pending: PendingNativeTool[] = [];
	#createdIds: string[] = [];
	#stderrPromise: Promise<string> | undefined;
	#result: Record<string, unknown> | undefined;
	#started = false;
	#dbArgsUsed = new Map<string, number>();
	#dbStepBaseline = -1;
	#lastContextTokens = 0;
	#input: StartRunInput;

	constructor(input: StartRunInput) {
		this.session = input.session;
		this.prefix = input.prefix;
		this.account = input.account;
		this.cwd = input.cwd;
		this.#unlock = input.unlock;
		this.#input = input;
	}

	async start() {
		const input = this.#input;
		if (input.previous) this.#dbStepBaseline = this.#readDbMaxStep(input.previous);
		const materialized = await materializePrompt(input.prompt);
		this.#attachmentDir = materialized.dir;
		const promptText =
			!input.previous && input.replay ? `${input.replay}\n\n---\n\n${materialized.text}` : materialized.text;
		const args = [
			"--model",
			input.model,
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--disable-slash-commands",
		];
		if (input.effort) args.push("--effort", input.effort);
		if (input.previous) args.push("--conversation", input.previous);
		const readOnly = input.readOnly;
		if (readOnly) args.push("--sandbox");
		const agent = input.noTools ? "agy-chat" : readOnly ? "agy-readonly" : undefined;
		if (agent) args.push("--agent", agent);
		if (readOnly) {
			args.push(
				"--no-server",
				"--settings",
				JSON.stringify({
					agentMode: "",
					toolPermission: "proceed-in-sandbox",
					permissions: { deny: ["write_file(*)", "mcp(*)", "unsandboxed(*)"] },
				}),
			);
		}
		if (materialized.dir) args.push("--add-dir", materialized.dir);
		const invocation = agyInvocation(args, input.account.home);
		let cmd = invocation.cmd;
		if (readOnly) {
			const bwrap = Bun.which("bwrap");
			if (!bwrap) throw new Error("Read-only search requires bubblewrap to protect the workspace.");
			cmd = [bwrap, "--die-with-parent", "--dev-bind", "/", "/", "--ro-bind", this.cwd, this.cwd, "--", ...cmd];
		}
		const child = Bun.spawn(cmd, {
			...childProcessOptions(),
			cwd: this.cwd,
			env: invocation.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 60 * 60_000,
		});
		this.#child = child;
		this.#stderrPromise = Bun.readableStreamToText(child.stderr as ReadableStream<Uint8Array>);
		child.stdin!.write(`${JSON.stringify({ event: "user", message: { content: promptText } })}\n`);
		child.stdin!.end();
		this.#started = true;
		void this.#pump();
	}

	#pendingResult(error: string): NativeToolResult {
		return { content: [{ type: "text", text: error }], isError: true };
	}

	#handleLine(line: string) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(parsed)) return;
		const event = parsed;
		const eventName = typeof event.event === "string" ? event.event : "";
		if (eventName === "init" && typeof event.conversation_id === "string") {
			this.conversationId = event.conversation_id;
		}
		const update = isRecord(event.step_update) ? event.step_update : undefined;
		if (eventName === "step_update" && update) {
			const toolInfo = isRecord(update.tool_info) ? update.tool_info : undefined;
			if (typeof update.conversation_id === "string") this.conversationId = update.conversation_id;
			if (update.step_type === "agent_response") {
				if (typeof update.text_delta === "string" && update.text_delta) {
					this.anyText = true;
					this.events.push({ type: "text", delta: update.text_delta });
				}
				const usage = isRecord(update.usage) ? update.usage : undefined;
				if (update.state === "DONE" && usage) {
					const context =
						numberField(usage.input_tokens) +
						numberField(usage.cache_read_tokens) +
						numberField(usage.output_tokens);
					if (context > 0) this.#lastContextTokens = context;
				}
			} else if (update.step_type === "subagent") {
				const state = String(update.state ?? "").toUpperCase();
				if (state !== "DONE" && state !== "ERROR" && state !== "FAILED") return;
				const subagentInfo = isRecord(update.subagent_info) ? update.subagent_info : undefined;
				const specs = parseSubagentSpecs(subagentInfo?.subagents);
				if (!specs.length) return;
				const params = {
					subagents: specs.map(spec => ({
						type_name: spec.typeName,
						role: spec.role,
						initial_prompt: spec.prompt,
					})),
				};
				const mapped = mapNativeCall("invoke_subagent", params, this.cwd);
				if (!mapped) return;
				const id = `agy_${this.#input.session}_${++host.seq}_${randomUUID().slice(0, 8)}`;
				const failed = state === "ERROR" || state === "FAILED" || Boolean(toolInfo?.error);
				const names = subagentTaskNames(specs);
				const durationMs =
					typeof update.duration_seconds === "number" && Number.isFinite(update.duration_seconds)
						? Math.max(0, update.duration_seconds * 1000)
						: 0;
				const spawn = this.#subagentSpawnResult(specs, names, durationMs, failed);
				host.results.set(id, Promise.resolve(spawn));
				host.subagentMeta.set(id, {
					specs: specs.map((spec, index) => ({
						name: names[index]!,
						agent: spec.typeName,
						role: spec.role,
						prompt: spec.prompt,
						logPaths: this.#subagentLogPaths(spec.logUri),
					})),
				});
				this.#createdIds.push(id);
				this.lastExecutedToolId = id;
				this.events.push({
					type: "tool",
					call: { id, nativeName: "invoke_subagent", params, mapped, done: Promise.resolve(spawn) },
				});
				return;
			} else if (update.step_type === "tool") {
				const rawName = update.tool_name ?? toolInfo?.name;
				const nativeName = typeof rawName === "string" && /^[\w.:-]{1,96}$/.test(rawName) ? rawName : "tool";
				const rawParams = toolInfo?.parameters;
				const params = isRecord(rawParams) ? rawParams : {};
				const rawStepIndex = update.step_index;
				const stepIndex =
					typeof rawStepIndex === "number" && Number.isFinite(rawStepIndex) ? rawStepIndex : undefined;
				const state = String(update.state ?? "").toUpperCase();
				if (state === "ACTIVE") {
					if (nativeName === "update_steps") {
						const ops = translateTodoSteps(this.session, params);
						for (const op of ops) this.events.push({ type: "todo", op });
						return;
					}
					const mapped = mapNativeCall(nativeName, params, this.cwd);
					if (!mapped) return;
					this.pause();
					const dbArgs = mapped.defer ? this.#enrichDeferredCall(nativeName, params, mapped) : undefined;
					const id = `agy_${this.#input.session}_${++host.seq}_${randomUUID().slice(0, 8)}`;
					const done = Promise.withResolvers<NativeToolResult>();
					const pending: PendingNativeTool = {
						id,
						nativeName,
						params,
						mapped,
						cwd: this.cwd,
						stepIndex,
						dbArgs,
						before: readText(filePathOf(params, this.cwd)),
						resolve: done.resolve,
					};
					this.#pending.push(pending);
					this.#createdIds.push(id);
					host.results.set(id, done.promise);
					host.toolCalls.set(id, { id, nativeName, params, mapped, done: done.promise });
					host.resumes.set(id, () => {
						this.lastExecutedToolId = id;
						this.resume();
					});
					this.events.push({
						type: "tool",
						call: { id, nativeName, params, mapped, done: done.promise },
					});
				} else if (state === "DONE" || state === "ERROR" || state === "FAILED" || toolInfo?.error) {
					const exact =
						stepIndex === undefined
							? -1
							: this.#pending.findIndex(tool => tool.nativeName === nativeName && tool.stepIndex === stepIndex);
					const index = exact >= 0 ? exact : this.#pending.findIndex(tool => tool.nativeName === nativeName);
					if (index < 0) return;
					const tool = this.#pending.splice(index, 1)[0]!;
					const failed = state === "ERROR" || state === "FAILED" || Boolean(toolInfo?.error);
					const errorText = typeof toolInfo?.error === "string" ? toolInfo.error : "";
					const outputText = normalizeOutput(toolInfo?.output);
					const after = readText(filePathOf(tool.params, this.cwd));
					if (
						!failed &&
						(nativeName.endsWith("_file") || nativeName.endsWith("file_content") || nativeName === "sed_file")
					) {
						const dbArgs = tool.dbArgs ?? this.#takeDbArgs(nativeName, params);
						if (dbArgs) {
							const target = pick(dbArgs, "Target", "OldString", "Old", "Find");
							const replacement = pick(dbArgs, "Replacement", "NewString", "New", "Replace");
							if (
								typeof target === "string" &&
								typeof replacement === "string" &&
								after !== undefined &&
								(tool.before === undefined || tool.before === after)
							) {
								const at = after.indexOf(replacement);
								if (at >= 0 && at === after.lastIndexOf(replacement)) {
									tool.before = after.slice(0, at) + target + after.slice(at + replacement.length);
								}
							}
							if (nativeName === "write_file" || nativeName === "write_to_file") {
								const content = pick(dbArgs, "Content", "content");
								if (typeof content === "string" && after === undefined) tool.before = content;
							}
						}
					}
					tool.resolve(mapNativeResult(tool, outputText, failed, errorText, after));
				}
			}
		}
		if (eventName === "result" && isRecord(event.result)) {
			this.#result = event.result;
			if (typeof event.result.conversation_id === "string") this.conversationId = event.result.conversation_id;
			if (event.result.status !== "SUCCESS" && this.#child) {
				signalChildProcess(this.#child.pid, "SIGKILL");
			}
		}
	}

	async #pump() {
		const child = this.#child!;
		const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
					const line = buffer.slice(0, index).trim();
					buffer = buffer.slice(index + 1);
					if (line) this.#handleLine(line);
				}
			}
			buffer += decoder.decode();
			if (buffer.trim()) this.#handleLine(buffer.trim());
		} catch (error) {
			if (!this.canceled) {
				this.error = error instanceof Error ? error : new Error(String(error));
			}
		}
		let code = 0;
		let stderr = "";
		try {
			[code, stderr] = await Promise.all([child.exited, this.#stderrPromise ?? Promise.resolve("")]);
		} catch (error) {
			this.error ??= error instanceof Error ? error : new Error(String(error));
		}
		this.#releaseResources();
		if (this.canceled) {
			this.events.close();
			return;
		}
		const raw = this.#result;
		const status = raw?.status === "SUCCESS" && code === 0 ? "SUCCESS" : "ERROR";
		let errorMessage = "";
		if (status === "ERROR") {
			errorMessage =
				typeof raw?.error === "string"
					? raw.error
					: typeof raw?.message === "string"
						? raw.message
						: typeof raw?.response === "string" && raw.response.trim()
							? raw.response.trim()
							: raw
								? JSON.stringify(raw)
								: stderr.trim() || `agy exited with code ${code}`;
		}
		if (
			stderr &&
			/permissions\.allow|requires? (?:approval|permission)|permission (?:denied|required)|denied in headless/i.test(
				stderr,
			)
		) {
			this.#input.onPermissionDenied?.();
		}
		const usage = isRecord(raw?.usage) ? raw.usage : undefined;
		const input = numberField(usage?.input_tokens);
		const output = numberField(usage?.output_tokens);
		const rawStop = [raw?.stop_reason, raw?.finish_reason, raw?.reason].find(value => typeof value === "string");
		const stopReason = typeof rawStop === "string" && /max.?tokens|length/i.test(rawStop) ? "length" : "end_turn";
		const final: FinalResult = {
			status,
			response:
				typeof raw?.response === "string"
					? raw.response
					: typeof this.#result?.response === "string"
						? this.#result.response
						: undefined,
			error: errorMessage || undefined,
			sessionId: this.conversationId || (typeof raw?.conversation_id === "string" ? raw.conversation_id : ""),
			stopReason,
			contextTokens: this.#lastContextTokens || input || undefined,
			usage: usage
				? {
						inputTokens: input,
						outputTokens: output,
						cachedReadTokens: numberField(usage.cache_read_tokens),
						cachedWriteTokens: 0,
						totalTokens: numberField(usage.total_tokens) || input + output,
						thoughtTokens: numberField(usage.thinking_tokens),
					}
				: undefined,
			exitCode: code,
			stderr,
		};
		this.final = final;
		for (const tool of this.#pending.splice(0)) {
			tool.resolve(
				this.#pendingResult(
					status === "ERROR" ? errorMessage || "agy failed" : "agy ended before the tool finished.",
				),
			);
		}
		this.events.push({ type: "result", result: final });
		this.events.close();
	}

	#subagentLogPaths(logUri: string | undefined) {
		const raw = filePathOfUri(logUri);
		if (!raw) return [];
		const paths: string[] = [];
		const marker = "/.gemini/antigravity-cli/";
		const index = raw.indexOf(marker);
		if (index >= 0) {
			const rest = raw.slice(index + marker.length);
			paths.push(join(this.#input.account.home, ".gemini", "antigravity-cli", rest));
		}
		paths.push(raw);
		return [...new Set(paths)];
	}

	#subagentSpawnResult(
		specs: NativeSubagentSpec[],
		names: string[],
		durationMs: number,
		failed: boolean,
	): NativeToolResult {
		const results = specs.map((spec, index) => {
			const output = failed ? `${spec.role} failed to start.` : `Spawned ${spec.role} (${spec.typeName}).`;
			return {
				index,
				id: names[index]!,
				agent: spec.typeName,
				agentSource: "bundled",
				task: spec.prompt,
				assignment: spec.role,
				description: spec.role,
				exitCode: failed ? 1 : 0,
				output,
				stderr: failed ? output : "",
				truncated: false,
				durationMs,
				tokens: 0,
				requests: 0,
			};
		});
		const text = results.map(result => result.output).join("\n");
		return {
			content: [{ type: "text", text }],
			details: { projectAgentsDir: null, results, totalDurationMs: Math.round(durationMs) },
			isError: failed,
		};
	}

	#dbPath(conversationId: string) {
		return `${this.#input.account.home}/.gemini/antigravity-cli/conversations/${conversationId}.db`;
	}

	#readDbMaxStep(conversationId: string) {
		let db: Database | undefined;
		try {
			db = new Database(this.#dbPath(conversationId), { readonly: true });
			const row: unknown = db.query("select coalesce(max(idx), -1) as step from steps where step_type = 15").get();
			return isRecord(row) && typeof row.step === "number" ? row.step : -1;
		} catch {
			return -1;
		} finally {
			try {
				db?.close();
			} catch {}
		}
	}

	#enrichDeferredCall(nativeName: string, params: Record<string, unknown>, mapped: MappedCall) {
		const dbArgs = this.#takeDbArgs(nativeName, params);
		if (!dbArgs) return undefined;
		const path = filePathOf(params, this.cwd);
		const shown = path ? displayPath(path, this.cwd) : stringField(pick(params, "Path", "path"));
		if (nativeName === "write_file" || nativeName === "write_to_file") {
			const content = pick(dbArgs, "Content", "content");
			if (typeof content === "string") {
				mapped.arguments = { path: shown, content };
				mapped.defer = false;
			}
		} else {
			const target = pick(dbArgs, "Target", "OldString", "Old", "Find");
			const replacement = pick(dbArgs, "Replacement", "NewString", "New", "Replace");
			if (typeof target === "string" && typeof replacement === "string") {
				mapped.arguments = {
					input: `@@:open ${shown}\n@@:find\n${target}\n@@:rep\n${replacement}\n`,
				};
				mapped.defer = false;
			}
		}
		return dbArgs;
	}

	#takeDbArgs(nativeName: string, params: Record<string, unknown>) {
		if (!this.conversationId) return undefined;
		const path = filePathOf(params, this.cwd);
		const dbPath = this.#dbPath(this.conversationId);
		const objects: Record<string, unknown>[] = [];
		let db: Database | undefined;
		try {
			db = new Database(dbPath, { readonly: true });
			const rows: unknown[] = db
				.query("select step_payload from steps where step_type = 15 and idx > ? order by idx")
				.all(this.#dbStepBaseline);
			for (const row of rows) {
				if (!isRecord(row) || !(row.step_payload instanceof Uint8Array)) continue;
				objects.push(...extractJsonObjects(Buffer.from(row.step_payload).toString("utf8")));
			}
		} catch {
			return undefined;
		} finally {
			try {
				db?.close();
			} catch {}
		}
		const isEdit = nativeName.includes("edit") || nativeName.includes("replace") || nativeName === "sed_file";
		const wants = (obj: Record<string, unknown>) => {
			if (path && typeof obj.Path === "string" && resolve(this.cwd, obj.Path) !== path) return false;
			if (isEdit) return pick(obj, "Target", "OldString", "Old", "Find", "Edits") !== undefined;
			return pick(obj, "Content") !== undefined;
		};
		const seenCounts = new Map<string, number>();
		for (const obj of objects) {
			if (!wants(obj)) continue;
			const key = `${nativeName}:${JSON.stringify(obj)}`;
			const seen = seenCounts.get(key) ?? 0;
			seenCounts.set(key, seen + 1);
			const used = this.#dbArgsUsed.get(key) ?? 0;
			if (seen < used) continue;
			this.#dbArgsUsed.set(key, used + 1);
			return obj;
		}
		return undefined;
	}

	#releaseResources() {
		const unlock = this.#unlock;
		this.#unlock = undefined;
		if (unlock) unlock();
		if (this.#attachmentDir) {
			const dir = this.#attachmentDir;
			this.#attachmentDir = undefined;
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {}
		}
	}

	pause() {
		if (this.paused || this.canceled || !this.#child) return;
		signalChildProcess(this.#child.pid, "SIGSTOP");
		this.paused = true;
	}

	resume() {
		if (!this.paused || this.canceled || !this.#child) return;
		signalChildProcess(this.#child.pid, "SIGCONT");
		this.paused = false;
	}

	disposePending() {
		for (const id of this.#createdIds.splice(0)) {
			host.results.delete(id);
			host.toolCalls.delete(id);
			host.resumes.delete(id);
			host.subagentMeta.delete(id);
		}
	}

	hasPendingTool(id: string) {
		return this.#pending.some(tool => tool.id === id);
	}

	toolExecuted(id: string) {
		return this.lastExecutedToolId === id;
	}

	markToolExecuted(id: string) {
		this.lastExecutedToolId = id;
	}

	cancel(error = "Cancelled.") {
		if (this.canceled) return;
		this.canceled = true;
		this.events.close();
		if (this.#child) signalChildProcess(this.#child.pid, "SIGKILL");
		for (const tool of this.#pending.splice(0)) tool.resolve(this.#pendingResult(error));
		this.disposePending();
		if (!this.#started) this.#releaseResources();
	}

	async nextEvent(signal?: AbortSignal) {
		return await this.events.next(signal);
	}
}
