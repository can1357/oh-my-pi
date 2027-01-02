import type * as fsTypes from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { directoryIsEnterable, isEnoent, isRecord, logger, parseJsonlLenient, sanitizeText } from "@oh-my-pi/pi-utils";
import { resolveClaudePaths } from "../config/claude-paths";
import { recordForeignSessionImport } from "./foreign-session-import";
import {
	collectForeignJsonRecords,
	type ForeignJsonRecord,
	numberField,
	readForeignJsonRecords,
	stringField,
	timestampMs,
} from "./foreign-session-jsonl";
import { emptyForeignUsage, type ForeignSessionInfo, type ForeignSessionStore } from "./foreign-session-store";
import { ForeignToolTranslator } from "./foreign-tools";
import type { BashExecutionMessage } from "./messages";
import type { CustomMessageEntry, ModelChangeEntry, SessionEntry, SessionMessageEntry } from "./session-entries";
import { SessionManager } from "./session-manager";

interface ClaudeHistoryMetadata {
	firstMessage?: string;
	cwd?: string;
	created: number;
	modified: number;
	messageCount: number;
}

type ConvertedMessage =
	| {
			readonly message: UserMessage | AssistantMessage | ToolResultMessage;
			readonly suffix: string;
			/** A tool result's `toolUseResult`: what Claude recorded about it beyond its content. */
			readonly extra?: unknown;
	  }
	/** Text Claude Code added as a user turn itself (reminders, notices, commands): the model keeps it, the transcript hides it. */
	| { readonly context: (TextContent | ImageContent)[]; readonly suffix: string }
	| (BashModePart & { readonly suffix: string });

type BashModePart = { command: string } | { output: string; raw: string };

/** Claude writes a `!` command and its streams in separate user records, without an exit status. */
function bashModePart(text: string): BashModePart | undefined {
	if (!text.trimStart().startsWith("<bash-")) return undefined;
	const command = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/.exec(text);
	if (command) return { command: command[1]! };
	const streams = /^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>(?:\s*<bash-stderr>([\s\S]*)<\/bash-stderr>)?\s*$/.exec(
		text,
	);
	if (streams) {
		const stdout = streams[1]!;
		const stderr = streams[2] ?? "";
		const separator = stdout && stderr && !stdout.endsWith("\n") && !stderr.startsWith("\n") ? "\n" : "";
		return { output: stdout + separator + stderr, raw: text };
	}
	const stderr = /^\s*<bash-stderr>([\s\S]*)<\/bash-stderr>\s*$/.exec(text);
	return stderr ? { output: stderr[1]!, raw: text } : undefined;
}

function isBashInterruption(message: UserMessage): boolean {
	const { content } = message;
	const text =
		typeof content === "string"
			? content
			: content.length === 1 && content[0]?.type === "text"
				? content[0].text
				: undefined;
	return text === "[Request interrupted by user]";
}

function isoTimestamp(value: unknown, fallback: number): string {
	return new Date(timestampMs(value, fallback)).toISOString();
}

function cleanPreview(value: string): string | undefined {
	const cleaned = value.replace(/\s+/g, " ").trim();
	return cleaned.length > 0 ? cleaned : undefined;
}

/** Claude stores the user's `/rename` title beside the transcript in <sessionId>/custom-title.json. */
async function readTitleSidecar(transcript: string, sessionId: string): Promise<string | undefined> {
	try {
		const value: unknown = await Bun.file(path.join(path.dirname(transcript), sessionId, "custom-title.json")).json();
		if (!isRecord(value)) return undefined;
		const title = stringField(value, "customTitle");
		return title ? cleanPreview(sanitizeText(title)) : undefined;
	} catch {
		return undefined;
	}
}

