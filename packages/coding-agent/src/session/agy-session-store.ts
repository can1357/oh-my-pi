import { Database } from "bun:sqlite";
import type * as fsTypes from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isEnoent, isRecord, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { MAX_IMAGE_INPUT_BYTES } from "../utils/image-input";
import { collectForeignJsonRecords } from "./foreign-session-jsonl";
import type { ForeignSessionInfo, ForeignSessionStore } from "./foreign-session-store";
import type {
	CompactionEntry,
	ModelChangeEntry,
	SessionMessageEntry,
	ThinkingLevelChangeEntry,
} from "./session-entries";
import { SessionManager } from "./session-manager";

interface AgySummaryRow {
	conversation_id: string;
	title: string;
	preview: string;
	step_count: number;
	last_modified_time: string;
	workspace_uris: string;
}

/** agy's own JSON export of a conversation, beside the protobuf store in `conversations/<id>.db`. */
const TRANSCRIPT_PATH = path.join(".system_generated", "logs", "transcript_full.jsonl");

/** agy wraps the typed prompt with local time and settings-change notes. */
const USER_REQUEST = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

/** agy names a model's effort variants `<model>-<level>` (`gemini-4-neon-high`). */
const EFFORT_SUFFIX = /^(.+)-(minimal|low|medium|high|xhigh)$/;

/**
 * Split an agy model value into the bundled `antigravity-cli` model and its effort. A bare id
 * runs at the model's default effort: agy's separate thought level is not in the transcript.
 */
