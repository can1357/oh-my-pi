import * as fs from "node:fs";
import { INTENT_FIELD, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type {
	ContentBlock,
	SessionNotification,
	SessionUpdate,
	ToolCall,
	ToolCallContent,
	ToolCallLocation,
	ToolKind,
} from "@oh-my-pi/pi-utils/acp";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../../internal-urls/router";
import { extractUriScheme } from "../../internal-urls/parse";
import type { SchemeSpec } from "../../internal-urls/types";
import type { AgentSessionEvent } from "../../session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../../session/async-job-delivery";
import type { AsyncResultDetails } from "../../ui/transcript/messages/async-cards";
import { resolveToCwd, splitPathAndSelPreferringLiteralSync } from "../../tools/path-utils";
import type { TodoStatus } from "../../tools/details/todo";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";

interface MessageProgress {
	textEmitted: boolean;
	thoughtEmitted: boolean;
}

export interface AcpEventMapperOptions {
	getMessageId?: (message: unknown) => string | undefined;
	getMessageProgress?: (message: unknown) => MessageProgress | undefined;
	getToolArgs?: (toolCallId: string) => unknown;
	resolveImageData?: (data: string, mimeType: string | undefined) => string;
	/**
	 * Session cwd. Tool call locations sent to ACP clients must be absolute
	 * (the editor host needs them to open or focus files). When provided,
	 * the mapper resolves raw `path`/`file`/etc. args against this cwd
	 * before emitting `ToolCallLocation` entries.
	 */
	cwd?: string;
}

interface ContentArrayContainer {
	content?: unknown;
}

interface DetailsContainer {
	details?: unknown;
}

interface TypedValue {
	type?: unknown;
}

interface TextLikeContent extends TypedValue {
	text?: unknown;
}

interface BinaryLikeContent extends TypedValue {
	data?: unknown;
	mimeType?: unknown;
}

interface PathContainer {
	path?: unknown;
}

interface ResolvedPathContainer {
	resolvedPath?: unknown;
}

interface OldPathContainer {
	oldPath?: unknown;
}

interface NewPathContainer {
	newPath?: unknown;
}

interface CommandContainer {
	command?: unknown;
}

interface EvalCellContainer {
	cells?: unknown;
}

interface EvalCellLike {
	language?: unknown;
	title?: unknown;
	code?: unknown;
}

interface PatternContainer {
	pattern?: unknown;
}

interface QueryContainer {
	query?: unknown;
}

interface ErrorMessageContainer {
	errorMessage?: unknown;
}

interface MessageContainer {
	message?: unknown;
}

interface ResourceLinkLikeContent extends TypedValue {
	uri?: unknown;
	name?: unknown;
	title?: unknown;
	description?: unknown;
	mimeType?: unknown;
	size?: unknown;
}

interface BlobResourceLike {
	uri?: unknown;
	blob?: unknown;
	mimeType?: unknown;
}

interface TextResourceLike {
	uri?: unknown;
	text?: unknown;
	mimeType?: unknown;
}

interface EmbeddedResourceLikeContent extends TypedValue {
	resource?: unknown;
}

interface TextMessageLike {
	role?: unknown;
}

const ACP_TEXT_LIMIT = 4_000;

/** Declared spec of the registered scheme a `write` call targets; undefined for file paths and other tools. */
function writeTargetSpec(toolName: string, args: unknown): SchemeSpec | undefined {
	if (toolName !== "write") return undefined;
	const path = extractStringProperty<PathContainer>(args, "path");
	if (!path) return undefined;
	const router = InternalUrlRouter.instance();
	const scheme = extractUriScheme(path);
	return scheme && router.canHandle(path) ? router.spec(scheme) : undefined;
}

/** Peer-to-peer messages (coordination-scoped writes) stay off the external ACP session stream. */
function isInternalAgentMessageTool(toolName: string, args: unknown): boolean {
	return writeTargetSpec(toolName, args)?.write?.scope === "coordination";
}

export function mapToolKind(toolName: string, args?: unknown): ToolKind {
	// A write to a device-backed URL (proc:// control) is an
	// action, not a file change — "edit" would make ACP clients render it as a
	// file modification to a nonexistent path (and auto-approve it under edit-tier policies). Reads
	// stay "read": fetching a URL's content is discovery.
	if (writeTargetSpec(toolName, args)?.backing === "device") return "execute";
	switch (toolName) {
		case "read":
			return "read";
		case "write":
		case "edit":
			return "edit";
		case "delete":
			return "delete";
		case "move":
			return "move";
		case "bash":
		case "shell":
		case "exec":
		case "eval":
			return "execute";
		case "grep":
		case "glob":
		case "ast_grep":
			return "search";
		case "web_search":
			return "fetch";
		case "todo":
			return "think";
		default:
			return "other";
	}
}

export function mapAgentSessionEventToAcpSessionUpdates(
	event: AgentSessionEvent,
	sessionId: string,
	options: AcpEventMapperOptions = {},
): SessionNotification[] {
	switch (event.type) {
		case "message_update":
			return mapAssistantMessageUpdate(event, sessionId, options);
		case "message_end": {
			const { message } = event;
			// Displayed custom notes (advisor, extension `display: true`) render as user-side
			// chunks, matching `session/load` replay; hidden ones stay model-only.
			if ((message.role === "custom" || message.role === "hookMessage") && message.display) {
				return buildUserMessageChunks(sessionId, displayedNoteContent(message), options.resolveImageData);
			}
			return mapAssistantMessageEnd(event, sessionId, options);
		}
		case "tool_execution_start": {
			if (isInternalAgentMessageTool(event.toolName, event.args)) return [];
			const update = buildToolCallStartUpdate({
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				intent: event.intent,
				cwd: options.cwd,
			});
			return [toSessionNotification(sessionId, update)];
		}
		case "tool_execution_update": {
			if (isInternalAgentMessageTool(event.toolName, event.args)) return [];
			const content = mergeToolUpdateContent(
				buildToolStartContent(event.toolName, event.args),
				extractToolCallContent(event.partialResult, options),
			);
			const update: SessionUpdate = {
				sessionUpdate: "tool_call_update",
				toolCallId: event.toolCallId,
				status: toolUpdateStatus(event.partialResult),
				rawOutput: event.partialResult,
			};
			if (content.length > 0) {
				update.content = content;
			}
			const locations = extractToolLocations(event.args, options.cwd, event.toolName);
			if (locations.length > 0) {
				update.locations = locations;
			}
			return [toSessionNotification(sessionId, update)];
		}
		case "tool_execution_end": {
			const args = getToolExecutionEndArgs(event, options);
			if (isInternalAgentMessageTool(event.toolName, args)) return [];
			const resultContent = [
				...extractDiffToolCallContent(event.result),
				...extractToolCallContent(event.result, options),
			];
			const content = mergeToolUpdateContent(buildToolStartContent(event.toolName, args), resultContent);
			const update: SessionUpdate = {
				sessionUpdate: "tool_call_update",
				toolCallId: event.toolCallId,
				status: event.isError ? "failed" : "completed",
				rawOutput: event.result,
			};
			if (content.length > 0) {
				update.content = content;
			}
			const locations = extractToolLocationsFromResult(event.result, options.cwd);
			if (locations.length > 0) {
				update.locations = locations;
			}
			const notifications = [toSessionNotification(sessionId, update)];
			const planUpdate = mapTodoResultToPlanUpdate(event);
			if (planUpdate) {
				notifications.push(toSessionNotification(sessionId, planUpdate));
			}
			return notifications;
		}
		case "todo_reminder": {
			const entries = event.todos.map(todo => ({
				content: todo.content,
				priority: "medium" as const,
				status: mapTodoStatus(todo.status),
			}));
			return [toSessionNotification(sessionId, { sessionUpdate: "plan", entries })];
		}
		case "todo_auto_clear":
			return [toSessionNotification(sessionId, { sessionUpdate: "plan", entries: [] })];
		case "todo_updated":
			return [toSessionNotification(sessionId, toPlanUpdate(event.phases))];
		case "guard_review": {
			// A review brackets the approval of a call the client already lists. `_meta.guard` names its
			// state; the standard status follows it for clients that read no `_meta`: reviewing and escalated
			// calls wait, an allowed one starts, a blocked one fails (its result then says why).
			if (event.phase === "start") {
				return [
					toSessionNotification(sessionId, {
						sessionUpdate: "tool_call_update",
						toolCallId: event.toolCallId,
						status: "pending",
						_meta: { guard: { state: "reviewing" } },
					}),
				];
			}
			const { outcome, rationale, risk, authorization } = event.verdict;
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "tool_call_update",
					toolCallId: event.toolCallId,
					status: outcome === "allow" ? "in_progress" : outcome === "deny" ? "failed" : "pending",
					_meta: {
						guard: {
							state: outcome === "allow" ? "allowed" : outcome === "deny" ? "blocked" : "escalated",
							rationale,
							...(risk && { risk }),
							...(authorization && { authorization }),
						},
					},
				}),
			];
		}
		default:
			return [];
	}
}