async function readHistoryIndex(file: string): Promise<Map<string, ClaudeHistoryMetadata>> {
	const metadata = new Map<string, ClaudeHistoryMetadata>();
	try {
		for await (const { value } of readForeignJsonRecords(file)) {
			const id = stringField(value, "sessionId") ?? stringField(value, "session_id");
			const timestamp = timestampMs(value.timestamp ?? value.ts, 0);
			if (!id || timestamp <= 0) continue;
			const previous = metadata.get(id);
			const rawText = stringField(value, "display") ?? stringField(value, "text");
			const text = rawText ? cleanPreview(rawText) : undefined;
			const cwd = stringField(value, "project");
			if (!previous) {
				metadata.set(id, { created: timestamp, modified: timestamp, firstMessage: text, cwd, messageCount: 1 });
				continue;
			}
			if (timestamp < previous.created) {
				previous.created = timestamp;
				if (text) previous.firstMessage = text;
			}
			previous.modified = Math.max(previous.modified, timestamp);
			if (!previous.firstMessage && text) previous.firstMessage = text;
			previous.messageCount += 1;
			if (!previous.cwd && cwd) previous.cwd = cwd;
		}
	} catch {
		// History is an optional index; project files remain independently discoverable.
	}
	return metadata;
}

async function readRegisteredProjects(root: string): Promise<string[]> {
	const { configDir, configFile } = resolveClaudePaths();
	const config = root === configDir ? configFile : path.join(path.dirname(root), ".claude.json");
	try {
		const parsed: unknown = await Bun.file(config).json();
		if (!isRecord(parsed) || !isRecord(parsed.projects)) return [];
		const projects: string[] = [];
		for (const project in parsed.projects) {
			if (path.isAbsolute(project)) projects.push(project);
		}
		return projects;
	} catch {
		return [];
	}
}

/**
 * Claude Code encodes a project cwd into its `projects/` directory name by
 * replacing every non-alphanumeric character with `-`, on every platform
 * (`/home/x/my_app.v2` → `-home-x-my-app-v2`, `C:\Users\x` → `C--Users-x`).
 */
function encodeProjectDir(project: string): string {
	return project.replace(/[^a-zA-Z0-9]/g, "-");
}

function projectCwd(encoded: string, registered: readonly string[]): string {
	const exact = registered.find(project => encodeProjectDir(project) === encoded);
	if (exact) return exact;
	if (!encoded.startsWith("-")) return encoded;
	return encoded.replaceAll("-", path.sep);
}

const CLAUDE_CWD_PREFIX_BYTES = 64 * 1024;

/**
 * The working directory Claude recorded for a session, taken from the
 * transcript itself. Claude writes it on the first user record, so listing only
 * reads a bounded prefix and falls back to the encoded project directory when
 * that prefix has no cwd.
 */
async function recordedCwd(file: string): Promise<string | undefined> {
	const prefix = await Bun.file(file).slice(0, CLAUDE_CWD_PREFIX_BYTES).text();
	for (const value of parseJsonlLenient<unknown>(prefix)) {
		if (!isRecord(value)) continue;
		const cwd = stringField(value, "cwd");
		if (cwd) return cwd;
	}
	return undefined;
}

/** Session transcripts under `root`; a project directory that cannot be read is skipped and its error added to `errors`. */
async function projectFiles(root: string, errors: unknown[]): Promise<Array<{ file: string; cwd: string }>> {
	const registered = await readRegisteredProjects(root);
	const found: Array<{ file: string; cwd: string }> = [];
	for (const containerName of ["projects", ".projects"]) {
		const container = path.join(root, containerName);
		const projects = await fs.readdir(container, { withFileTypes: true }).catch(err => {
			if (!isEnoent(err)) {
				logger.warn("Failed to read Claude projects directory", { path: container, error: String(err) });
				errors.push(err);
			}
			return [];
		});
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const directory = path.join(container, project.name);
			const entries = await fs.readdir(directory, { withFileTypes: true }).catch(err => {
				if (!isEnoent(err)) {
					logger.warn("Failed to read Claude project directory", { path: directory, error: String(err) });
					errors.push(err);
				}
				return [];
			});
			const cwd = projectCwd(project.name, registered);
			for (const entry of entries) {
				if (entry.isFile() && entry.name.endsWith(".jsonl")) {
					found.push({ file: path.join(directory, entry.name), cwd });
				}
			}
		}
	}
	return found;
}

function imageContent(value: unknown): ImageContent | undefined {
	if (!isRecord(value) || value.type !== "image" || !isRecord(value.source)) return undefined;
	const data = stringField(value.source, "data");
	const mimeType = stringField(value.source, "media_type");
	return data && mimeType ? { type: "image", data, mimeType } : undefined;
}

function userPart(value: unknown): TextContent | ImageContent | undefined {
	if (!isRecord(value)) return undefined;
	if (value.type === "text" && typeof value.text === "string") return { type: "text", text: value.text };
	return imageContent(value);
}