function catalogModel(agyModel: string): { model: string; effort?: string } {
	const bare = getBundledModel("antigravity-cli", agyModel);
	if (bare) return { model: agyModel, effort: bare.thinking?.defaultLevel };
	const match = EFFORT_SUFFIX.exec(agyModel);
	if (match && getBundledModel("antigravity-cli", match[1])) return { model: match[1], effort: match[2] };
	return { model: agyModel };
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function workspaceCwd(uris: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(uris);
		const first = Array.isArray(parsed) ? parsed[0] : undefined;
		return typeof first === "string" && first.startsWith("file:") ? fileURLToPath(first) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The images a step attached. A transcript only vouches for agy's own captures, so reads are
 * limited to bounded regular image files directly inside the conversation's media directory.
 */
async function mediaContent(record: Record<string, unknown>, mediaDir: string | undefined): Promise<ImageContent[]> {
	if (!mediaDir || !Array.isArray(record.media)) return [];
	const images: ImageContent[] = [];
	for (const item of record.media) {
		if (!isRecord(item)) continue;
		const uri = stringField(item, "uri");
		if (!uri?.startsWith("file:")) continue;
		const image = await mediaImage(fileURLToPath(uri), mediaDir);
		if (image) images.push(image);
	}
	return images;
}

async function mediaImage(file: string, mediaDir: string): Promise<ImageContent | undefined> {
	let realFile: string;
	try {
		const stats = await fs.lstat(file);
		if (!stats.isFile() || stats.size > MAX_IMAGE_INPUT_BYTES) return undefined;
		realFile = await fs.realpath(file);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (path.dirname(realFile) !== mediaDir) return undefined;
	const bytes = await fs.readFile(realFile);
	const mimeType = parseImageMetadata(bytes)?.mimeType;
	return mimeType ? { type: "image", mimeType, data: bytes.toString("base64") } : undefined;
}

function usage(record: Record<string, unknown>): Usage {
	const input = numberField(record, "input_tokens") ?? 0;
	const output = numberField(record, "output_tokens") ?? 0;
	const cacheRead = numberField(record, "cache_read_tokens") ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantMessage(
	record: Record<string, unknown>,
	step: number,
	model: string,
	timestamp: number,
): AssistantMessage | undefined {
	const content: AssistantMessage["content"] = [];
	const thinking = stringField(record, "thinking");
	if (thinking) content.push({ type: "thinking", thinking } satisfies ThinkingContent);
	const text = stringField(record, "content");
	if (text) content.push({ type: "text", text } satisfies TextContent);
	const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
	for (const [index, call] of calls.entries()) {
		if (!isRecord(call)) continue;
		const name = stringField(call, "name");
		if (!name) continue;
		content.push({
			type: "toolCall",
			id: `agy-${step}-${index}`,
			name,
			arguments: isRecord(call.args) ? call.args : {},
		} satisfies ToolCall);
	}
	const errorMessage = stringField(record, "error");
	if (content.length === 0 && !errorMessage) return undefined;
	const failed = errorMessage !== undefined || record.status === "ERROR";
	const message: AssistantMessage = {
		role: "assistant",
		content,
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model,
		usage: usage(record),
		stopReason: failed ? "error" : content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
	};
	if (errorMessage) message.errorMessage = errorMessage;
	return message;
}

/** Imports Antigravity CLI (`agy`) conversations into non-persistent OMP session managers. */
export class AgySessionStore implements ForeignSessionStore {
	readonly source = "agy";
	readonly #root: string;

	/** Uses the supplied agy data root, or ~/.gemini/antigravity-cli by default. */
	constructor(root: string = path.join(os.homedir(), ".gemini", "antigravity-cli")) {
		this.#root = path.resolve(root);
	}

	/** Lists top-level agy conversations from agy's summary index; subagent conversations are skipped. */
	async list(): Promise<ForeignSessionInfo[]> {
		const databasePath = path.join(this.#root, "conversation_summaries.db");
		if (!(await Bun.file(databasePath).exists())) return [];
		const database = new Database(databasePath, { readonly: true });
		let rows: AgySummaryRow[];
		try {
			rows = database
				.query<AgySummaryRow, []>(
					"SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris FROM conversation_summaries WHERE nesting_depth = 0",
				)
				.all();
		} finally {
			database.close();
		}

		const sessions: ForeignSessionInfo[] = [];
		for (const row of rows) {
			const cwd = workspaceCwd(row.workspace_uris);
			if (!row.conversation_id || !cwd) continue;
			const transcript = path.join(this.#root, "brain", row.conversation_id, TRANSCRIPT_PATH);
			let stats: fsTypes.Stats;
			try {
				stats = await fs.stat(transcript);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			const modified = Date.parse(row.last_modified_time);
			sessions.push({
				source: this.source,
				id: row.conversation_id,
				path: transcript,
				cwd,
				title: row.title || undefined,
				created: new Date(stats.birthtimeMs || stats.mtimeMs),
				modified: new Date(Number.isFinite(modified) ? modified : stats.mtimeMs),
				messageCount: row.step_count,
				firstMessage: row.preview || undefined,
			});
		}
		return sessions.sort(
			(left, right) => right.modified.getTime() - left.modified.getTime() || left.id.localeCompare(right.id),
		);
	}

	/** Converts one agy transcript, pairing each tool call with the result steps that follow it in order. */
	async load(info: ForeignSessionInfo): Promise<SessionManager> {
		if (info.source !== this.source) throw new Error(`Cannot load ${info.source} session with AgySessionStore`);
		let records: Record<string, unknown>[];
		try {
			records = (await collectForeignJsonRecords(info.path)).map(record => record.value);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Unable to read Antigravity session ${info.id}: ${detail}`);
		}
		const steps = records
			.filter(record => numberField(record, "step_index") !== undefined)
			.sort((left, right) => (left.step_index as number) - (right.step_index as number));
		if (steps.length === 0) throw new Error(`Antigravity session ${info.id} contains no readable steps`);

		let mediaDir: string | undefined;
		try {
			mediaDir = await fs.realpath(path.join(path.dirname(info.path), "media"));
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		const manager = SessionManager.inMemory(info.cwd);
		let parentId: string | null = null;
		let lastAgyModel: string | undefined;
		let currentModel: string | undefined;
		let currentEffort: string | undefined;
		// The transcript may be a later copy, so its own timestamps outrank file metadata.
		let clock =
			steps.map(record => Date.parse(stringField(record, "created_at") ?? "")).find(Number.isFinite) ??
			info.created.getTime();
		// agy writes a call's results as the GENERIC steps directly after it, in call order.
		let pendingCalls: ToolCall[] = [];
		let previousStep: number | undefined;

		for (const record of steps) {
			const step = record.step_index as number;
			const follows = previousStep !== undefined && step === previousStep + 1;
			previousStep = step;
			const id = `agy-${step}`;
			const created = Date.parse(stringField(record, "created_at") ?? "");
			clock = Number.isFinite(created) ? Math.max(clock, created) : clock;
			const timestamp = new Date(clock).toISOString();
			let message: UserMessage | AssistantMessage | ToolResultMessage | undefined;

			if (record.type === "GENERIC") {
				// A missing or unreadable step breaks the positional pairing; leave the remaining calls unpaired.
				if (!follows) pendingCalls = [];
				const call = pendingCalls.shift();
				if (!call) continue;
				const text = stringField(record, "content") ?? stringField(record, "error") ?? "";
				message = {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text }, ...(await mediaContent(record, mediaDir))],
					isError: record.status === "ERROR" || record.status === "INVALID",
					timestamp: clock,
				};
			} else {
				pendingCalls = [];
				if (record.type === "USER_INPUT") {
					const raw = stringField(record, "content") ?? "";
					const text = USER_REQUEST.exec(raw)?.[1] ?? raw;
					const images = await mediaContent(record, mediaDir);
					if (text || images.length > 0) {
						const content: UserMessage["content"] = text ? [{ type: "text", text }, ...images] : images;
						message = { role: "user", content, timestamp: clock };
					}
				} else if (record.type === "SYSTEM_MESSAGE" || record.type === "ERROR_MESSAGE") {
					const text = stringField(record, "content");
					if (text)
						message = { role: "user", content: [{ type: "text", text }], synthetic: true, timestamp: clock };
				} else if (record.type === "PLANNER_RESPONSE") {
					const agyModel = stringField(record, "model");
					if (agyModel && agyModel !== lastAgyModel) {
						lastAgyModel = agyModel;
						const resolved = catalogModel(agyModel);
						if (resolved.model !== currentModel) {
							currentModel = resolved.model;
							const modelEntry: ModelChangeEntry = {
								type: "model_change",
								id: `${id}-model`,
								parentId,
								timestamp,
								model: `antigravity-cli/${resolved.model}`,
							};
							manager.ingestReplicatedEntry(modelEntry);
							parentId = modelEntry.id;
						}
						if (resolved.effort !== undefined && resolved.effort !== currentEffort) {
							currentEffort = resolved.effort;
							const thinkingEntry: ThinkingLevelChangeEntry = {
								type: "thinking_level_change",
								id: `${id}-thinking`,
								parentId,
								timestamp,
								thinkingLevel: resolved.effort,
								configured: resolved.effort,
							};
							manager.ingestReplicatedEntry(thinkingEntry);
							parentId = thinkingEntry.id;
						}
					}
					message = assistantMessage(record, step, currentModel ?? "unknown", clock);
					if (message) pendingCalls = message.content.filter(block => block.type === "toolCall");
				} else if (record.type === "CHECKPOINT") {
					const summary = stringField(record, "content");
					if (summary) {
						const tokens = usage(record);
						const compaction: CompactionEntry = {
							type: "compaction",
							id,
							parentId,
							timestamp,
							summary,
							shortSummary: "Imported Antigravity compaction",
							firstKeptEntryId: id,
							tokensBefore: tokens.input + tokens.cacheRead,
						};
						manager.ingestReplicatedEntry(compaction);
						parentId = id;
					}
					continue;
				}
			}
			if (!message) continue;
			const entry: SessionMessageEntry = { type: "message", id, parentId, timestamp, message };
			manager.ingestReplicatedEntry(entry);
			parentId = id;
		}

		if (info.title) await manager.setSessionName(info.title, "auto", "agy-import");
		return manager;
	}
}