function mapAssistantMessageUpdate(
	event: Extract<AgentSessionEvent, { type: "message_update" }>,
	sessionId: string,
	options: AcpEventMapperOptions,
): SessionNotification[] {
	if (!isAssistantMessage(event.message)) {
		return [];
	}

	let sessionUpdate: "agent_message_chunk" | "agent_thought_chunk";
	let text: string;
	const progress = options.getMessageProgress?.(event.message);
	switch (event.assistantMessageEvent.type) {
		case "image_end":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: event.assistantMessageEvent.content,
					messageId: options.getMessageId?.(event.message),
				}),
			];
		case "text_delta":
			sessionUpdate = "agent_message_chunk";
			text = event.assistantMessageEvent.delta;
			if (text.length > 0 && progress) {
				progress.textEmitted = true;
			}
			break;
		case "thinking_delta": {
			const block = event.assistantMessageEvent.partial?.content?.[event.assistantMessageEvent.contentIndex];
			if (block?.type === "thinking" && !canonicalizeMessage(block.thinking)) return [];
			sessionUpdate = "agent_thought_chunk";
			text = event.assistantMessageEvent.delta;
			if (text.length > 0 && progress) {
				progress.thoughtEmitted = true;
			}
			break;
		}
		case "thinking_end": {
			// Narration streams as thinking; once its block closes as narration,
			// surface it as the reply it is.
			const block = event.assistantMessageEvent.partial?.content?.[event.assistantMessageEvent.contentIndex];
			if (block?.type !== "thinking" || !block.narration) return [];
			sessionUpdate = "agent_message_chunk";
			text = canonicalizeMessage(event.assistantMessageEvent.content);
			if (text.length > 0 && progress) {
				progress.textEmitted = true;
			}
			break;
		}
		case "done":
			if (progress?.textEmitted) {
				return [];
			}
			sessionUpdate = "agent_message_chunk";
			text = extractAssistantMessageText(event.assistantMessageEvent.message);
			if (text.length > 0 && progress) {
				progress.textEmitted = true;
			}
			break;
		case "error":
			sessionUpdate = "agent_message_chunk";
			text = event.assistantMessageEvent.error.errorMessage ?? "Unknown error";
			// The surfaced error is the message's visible text: keeps the
			// message_end / agent_end fallbacks from emitting again.
			if (text.length > 0 && progress) {
				progress.textEmitted = true;
			}
			break;
		default:
			return [];
	}
	if (text.length === 0) {
		return [];
	}

	const messageId = options.getMessageId?.(event.message);
	return [
		toSessionNotification(sessionId, {
			sessionUpdate,
			content: { type: "text", text },
			messageId,
		}),
	];
}