/** The text and image parts of a content block list, other blocks dropped. */
function userParts(blocks: unknown[]): (TextContent | ImageContent)[] {
	const content: (TextContent | ImageContent)[] = [];
	for (const block of blocks) {
		const part = userPart(block);
		if (part) content.push(part);
	}
	return content;
}

/** Tags Claude Code wraps around what it adds to user turns: reminders, notices, IDE context, slash commands and their output. */
const HARNESS_TAGS: Readonly<Record<string, true>> = {
	"system-reminder": true,
	"command-name": true,
	"command-message": true,
	"command-args": true,
	"local-command-stdout": true,
	"local-command-stderr": true,
	"local-command-caveat": true,
	"task-notification": true,
	"user-prompt-submit-hook": true,
	ide_opened_file: true,
	ide_selection: true,
};
const OPENING_TAG = /^<([\w-]+)>/;

/** Whether text is nothing but harness-tagged blocks; a user's own text quoting such a tag is not. */
function isHarnessText(text: string): boolean {
	let rest = text.trim();
	if (!rest) return false;
	while (rest) {
		const tag = OPENING_TAG.exec(rest)?.[1];
		if (!tag || !HARNESS_TAGS[tag]) return false;
		const close = `</${tag}>`;
		const end = rest.indexOf(close);
		if (end < 0) return false;
		rest = rest.slice(end + close.length).trimStart();
	}
	return true;
}

const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

/**
 * A user text part as the import shows it: the user's own words; a slash command run with arguments, as typed
 * (`/name args`); or `undefined` for text Claude Code added itself.
 */
function userText(text: string): string | undefined {
	if (!isHarnessText(text)) return text;
	const name = COMMAND_NAME.exec(text)?.[1]?.trim();
	const args = COMMAND_ARGS.exec(text)?.[1]?.trim();
	if (!name || !args) return undefined;
	return `${name.startsWith("/") ? name : `/${name}`} ${args}`;
}

function toolResultContent(value: unknown): (TextContent | ImageContent)[] {
	if (typeof value === "string") return [{ type: "text", text: value }];
	if (!Array.isArray(value)) return [];
	return userParts(value);
}

function assistantContent(value: unknown): (TextContent | ThinkingContent | ToolCall)[] {
	if (!Array.isArray(value)) return [];
	const content: (TextContent | ThinkingContent | ToolCall)[] = [];
	for (const block of value) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			content.push({ type: "text", text: block.text });
		} else if (block.type === "thinking" && typeof block.thinking === "string") {
			const thinking: ThinkingContent = { type: "thinking", thinking: block.thinking };
			if (typeof block.signature === "string") thinking.thinkingSignature = block.signature;
			content.push(thinking);
		} else if (block.type === "tool_use") {
			const id = stringField(block, "id");
			const name = stringField(block, "name");
			if (!id || !name) continue;
			const argumentsValue = isRecord(block.input) ? block.input : {};
			content.push({ type: "toolCall", id, name, arguments: argumentsValue });
		}
	}
	return content;
}