function mapAssistantMessageEnd(
	event: Extract<AgentSessionEvent, { type: "message_end" }>,
	sessionId: string,
	options: AcpEventMapperOptions,
): SessionNotification[] {
	if (!isAssistantMessage(event.message)) {
		return [];
	}
	const progress = options.getMessageProgress?.(event.message);
	if (!progress || progress.textEmitted) {
		return [];
	}
	const text = extractAssistantMessageText(event.message);
	if (text.length === 0) {
		return [];
	}
	progress.textEmitted = true;
	const messageId = options.getMessageId?.(event.message);
	return [
		toSessionNotification(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
			messageId,
		}),
	];
}

/** The tags around a note written for the model. */
const HARNESS_WRAPPER = /^\s*<(system-notice|system-reminder)>\s*([\s\S]*?)\s*<\/\1>\s*$/;

/**
 * What a client shows of a displayed custom message. Its content addresses the model; a finished
 * background job becomes one line per job, since its output is on the call's own card or in the
 * agent's answer, and any other note loses its harness tags.
 */
export function displayedNoteContent(message: { customType?: unknown; content?: unknown; details?: unknown }): unknown {
	// Written only by `buildAsyncResultBatchMessage`; older sessions lack `jobs` and fall through.
	const jobDetails =
		message.customType === ASYNC_RESULT_MESSAGE_TYPE
			? (message.details as AsyncResultDetails | undefined)
			: undefined;
	const summary = jobDetails?.jobs
		?.map(job => {
			const took = job.durationMs === undefined ? "" : ` after ${formatDuration(job.durationMs)}`;
			const outcome =
				job.status === "failed"
					? `failed${job.exitCode === undefined ? "" : ` (exit code ${job.exitCode})`}`
					: job.status === "cancelled"
						? "was cancelled"
						: "finished";
			return `Background job ${job.jobId} ${outcome}${took}${job.label ? `: ${job.label}` : ""}`;
		})
		.join("\n");
	const { content } = message;
	if (typeof content === "string") return summary || (HARNESS_WRAPPER.exec(content)?.[2] ?? content);
	if (!summary || !Array.isArray(content)) return content;
	return [{ type: "text", text: summary }, ...content.filter(block => getContentType(block) !== "text")];
}

/**
 * Wrap stored message content (a plain string or text/image blocks) as one
 * `user_message_chunk` per block under a shared fresh `messageId`. Used for
 * displayed custom messages both live and in `session/load` replay, and for
 * replayed user-side rows (prompts, `!` executions, compaction summaries).
 */