function claudeUsage(value: unknown): Usage {
	if (!isRecord(value)) return emptyForeignUsage();
	const input = numberField(value, "input_tokens");
	const output = numberField(value, "output_tokens");
	const cacheRead = numberField(value, "cache_read_input_tokens");
	const cacheWrite = numberField(value, "cache_creation_input_tokens");
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function stopReason(value: unknown): AssistantMessage["stopReason"] {
	if (value === "tool_use") return "toolUse";
	if (value === "max_tokens") return "length";
	if (value === "end_turn" || value === "stop_sequence" || value === "pause_turn") return "stop";
	return value == null ? "stop" : "error";
}

/** One transcript record's messages; tool results stay unnamed until {@link ForeignToolTranslator} pairs them. */
function convertRecord(record: Record<string, unknown>, fallbackTimestamp: number): ConvertedMessage[] {
	if (
		(record.type !== "user" && record.type !== "assistant") ||
		record.isSidechain === true ||
		(record.isMeta === true && record.type !== "user")
	) {
		return [];
	}
	if (!isRecord(record.message)) return [];
	const timestamp = timestampMs(record.timestamp, fallbackTimestamp);
	if (record.type === "assistant") {
		const content = assistantContent(record.message.content);
		const errorMessage = stringField(record, "error");
		if (content.length === 0 && !errorMessage) return [];
		const model = stringField(record.message, "model") ?? "unknown";
		const message: AssistantMessage = {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model,
			usage: claudeUsage(record.message.usage),
			// An API-error record still carries a completed stop_reason, so the flag
			// beside it is the only thing that says the turn failed.
			stopReason: record.isApiErrorMessage === true ? "error" : stopReason(record.message.stop_reason),
			timestamp,
		};
		const responseId = stringField(record.message, "id");
		if (responseId) message.responseId = responseId;
		if (errorMessage) message.errorMessage = errorMessage;
		if (typeof record.apiErrorStatus === "number" && Number.isFinite(record.apiErrorStatus)) {
			message.errorStatus = record.apiErrorStatus;
		}
		return [{ message, suffix: "message" }];
	}
	const rawContent = record.message.content;
	// A meta turn (an expanded command, a caveat, a reminder) reached the model, but nobody typed it.
	if (record.isMeta === true) {
		const context: (TextContent | ImageContent)[] =
			typeof rawContent === "string"
				? rawContent
					? [{ type: "text", text: rawContent }]
					: []
				: Array.isArray(rawContent)
					? userParts(rawContent)
					: [];
		return context.length > 0 ? [{ context, suffix: "meta" }] : [];
	}
	if (typeof rawContent === "string") {
		if (!rawContent) return [];
		const bash = bashModePart(rawContent);
		if (bash) return [{ ...bash, suffix: "bash" }];
		const shown = userText(rawContent);
		return [
			shown === undefined
				? { context: [{ type: "text", text: rawContent }], suffix: "context" }
				: { message: { role: "user", content: shown, timestamp }, suffix: "message" },
		];
	}
	if (!Array.isArray(rawContent)) return [];
	const results: ConvertedMessage[] = [];
	// Consecutive text and image parts, all the user's or all Claude Code's.
	let content: (TextContent | ImageContent)[] = [];
	let contentStart = 0;
	let contentHidden = false;
	// `toolUseResult` describes the record's one tool result: beside several it cannot say whose it is.
	let toolResultCount = 0;
	for (const block of rawContent) if (isRecord(block) && block.type === "tool_result") toolResultCount++;
	const extra = toolResultCount === 1 ? record.toolUseResult : undefined;
	const flushContent = () => {
		if (content.length === 0) return;
		results.push(
			contentHidden
				? { context: content, suffix: `context-${contentStart}` }
				: { message: { role: "user", content, timestamp }, suffix: `user-${contentStart}` },
		);
		content = [];
	};
	for (let index = 0; index < rawContent.length; index += 1) {
		const block = rawContent[index];
		const part = userPart(block);
		if (part) {
			let shown: TextContent | ImageContent | undefined = part;
			if (part.type === "text") {
				const bash = bashModePart(part.text);
				if (bash) {
					flushContent();
					results.push({ ...bash, suffix: `bash-${index}` });
					continue;
				}
				const text = userText(part.text);
				shown = text === undefined ? undefined : text === part.text ? part : { type: "text", text };
			}
			const hidden = shown === undefined;
			if (hidden !== contentHidden) flushContent();
			if (content.length === 0) {
				contentStart = index;
				contentHidden = hidden;
			}
			content.push(shown ?? part);
			continue;
		}
		if (!isRecord(block) || block.type !== "tool_result") continue;
		const toolCallId = stringField(block, "tool_use_id");
		if (!toolCallId) continue;
		flushContent();
		const message: ToolResultMessage = {
			role: "toolResult",
			toolCallId,
			toolName: "unknown",
			content: toolResultContent(block.content),
			isError: block.is_error === true,
			timestamp,
		};
		results.push({ message, suffix: `tool-${index}`, extra });
	}
	flushContent();
	return results;
}

function uniqueEntryId(base: string, used: Set<string>): string {
	let id = base;
	let suffix = 2;
	while (used.has(id)) {
		id = `${base}-${suffix}`;
		suffix += 1;
	}
	used.add(id);
	return id;
}

/** Imports Claude Code JSONL sessions into non-persistent OMP session managers. */
export class ClaudeSessionStore implements ForeignSessionStore {
	readonly source = "claude";
	readonly #root: string;

	/** Creates a store rooted at Claude's data directory, or at a fixture root when supplied. */
	constructor(root: string = resolveClaudePaths().configDir) {
		this.#root = path.resolve(root);
	}

	/** Lists Claude sessions, reading a bounded transcript prefix only when indexed cwd metadata is absent. */
	async list(): Promise<ForeignSessionInfo[]> {
		const errors: unknown[] = [];
		const [history, files] = await Promise.all([
			readHistoryIndex(path.join(this.#root, "history.jsonl")),
			projectFiles(this.#root, errors),
		]);
		const sessions: ForeignSessionInfo[] = [];
		for (const item of files) {
			try {
				const stats = await fs.stat(item.file);
				const id = path.basename(item.file, ".jsonl");
				const indexed = history.get(id);
				const createdMs = indexed?.created ?? (stats.birthtimeMs || stats.ctimeMs || stats.mtimeMs);
				const modifiedMs = Math.max(indexed?.modified ?? 0, stats.mtimeMs);
				sessions.push({
					source: this.source,
					id,
					path: item.file,
					cwd: indexed?.cwd ?? (await recordedCwd(item.file)) ?? item.cwd,
					title: await readTitleSidecar(item.file, id),
					created: new Date(createdMs),
					modified: new Date(modifiedMs),
					firstMessage: indexed?.firstMessage,
					messageCount: indexed?.messageCount,
				});
			} catch {
				// Files may disappear while Claude rotates its session store.
			}
		}
		// An unreadable directory must not pass for having no sessions.
		if (sessions.length === 0 && errors.length > 0) throw errors[0];
		return sessions.sort(
			(left, right) => right.modified.getTime() - left.modified.getTime() || left.path.localeCompare(right.path),
		);
	}

	/** Loads and converts a Claude transcript while preserving its source tree and timestamps. */
	async load(info: ForeignSessionInfo): Promise<SessionManager> {
		if (info.source !== this.source) throw new Error(`Cannot load ${info.source} session with ClaudeSessionStore`);
		return (await this.#loadTranscript(info.path, info.cwd, info.title)).manager;
	}

	/** Import one explicit transcript into an existing directory without starting a turn. */
	async importTranscript(
		transcript: string,
		cwd: string,
		options?: { sessionDir?: string; suppressBreadcrumb?: boolean },
	): Promise<SessionManager> {
		const file = path.resolve(transcript);
		const destination = path.resolve(cwd);
		if (path.extname(file) !== ".jsonl") throw new Error(`Not a Claude transcript file: ${file}`);
		// The session adopts this directory as its cwd, so it must be one the process can enter.
		if (!(await directoryIsEnterable(destination))) {
			throw new Error(`Working directory is missing or cannot be entered: ${destination}`);
		}
		const id = path.basename(file, ".jsonl");
		const { manager, sourceCwd } = await this.#loadTranscript(file, destination, await readTitleSidecar(file, id));
		if (!manager.getEntries().some(entry => entry.type === "message")) {
			throw new Error(`No conversation messages in Claude transcript: ${file}`);
		}
		recordForeignSessionImport(manager, { source: this.source, id, path: file, cwd: sourceCwd });
		await manager.moveTo(destination, options?.sessionDir);
		return manager.persistCopy(options);
	}

	async #loadTranscript(
		file: string,
		fallbackCwd: string,
		listedTitle?: string,
	): Promise<{ manager: SessionManager; sourceCwd?: string }> {
		let records: ForeignJsonRecord[];
		let stats: fsTypes.Stats;
		try {
			stats = await fs.stat(file);
			if (!stats.isFile()) throw new Error("Expected a regular file");
			records = await collectForeignJsonRecords(file);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Unable to read Claude transcript ${file}: ${detail}`);
		}
		if (records.length === 0 && stats.size > 0)
			throw new Error(`Claude transcript ${file} contains no readable records`);

		const sourceParents = new Map<string, string | null>();
		let sourceCwd: string | undefined;
		let sourceTitle: string | undefined;
		let aiTitle: string | undefined;
		for (const { value } of records) {
			const uuid = stringField(value, "uuid");
			if (uuid) sourceParents.set(uuid, stringField(value, "parentUuid") ?? null);
			if (!sourceCwd) sourceCwd = stringField(value, "cwd");
			if (value.type === "custom-title") sourceTitle = stringField(value, "customTitle") ?? sourceTitle;
			if (value.type === "ai-title") aiTitle = stringField(value, "aiTitle") ?? aiTitle;
		}

		const manager = SessionManager.inMemory(sourceCwd ?? fallbackCwd);
		const sourceTails = new Map<string, string>();
		const usedIds = new Set<string>();
		const tools = new ForeignToolTranslator(this.source);
		const inputs = new Map<
			string,
			{ message: BashExecutionMessage; parentId: string | null; folded: boolean; referenced: boolean }
		>();
		const staged: SessionEntry[] = [];
		// Once a `!` input appears, defer ingestion: one branch can finish it while another keeps the bare command.
		const ingest = (entry: SessionEntry) => {
			if (!inputs.size) {
				manager.ingestReplicatedEntry(entry);
				return;
			}
			const input = entry.parentId && inputs.get(entry.parentId);
			if (input) input.referenced = true;
			staged.push(entry);
		};
		let lastModel: string | undefined;
		let synthetic = 0;
		const resolveParent = (sourceId: string | undefined): string | null => {
			const seen = new Set<string>();
			let cursor = sourceId;
			while (cursor && !seen.has(cursor)) {
				seen.add(cursor);
				const retained = sourceTails.get(cursor);
				if (retained) return retained;
				cursor = sourceParents.get(cursor) ?? undefined;
			}
			return null;
		};

		for (const { value, line } of records) {
			const converted = convertRecord(value, stats.mtimeMs);
			if (converted.length === 0) continue;
			const sourceUuid = stringField(value, "uuid") ?? `line-${line}`;
			let parentId = resolveParent(stringField(value, "parentUuid"));
			const timestamp = isoTimestamp(value.timestamp, stats.mtimeMs);
			if (value.type === "assistant" && isRecord(value.message)) {
				const model = stringField(value.message, "model");
				if (model && model !== "<synthetic>" && model !== lastModel) {
					const id = uniqueEntryId(`claude-${sourceUuid}-model`, usedIds);
					const entry: ModelChangeEntry = {
						type: "model_change",
						id,
						parentId,
						timestamp,
						model: `anthropic/${model}`,
					};
					ingest(entry);
					parentId = id;
					lastModel = model;
				}
			}
			for (const item of converted) {
				synthetic += 1;
				const id = uniqueEntryId(`claude-${sourceUuid}-${item.suffix}-${synthetic}`, usedIds);
				const parentInput = parentId ? inputs.get(parentId) : undefined;
				const cancelled =
					parentInput && "message" in item && item.message.role === "user" && isBashInterruption(item.message);
				let entry: SessionMessageEntry | CustomMessageEntry;
				if (parentInput && (cancelled || "output" in item)) {
					parentInput.folded = true;
					entry = {
						type: "message",
						id,
						parentId: parentInput.parentId,
						timestamp,
						message: {
							...parentInput.message,
							output: "output" in item ? item.output : "",
							cancelled: cancelled === true,
						},
					};
				} else if ("command" in item) {
					const message: BashExecutionMessage = {
						role: "bashExecution",
						command: item.command,
						output: "",
						exitCode: undefined,
						cancelled: false,
						truncated: false,
						timestamp: timestampMs(value.timestamp, stats.mtimeMs),
					};
					inputs.set(id, { message, parentId, folded: false, referenced: false });
					entry = { type: "message", id, parentId, timestamp, message };
				} else if ("message" in item) {
					entry = { type: "message", id, parentId, timestamp, message: tools.message(item.message, item.extra) };
				} else {
					// Orphaned shell output is context, not a command the user typed.
					entry = {
						type: "custom_message",
						id,
						parentId,
						timestamp,
						customType: "claude-context",
						content: "context" in item ? item.context : [{ type: "text", text: item.raw }],
						display: false,
					};
				}
				ingest(entry);
				parentId = id;
			}
			if (parentId) sourceTails.set(sourceUuid, parentId);
		}

		for (const entry of staged) {
			const input = inputs.get(entry.id);
			if (!input?.folded || input.referenced) manager.ingestReplicatedEntry(entry);
		}

		// The sidecar is rewritten on every /rename, so it outranks older transcript titles.
		const userTitle = listedTitle ?? sourceTitle;
		const title = userTitle ?? aiTitle;
		if (title) await manager.setSessionName(title, userTitle ? "user" : "auto");
		return { manager, sourceCwd };
	}
}