export function buildUserMessageChunks(
	sessionId: string,
	content: unknown,
	resolveImageData?: AcpEventMapperOptions["resolveImageData"],
): SessionNotification[] {
	const blocks: ContentBlock[] = [];
	if (typeof content === "string") {
		if (content.length > 0) blocks.push({ type: "text", text: content });
	} else if (Array.isArray(content)) {
		for (const item of content) {
			const type = getContentType(item);
			if (type === "text") {
				const text = extractStringProperty<TextLikeContent>(item, "text");
				if (text) blocks.push({ type: "text", text });
			} else if (type === "image") {
				const data = extractStringProperty<BinaryLikeContent>(item, "data");
				const mimeType = extractStringProperty<BinaryLikeContent>(item, "mimeType");
				if (data && mimeType)
					blocks.push({ type: "image", data: resolveImageData?.(data, mimeType) ?? data, mimeType });
			}
		}
	}
	const messageId = crypto.randomUUID();
	return blocks.map(block =>
		toSessionNotification(sessionId, { sessionUpdate: "user_message_chunk", content: block, messageId }),
	);
}

function toSessionNotification(sessionId: string, update: SessionUpdate): SessionNotification {
	return { sessionId, update };
}

const todoStatusMap: Record<TodoStatus, "pending" | "in_progress" | "completed"> = {
	pending: "pending",
	in_progress: "in_progress",
	completed: "completed",
	abandoned: "completed",
};

function mapTodoStatus(status: TodoStatus): "pending" | "in_progress" | "completed" {
	return todoStatusMap[status];
}

function mapTodoResultToPlanUpdate(
	event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
): SessionUpdate | undefined {
	if (event.toolName !== "todo" || event.isError) {
		return undefined;
	}
	const phases = extractTodoPhases(event.result);
	if (!Array.isArray(phases)) {
		return undefined;
	}
	return toPlanUpdate(phases);
}

function toPlanUpdate(phases: unknown[]): SessionUpdate {
	return {
		sessionUpdate: "plan",
		entries: extractTodoEntries(phases).map(todo => ({
			content: todo.content,
			priority: "medium" as const,
			status: mapTodoStatus(todo.status),
		})),
	};
}

function extractTodoPhases(result: unknown): unknown {
	if (typeof result !== "object" || result === null || !("details" in result)) {
		return undefined;
	}
	const details = (result as { details?: unknown }).details;
	if (typeof details !== "object" || details === null || !("phases" in details)) {
		return undefined;
	}
	return (details as { phases?: unknown }).phases;
}

function extractTodoEntries(phases: unknown[]): Array<{ content: string; status: TodoStatus }> {
	const entries: Array<{ content: string; status: TodoStatus }> = [];
	for (const phase of phases) {
		if (typeof phase !== "object" || phase === null || !("tasks" in phase)) {
			continue;
		}
		const tasks = (phase as { tasks?: unknown }).tasks;
		if (!Array.isArray(tasks)) {
			continue;
		}
		for (const task of tasks) {
			if (typeof task !== "object" || task === null || !("content" in task)) {
				continue;
			}
			const content = (task as { content?: unknown }).content;
			if (typeof content !== "string" || content.length === 0) {
				continue;
			}
			const status = (task as { status?: TodoStatus }).status;
			entries.push({ content, status: isTodoStatus(status) ? status : "pending" });
		}
	}
	return entries;
}

function isTodoStatus(status: unknown): status is TodoStatus {
	return status === "pending" || status === "in_progress" || status === "completed" || status === "abandoned";
}
export function buildToolCallStartUpdate(input: {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
	cwd?: string;
	status?: "pending" | "completed";
}): SessionUpdate {
	const intentLabel = resolveToolIntentLabel(input.args, input.intent);
	const update: ToolCall & { sessionUpdate: "tool_call" } = {
		sessionUpdate: "tool_call",
		toolCallId: input.toolCallId,
		name: input.toolName,
		title: buildToolTitle(input.toolName, input.args, intentLabel),
		kind: mapToolKind(input.toolName, input.args),
		status: input.status ?? "pending",
		rawInput: input.args,
	};
	// Titles prefer command/cell text, so the intent rides `_meta` for clients to show beside it.
	if (intentLabel) {
		update._meta = { ...update._meta, intent: intentLabel };
	}
	const content = buildToolStartContent(input.toolName, input.args);
	if (content.length > 0) {
		update.content = content;
	}
	const locations = extractToolLocations(input.args, input.cwd, input.toolName);
	if (locations.length > 0) {
		update.locations = locations;
	}
	return update;
}

export function normalizeReplayToolArguments(value: unknown): { args: unknown } {
	if (typeof value !== "string") {
		return { args: value ?? {} };
	}
	try {
		const parsed: unknown = JSON.parse(value);
		return { args: parsed };
	} catch {
		return { args: value };
	}
}

function getToolExecutionEndArgs(
	event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
	options: AcpEventMapperOptions,
): unknown {
	if ("args" in event) {
		return (event as { args?: unknown }).args;
	}
	return options.getToolArgs?.(event.toolCallId);
}

function buildToolStartContent(toolName: string, args: unknown): ToolCallContent[] {
	const text = buildToolStartText(toolName, args);
	return text ? [textToolCallContent(text)] : [];
}

function buildToolStartText(toolName: string, args: unknown): string | undefined {
	if (isCommandToolName(toolName)) {
		const command = extractStringProperty<CommandContainer>(args, "command");
		return command ? limitText(`$ ${command}`) : undefined;
	}
	if (toolName === "eval") {
		return buildEvalStartText(args);
	}
	return undefined;
}

function buildEvalStartText(args: unknown): string | undefined {
	if (typeof args !== "object" || args === null || Array.isArray(args)) {
		return undefined;
	}
	const container = args as EvalCellContainer & EvalCellLike;
	const cells = Array.isArray(container.cells)
		? container.cells
		: typeof container.code === "string"
			? [container]
			: [];
	if (cells.length === 0) {
		return undefined;
	}
	const lines: string[] = [];
	for (const cell of cells) {
		if (typeof cell !== "object" || cell === null || Array.isArray(cell)) {
			continue;
		}
		const language = extractStringProperty<EvalCellLike>(cell, "language") ?? "?";
		const title = extractStringProperty<EvalCellLike>(cell, "title");
		const code = extractStringProperty<EvalCellLike>(cell, "code");
		if (!code) {
			continue;
		}
		lines.push(title ? `[${language}] ${title}` : `[${language}]`, code);
	}
	return lines.length > 0 ? limitText(lines.join("\n")) : undefined;
}

function mergeToolUpdateContent(startContent: ToolCallContent[], resultContent: ToolCallContent[]): ToolCallContent[] {
	if (startContent.length === 0) {
		return resultContent;
	}
	const merged = [...startContent];
	for (const item of resultContent) {
		if (
			item.type === "content" &&
			item.content.type === "text" &&
			hasEquivalentTextContent(merged, item.content.text)
		) {
			continue;
		}
		merged.push(item);
	}
	return merged;
}

function isCommandToolName(toolName: string): boolean {
	return toolName === "bash" || toolName === "shell" || toolName === "exec";
}

/** The brief intent label omp's TUI shows for a call: the harness intent, else an `i` still in the args. */
function resolveToolIntentLabel(args: unknown, intent: string | undefined): string | undefined {
	const trimmedIntent =
		intent?.trim() || extractStringProperty<Record<typeof INTENT_FIELD, string>>(args, INTENT_FIELD)?.trim();
	return trimmedIntent ? toolIntentLabel(trimmedIntent).trim() || undefined : undefined;
}

function buildToolTitle(toolName: string, args: unknown, intentLabel: string | undefined): string {
	if (isCommandToolName(toolName)) {
		const commandText = buildToolStartText(toolName, args);
		if (commandText) return commandText;
	}
	if (toolName === "eval") {
		const evalText = buildEvalStartText(args);
		if (evalText) return evalText;
	}
	if (intentLabel) return intentLabel;

	const subject =
		extractStringProperty<PathContainer>(args, "path") ??
		extractStringProperty<CommandContainer>(args, "command") ??
		extractStringProperty<PatternContainer>(args, "pattern") ??
		extractStringProperty<QueryContainer>(args, "query");
	if (subject) {
		// Internal URLs (skill://react, help://read/sources, …) name their target fully;
		// prefixing the transport tool reads as a file write to a fake path.
		if (INTERNAL_URL_SUBJECT.test(subject)) return subject;
		return `${toolName}: ${subject}`;
	}

	return toolName;
}

/**
 * Resolve a single raw path against cwd for an ACP location. When `cwd` is
 * omitted we pass the value through unchanged (callers without session
 * context, e.g. some legacy entry points and tests); the ACP-side caller
 * always supplies cwd so notifications carry absolute paths.
 */
function toAcpLocationPath(value: string, cwd?: string): string {
	if (!cwd) return value;
	try {
		return resolveToCwd(value, cwd);
	} catch {
		return value;
	}
}

/**
 * Scheme-qualified subjects (`skill://`, `agent://`, `https://`, …) are not
 * local files: resolving them against cwd fabricates paths like
 * `/repo/skill:/react` and makes editors focus nonexistent files.
 */
const INTERNAL_URL_SUBJECT = /^[a-z][a-z0-9+.-]*:\/\//i;

function existingFileLocationPath(raw: string | undefined, cwd?: string): string | undefined {
	if (!raw || INTERNAL_URL_SUBJECT.test(raw)) return undefined;
	const resolved = toAcpLocationPath(raw, cwd);
	try {
		return fs.statSync(resolved).isFile() ? resolved : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Return the single existing file represented by a `read` argument.
 *
 * ACP locations are editor navigation targets, not tool inputs. Read inputs may
 * name selectors, delimited paths, globs, directories, archive members, or
 * internal resources, so only a path that resolves to a regular file is safe
 * to publish. Literal selector-shaped filenames retain read-tool precedence.
 */
function readLocationBasePath(
	raw: string | undefined,
	cwd: string | undefined,
	toolName: string | undefined,
): string | undefined {
	if (raw === undefined || toolName !== "read") return raw;
	if (!cwd || INTERNAL_URL_SUBJECT.test(raw)) return undefined;

	const candidate = splitPathAndSelPreferringLiteralSync(raw, cwd).path;
	return existingFileLocationPath(candidate, cwd);
}

function extractToolLocations(args: unknown, cwd?: string, toolName?: string): ToolCallLocation[] {
	const locations: ToolCallLocation[] = [];
	const seen = new Set<string>();
	const pushPath = (raw: string | undefined) => {
		if (!raw || INTERNAL_URL_SUBJECT.test(raw)) return;
		const path = toAcpLocationPath(raw, cwd);
		if (seen.has(path)) return;
		seen.add(path);
		locations.push({ path });
	};

	pushPath(readLocationBasePath(extractStringProperty<PathContainer>(args, "path"), cwd, toolName));
	pushPath(extractStringProperty<OldPathContainer>(args, "oldPath"));
	pushPath(extractStringProperty<NewPathContainer>(args, "newPath"));

	return locations;
}

/** Pull locations from a tool result's details (e.g. EditToolDetails.perFileResults[].path). */
function extractToolLocationsFromResult(result: unknown, cwd?: string): ToolCallLocation[] {
	if (typeof result !== "object" || result === null) return [];
	const details = (result as { details?: unknown }).details;
	if (typeof details !== "object" || details === null) return [];
	const direct = extractToolLocations(details, cwd);
	const detailsLine = "firstChangedLine" in details ? details.firstChangedLine : undefined;
	if (typeof detailsLine === "number" && detailsLine > 0) {
		for (const location of direct) location.line = detailsLine;
	}
	const resolvedFile = existingFileLocationPath(
		extractStringProperty<ResolvedPathContainer>(details, "resolvedPath"),
		cwd,
	);
	if (resolvedFile && !direct.some(location => location.path === resolvedFile)) {
		direct.push({ path: resolvedFile });
	}
	const perFile = (details as { perFileResults?: unknown }).perFileResults;
	if (!Array.isArray(perFile)) {
		return direct;
	}
	const seen = new Set(direct.map(loc => loc.path));
	const locations = [...direct];
	for (const entry of perFile) {
		const raw = extractStringProperty<PathContainer>(entry, "path");
		if (!raw) continue;
		const path = toAcpLocationPath(raw, cwd);
		if (seen.has(path)) continue;
		seen.add(path);
		if (typeof entry === "object" && entry !== null && "firstChangedLine" in entry) {
			const entryLine = entry.firstChangedLine;
			if (typeof entryLine === "number" && entryLine > 0) {
				locations.push({ path, line: entryLine });
				continue;
			}
		}
		locations.push({ path });
	}
	return locations;
}

/** Emit a `diff` ToolCallContent for each per-file edit result that carries oldText/newText. */
function extractDiffToolCallContent(result: unknown): ToolCallContent[] {
	if (typeof result !== "object" || result === null) return [];
	const details = (result as { details?: unknown }).details;
	if (typeof details !== "object" || details === null) return [];
	const blocks: ToolCallContent[] = [];
	const perFile = (details as { perFileResults?: unknown }).perFileResults;
	const entries: unknown[] = Array.isArray(perFile) ? perFile : [details];
	for (const entry of entries) {
		const block = buildDiffContent(entry);
		if (block) blocks.push(block);
	}
	return blocks;
}

function buildDiffContent(entry: unknown): ToolCallContent | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const candidate = entry as { path?: unknown; oldText?: unknown; newText?: unknown; isError?: unknown };
	if (candidate.isError === true) return undefined;
	const path = typeof candidate.path === "string" && candidate.path.length > 0 ? candidate.path : undefined;
	if (!path) return undefined;
	const oldText = typeof candidate.oldText === "string" ? candidate.oldText : undefined;
	const newText = typeof candidate.newText === "string" ? candidate.newText : undefined;
	if (oldText === undefined && newText === undefined) return undefined;
	return {
		type: "diff",
		path,
		oldText: oldText ?? null,
		newText: newText ?? "",
	};
}

interface AsyncJobContainer {
	async?: unknown;
}

interface AsyncStateContainer {
	state?: unknown;
}

/**
 * Status of a `tool_execution_update` frame: the settled frame of a call's
 * background job (`details.async.state` completed, failed or cancelled, sent
 * after the call returned) settles the call; any other frame is progress.
 */
function toolUpdateStatus(partialResult: unknown): "in_progress" | "completed" | "failed" {
	if (typeof partialResult !== "object" || partialResult === null) return "in_progress";
	const details = (partialResult as DetailsContainer).details;
	if (typeof details !== "object" || details === null) return "in_progress";
	const state = extractStringProperty<AsyncStateContainer>((details as AsyncJobContainer).async, "state");
	if (state === "completed") return "completed";
	return state === "failed" || state === "cancelled" ? "failed" : "in_progress";
}

function extractToolCallContent(value: unknown, options: AcpEventMapperOptions): ToolCallContent[] {
	const richContent = extractStructuredToolCallContent(value, options);
	const detailsImageContent = extractDetailsImageToolCallContent(value, options, richContent);
	const content = [...richContent, ...detailsImageContent];
	const fallbackText = extractReadableText(value);
	if (!fallbackText) {
		return content;
	}
	if (hasEquivalentTextContent(content, fallbackText)) {
		return content;
	}
	return [...content, textToolCallContent(fallbackText)];
}

function extractStructuredToolCallContent(value: unknown, options: AcpEventMapperOptions): ToolCallContent[] {
	const blocks = getContentBlocks(value);
	if (!blocks) {
		return [];
	}

	const content: ToolCallContent[] = [];
	for (const block of blocks) {
		const toolCallContent = toToolCallContent(block, options);
		if (toolCallContent) {
			content.push(toolCallContent);
		}
	}
	return content;
}

function getContentBlocks(value: unknown): unknown[] | undefined {
	if (Array.isArray(value)) {
		return value;
	}
	if (typeof value !== "object" || value === null || !("content" in value)) {
		return undefined;
	}
	const content = (value as ContentArrayContainer).content;
	return Array.isArray(content) ? content : undefined;
}

function toToolCallContent(value: unknown, options: AcpEventMapperOptions): ToolCallContent | undefined {
	const type = getContentType(value);
	if (!type) {
		return undefined;
	}

	switch (type) {
		case "text": {
			const text = extractStructuredText(value);
			return text ? textToolCallContent(text) : undefined;
		}
		case "image":
		case "audio":
			return binaryToolCallContent(type, value, options);
		case "resource_link": {
			const uri = extractStringProperty<ResourceLinkLikeContent>(value, "uri");
			const name = extractStringProperty<ResourceLinkLikeContent>(value, "name");
			if (!uri || !name) {
				return undefined;
			}
			const resourceLinkContent: {
				type: "resource_link";
				uri: string;
				name: string;
				title?: string;
				description?: string;
				mimeType?: string;
				size?: number;
			} = {
				type: "resource_link",
				uri,
				name,
			};
			const title = extractStringProperty<ResourceLinkLikeContent>(value, "title");
			if (title) {
				resourceLinkContent.title = title;
			}
			const description = extractStringProperty<ResourceLinkLikeContent>(value, "description");
			if (description) {
				resourceLinkContent.description = description;
			}
			const mimeType = extractStringProperty<ResourceLinkLikeContent>(value, "mimeType");
			if (mimeType) {
				resourceLinkContent.mimeType = mimeType;
			}
			const size = extractNumberProperty<ResourceLinkLikeContent>(value, "size");
			if (size !== undefined) {
				resourceLinkContent.size = size;
			}
			return {
				type: "content",
				content: resourceLinkContent,
			};
		}
		case "resource": {
			const resource = extractEmbeddedResource(value);
			return resource
				? {
						type: "content",
						content: {
							type: "resource",
							resource,
						},
					}
				: undefined;
		}
		default:
			return undefined;
	}
}

function binaryToolCallContent(
	type: "image" | "audio",
	value: unknown,
	options: AcpEventMapperOptions,
): ToolCallContent | undefined {
	const data = extractStringProperty<BinaryLikeContent>(value, "data");
	const mimeType = extractStringProperty<BinaryLikeContent>(value, "mimeType");
	if (!data || !mimeType) {
		return undefined;
	}
	return {
		type: "content",
		content: {
			type,
			data: type === "image" ? (options.resolveImageData?.(data, mimeType) ?? data) : data,
			mimeType,
		},
	};
}

function extractDetailsImageToolCallContent(
	value: unknown,
	options: AcpEventMapperOptions,
	existing: ToolCallContent[],
): ToolCallContent[] {
	const images = extractDetailsImages(value);
	if (!images) {
		return [];
	}
	const seen = new Set(existing.map(imageContentKey).filter((key): key is string => key !== undefined));
	const content: ToolCallContent[] = [];
	for (const image of images) {
		const toolCallContent = binaryToolCallContent("image", image, options);
		const key = imageContentKey(toolCallContent);
		if (!toolCallContent || !key || seen.has(key)) {
			continue;
		}
		seen.add(key);
		content.push(toolCallContent);
	}
	return content;
}

function extractDetailsImages(value: unknown): unknown[] | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const details = (value as DetailsContainer).details;
	if (typeof details !== "object" || details === null) return undefined;
	const images = (details as { images?: unknown }).images;
	return Array.isArray(images) && images.length > 0 ? images : undefined;
}

function imageContentKey(value: ToolCallContent | undefined): string | undefined {
	if (value?.type !== "content" || value.content.type !== "image") {
		return undefined;
	}
	return `${value.content.mimeType}\u0000${value.content.data}`;
}

function extractEmbeddedResource(
	value: unknown,
): { uri: string; text: string; mimeType?: string } | { uri: string; blob: string; mimeType?: string } | undefined {
	if (typeof value !== "object" || value === null || !("resource" in value)) {
		return undefined;
	}

	const resource = (value as EmbeddedResourceLikeContent).resource;
	if (typeof resource !== "object" || resource === null) {
		return undefined;
	}

	const uri = extractStringProperty<TextResourceLike>(resource, "uri");
	if (!uri) {
		return undefined;
	}

	const text = extractStringProperty<TextResourceLike>(resource, "text");
	if (text) {
		const mimeType = extractStringProperty<TextResourceLike>(resource, "mimeType");
		return mimeType ? { uri, text, mimeType } : { uri, text };
	}

	const blob = extractStringProperty<BlobResourceLike>(resource, "blob");
	if (!blob) {
		return undefined;
	}
	const mimeType = extractStringProperty<BlobResourceLike>(resource, "mimeType");
	return mimeType ? { uri, blob, mimeType } : { uri, blob };
}

function textToolCallContent(text: string): ToolCallContent {
	return {
		type: "content",
		content: {
			type: "text",
			text,
		},
	};
}

function hasEquivalentTextContent(content: ToolCallContent[], text: string): boolean {
	return content.some(item => item.type === "content" && item.content.type === "text" && item.content.text === text);
}

function extractReadableText(value: unknown): string | undefined {
	if (typeof value === "string") {
		return normalizeText(value);
	}
	if (value instanceof Error) {
		return normalizeText(value.message);
	}
	if (typeof value !== "object" || value === null) {
		return undefined;
	}

	const directText =
		extractStringProperty<TextLikeContent>(value, "text") ??
		extractStringProperty<ErrorMessageContainer>(value, "errorMessage") ??
		extractStringProperty<MessageContainer>(value, "message");
	if (directText) {
		return normalizeText(directText);
	}

	const contentBlocks = getContentBlocks(value);
	if (contentBlocks) {
		const text = contentBlocks
			.map(block => extractStructuredText(block))
			.filter((chunk): chunk is string => typeof chunk === "string" && chunk.length > 0)
			.join("\n");
		if (text.length > 0) {
			return normalizeText(text);
		}
		// A structured result envelope (`{ content: [...] }`) whose blocks carry no
		// plain text has nothing readable to surface, and its data already rides the
		// ACP frame as `rawOutput`. Serializing the whole envelope to JSON would just
		// render a raw blob as the tool row (e.g. wait progress, issue #9511), so
		// stop here instead of falling through to the JSON fallback.
		return undefined;
	}
	if (extractDetailsImages(value)) {
		return undefined;
	}
	const serialized = safeJsonStringify(value);
	return normalizeText(serialized);
}

export function extractAssistantMessageText(value: unknown): string {
	if (typeof value !== "object" || value === null || !("content" in value)) {
		return "";
	}
	const content = (value as ContentArrayContainer).content;
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map(block => extractStructuredText(block))
		.filter((chunk): chunk is string => typeof chunk === "string" && chunk.length > 0)
		.join("\n");
}

function extractStructuredText(value: unknown): string | undefined {
	const text = extractStringProperty<TextLikeContent>(value, "text");
	if (!text) {
		return undefined;
	}
	return limitText(text);
}

function getContentType(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || !("type" in value)) {
		return undefined;
	}
	const type = (value as TypedValue).type;
	return typeof type === "string" ? type : undefined;
}

function extractStringProperty<T extends object>(value: unknown, key: keyof T): string | undefined {
	if (typeof value !== "object" || value === null || !(key in value)) {
		return undefined;
	}
	const property = (value as T)[key];
	return typeof property === "string" && property.length > 0 ? property : undefined;
}

function extractNumberProperty<T extends object>(value: unknown, key: keyof T): number | undefined {
	if (typeof value !== "object" || value === null || !(key in value)) {
		return undefined;
	}
	const property = (value as T)[key];
	return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

function isAssistantMessage(value: unknown): boolean {
	return (
		typeof value === "object" && value !== null && "role" in value && (value as TextMessageLike).role === "assistant"
	);
}

function normalizeText(text: string | undefined): string | undefined {
	if (!text) {
		return undefined;
	}
	const normalized = text.trim();
	return normalized.length > 0 ? limitText(normalized) : undefined;
}

function limitText(text: string): string {
	return text.length > ACP_TEXT_LIMIT ? `${text.slice(0, ACP_TEXT_LIMIT - 1)}…` : text;
}

function safeJsonStringify(value: unknown): string | undefined {
	try {
		return JSON.stringify(value);
	} catch {
		return undefined;
	}
}
