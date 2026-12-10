import type { Database } from "bun:sqlite";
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
import { type MessageCodec, type ProtoMessage, pb } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { collapseVariantId } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { $env, isEnoent, isRecord, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { openSqliteReadConnection } from "../tools/sqlite-reader";
import { MAX_IMAGE_INPUT_BYTES } from "../utils/image-input";
import { numberField, readForeignJsonRecords, stringField, timestampMs } from "./foreign-session-jsonl";
import { emptyForeignUsage, type ForeignSessionInfo, type ForeignSessionStore } from "./foreign-session-store";
import type {
	CompactionEntry,
	CustomMessageEntry,
	ModelChangeEntry,
	SessionEntry,
	SessionMessageEntry,
	ThinkingLevelChangeEntry,
} from "./session-entries";
import { SessionManager } from "./session-manager";

/**
 * Antigravity CLI (`agy`) conversations, as agy 1.5.27 stores them under its app
 * data dir (`<gemini dir>/antigravity-cli`):
 *
 * - `brain/<id>/.system_generated/logs/transcript_full.jsonl`: one
 *   `chatconverters.stepSummary` per step, holding the text agy sent the model
 *   for it. Every step type is already rendered there, so it is the content
 *   source. agy rolls it into `chunks/transcript_full/%08d.jsonl` (the
 *   top-level file is their concatenation) and writes a compact
 *   `transcript.jsonl` (long fields cut, argument values re-encoded as JSON
 *   strings).
 * - `conversation_summaries.db`: the conversation list, plus a
 *   `CascadeTrajectorySummary` protobuf (`raw_summary`) with the creation time,
 *   list visibility and fork parent.
 * - `conversations/<id>.db`: the protobuf trajectory, read only for the step
 *   range a compaction checkpoint covers.
 *
 * A step is logged once, when it finishes (backgrounded tools stay `RUNNING`),
 * so lines are in completion order. Tool results carry no call id: they are the
 * `MODEL` steps after a planner step, call `step_index - plannerIndex - 1`, the
 * rule agy's own swarm plugin uses.
 */

const APP_DATA_DIR = "antigravity-cli";
const FULL_TRANSCRIPT = "transcript_full.jsonl";
const COMPACT_TRANSCRIPT = "transcript.jsonl";
/** agy prefixes every tool output with bookkeeping, not output. */
const TOOL_OUTPUT_HEADER = /^(?:Step Id: \d+\n)?Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?/;
const USER_REQUEST = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/g;
const ANNOTATION_TITLE = /^title:\s*"((?:[^"\\]|\\.)*)"/m;
const FAILED_STATUSES: Record<string, true> = { ERROR: true, INVALID: true, CANCELED: true, INTERRUPTED: true };
/** `CortexStepType.CORTEX_STEP_TYPE_CHECKPOINT`, as stored in `steps.step_type`. */
const CHECKPOINT_STEP_TYPE = 23;
/** `CortexTrajectoryType.CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION`: never listed. */
const SIDE_QUESTION_TRAJECTORY = 22;
const PROVIDER = "antigravity-cli";

interface AgyTimestamp extends ProtoMessage {
	seconds: bigint;
	nanos: number;
}

interface AgySourceMetadata extends ProtoMessage {
	hideFromConversationList: boolean;
}

interface AgyTrajectoryMetadata extends ProtoMessage {
	parentConversationId: string;
	sourceMetadata?: AgySourceMetadata;
}

interface AgyTrajectorySummary extends ProtoMessage {
	createdTime?: AgyTimestamp;
	trajectoryMetadata?: AgyTrajectoryMetadata;
	trajectoryType: number;
	forkParentConversationId: string;
}

interface AgyCheckpoint extends ProtoMessage {
	includedStepIndexEnd?: number;
}

interface AgyStep extends ProtoMessage {
	checkpoint?: AgyCheckpoint;
}

const TimestampSchema: MessageCodec<AgyTimestamp> = pb<AgyTimestamp>("google.protobuf.Timestamp", [
	{ no: 1, name: "seconds", kind: "int64" },
	{ no: 2, name: "nanos", kind: "int32" },
]);
const SourceMetadataSchema: MessageCodec<AgySourceMetadata> = pb<AgySourceMetadata>("exa.cortex_pb.SourceMetadata", [
	{ no: 3, name: "hideFromConversationList", kind: "bool" },
]);
const TrajectoryMetadataSchema: MessageCodec<AgyTrajectoryMetadata> = pb<AgyTrajectoryMetadata>(
	"exa.cortex_pb.CortexTrajectoryMetadata",
	[
		{ no: 5, name: "parentConversationId", kind: "string" },
		{ no: 12, name: "sourceMetadata", kind: "message", T: () => SourceMetadataSchema },
	],
);
const TrajectorySummarySchema: MessageCodec<AgyTrajectorySummary> = pb<AgyTrajectorySummary>(
	"exa.jetski_cortex_pb.CascadeTrajectorySummary",
	[
		{ no: 7, name: "createdTime", kind: "message", T: () => TimestampSchema },
		{ no: 17, name: "trajectoryMetadata", kind: "message", T: () => TrajectoryMetadataSchema },
		{ no: 22, name: "trajectoryType", kind: "enum" },
		{ no: 24, name: "forkParentConversationId", kind: "string" },
	],
);
const CheckpointSchema: MessageCodec<AgyCheckpoint> = pb<AgyCheckpoint>("exa.cortex_pb.CortexStepCheckpoint", [
	{ no: 12, name: "includedStepIndexEnd", kind: "uint32", optional: true },
]);
const StepSchema: MessageCodec<AgyStep> = pb<AgyStep>("gemini_coder.Step", [
	{ no: 30, name: "checkpoint", kind: "message", T: () => CheckpointSchema },
]);

interface AgySummaryRow {
	conversation_id: string;
	title: string;
	preview: string;
	step_count: number;
	last_modified_time: string;
	workspace_uris: string;
	parent_conversation_id: string;
	raw_summary: Uint8Array | null;
}

interface AgyIndexEntry {
	title?: string;
	firstMessage?: string;
	cwd?: string;
	created?: number;
	modified?: number;
	messageCount?: number;
	forkedFrom?: string;
	hidden?: boolean;
}

interface Transcript {
	readonly path: string;
	readonly modified: number;
}

function cleanPreview(value: string | undefined): string | undefined {
	const cleaned = value?.replace(/\s+/g, " ").trim();
	return cleaned ? cleaned : undefined;
}

function fileUriPath(uri: string): string | undefined {
	try {
		return uri.startsWith("file:") ? fileURLToPath(uri) : undefined;
	} catch {
		return undefined;
	}
}

/** agy's app data dir: `--gemini-dir` (exported to plugins as ANTIGRAVITY_GEMINI_DIR, else ~/.gemini) + `antigravity-cli`. */
export function defaultAgyAppDataDir(): string {
	return path.join($env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini"), APP_DATA_DIR);
}

/** The first workspace folder agy recorded, as a local path. */
function workspaceCwd(value: string): string | undefined {
	try {
		const uris: unknown = JSON.parse(value);
		if (!Array.isArray(uris)) return undefined;
		for (const uri of uris) {
			const cwd = typeof uri === "string" ? fileUriPath(uri) : undefined;
			if (cwd) return cwd;
		}
	} catch {
		// A malformed index row still names its conversation.
	}
	return undefined;
}

function decodeSummary(value: Uint8Array | null): AgyTrajectorySummary | undefined {
	if (!value || value.byteLength === 0) return undefined;
	try {
		return TrajectorySummarySchema.decode(value);
	} catch {
		return undefined;
	}
}

/**
 * agy's background-synced conversation index. A row is hidden when agy hides it:
 * subagents (a parent), `run_workflow` agents (`hide_from_conversation_list`) and
 * side questions.
 */
async function readSummaryIndex(root: string, index: Map<string, AgyIndexEntry>): Promise<void> {
	let database: Database;
	try {
		database = await openSqliteReadConnection(path.join(root, "conversation_summaries.db"));
	} catch {
		return;
	}
	try {
		const rows = database
			.query<AgySummaryRow, []>(
				"SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, raw_summary FROM conversation_summaries",
			)
			.all();
		for (const row of rows) {
			if (!row.conversation_id) continue;
			const summary = decodeSummary(row.raw_summary);
			const created = summary?.createdTime
				? Number(summary.createdTime.seconds) * 1000 + Math.floor(summary.createdTime.nanos / 1e6)
				: 0;
			const modified = timestampMs(row.last_modified_time, 0);
			index.set(row.conversation_id, {
				title: cleanPreview(row.title),
				firstMessage: cleanPreview(row.preview),
				cwd: workspaceCwd(row.workspace_uris),
				created: created > 0 ? created : undefined,
				modified: modified > 0 ? modified : undefined,
				messageCount: row.step_count > 0 ? row.step_count : undefined,
				forkedFrom: summary?.forkParentConversationId || undefined,
				hidden:
					row.parent_conversation_id.length > 0 ||
					summary?.trajectoryMetadata?.sourceMetadata?.hideFromConversationList === true ||
					summary?.trajectoryType === SIDE_QUESTION_TRAJECTORY,
			});
		}
	} catch {
		// An older or locked index leaves the prompt history and transcripts to list from.
	} finally {
		database.close();
	}
}

/**
 * Whether agy hides a conversation its summary index does not know yet, from the
 * trajectory's own metadata: subagents name a parent, `run_workflow` agents set
 * `hide_from_conversation_list`. An unreadable trajectory lists.
 */
async function trajectoryHidden(root: string, id: string): Promise<boolean> {
	let database: Database;
	try {
		database = await openSqliteReadConnection(path.join(root, "conversations", `${id}.db`));
	} catch {
		return false;
	}
	try {
		const row = database
			.query<{ data: Uint8Array | null }, []>("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
			.get();
		if (!row?.data) return false;
		const metadata = TrajectoryMetadataSchema.decode(row.data);
		return metadata.parentConversationId.length > 0 || metadata.sourceMetadata?.hideFromConversationList === true;
	} catch {
		return false;
	} finally {
		database.close();
	}
}

/** Fills what the summary index lacks from agy's prompt history; it only names conversations the user prompted. */
async function readHistoryIndex(root: string, index: Map<string, AgyIndexEntry>): Promise<void> {
	try {
		for await (const { value } of readForeignJsonRecords(path.join(root, "history.jsonl"))) {
			const id = stringField(value, "conversationId");
			if (!id || value.type === "slash_command") continue;
			const timestamp = timestampMs(value.timestamp, 0);
			let entry = index.get(id);
			if (!entry) {
				entry = {};
				index.set(id, entry);
			}
			entry.firstMessage ??= cleanPreview(stringField(value, "display"));
			entry.cwd ??= stringField(value, "workspace");
			if (timestamp > (entry.modified ?? 0)) entry.modified = timestamp;
		}
	} catch {
		// No history yet.
	}
}

async function readAnnotationTitle(root: string, id: string): Promise<string | undefined> {
	let text: string;
	try {
		text = await Bun.file(path.join(root, "annotations", `${id}.pbtxt`)).text();
	} catch {
		return undefined;
	}
	const quoted = ANNOTATION_TITLE.exec(text)?.[1];
	if (quoted === undefined) return undefined;
	try {
		return cleanPreview(JSON.parse(`"${quoted}"`));
	} catch {
		return cleanPreview(quoted);
	}
}

function logsDir(root: string, id: string): string {
	return path.join(root, "brain", id, ".system_generated", "logs");
}

/** The untruncated transcript, its chunk directory, then the compact transcript, in preference order. */
function transcriptCandidates(root: string, id: string): string[] {
	const logs = logsDir(root, id);
	return [
		path.join(logs, FULL_TRANSCRIPT),
		path.join(logs, "chunks", "transcript_full"),
		path.join(logs, COMPACT_TRANSCRIPT),
	];
}

/** The most complete transcript form agy left on disk. */
async function findTranscript(root: string, id: string): Promise<Transcript | undefined> {
	for (const candidate of transcriptCandidates(root, id)) {
		try {
			const stats = await fs.stat(candidate);
			if (stats.isDirectory() && (await transcriptFiles(candidate)).length === 0) continue;
			return { path: candidate, modified: stats.mtimeMs };
		} catch {
			// Try the next form agy may have left.
		}
	}
	return undefined;
}

async function transcriptFiles(transcript: string): Promise<string[]> {
	const stats = await fs.stat(transcript);
	if (!stats.isDirectory()) return [transcript];
	const names = (await fs.readdir(transcript)).filter(name => name.endsWith(".jsonl")).sort();
	return names.map(name => path.join(transcript, name));
}

async function readSteps(transcript: string): Promise<Record<string, unknown>[]> {
	const steps: Record<string, unknown>[] = [];
	for (const file of await transcriptFiles(transcript)) {
		for await (const { value } of readForeignJsonRecords(file)) steps.push(value);
	}
	return steps;
}

async function firstStepTime(transcript: string): Promise<number | undefined> {
	const [first] = await transcriptFiles(transcript);
	if (!first) return undefined;
	for await (const { value } of readForeignJsonRecords(first)) {
		const time = timestampMs(value.created_at, 0);
		return time > 0 ? time : undefined;
	}
	return undefined;
}

/** Orders steps by `step_index` when every step has one (a re-logged index keeps its last line), else by file order. */
function orderSteps(steps: Record<string, unknown>[]): Record<string, unknown>[] {
	if (!steps.every(step => typeof step.step_index === "number")) return steps;
	const byIndex = new Map<number, Record<string, unknown>>();
	for (const step of steps) byIndex.set(step.step_index as number, step);
	return [...byIndex.values()].sort((left, right) => (left.step_index as number) - (right.step_index as number));
}

/**
 * The last step each compaction checkpoint summarized, from the conversation's
 * protobuf trajectory. A checkpoint without a range, or one that does not end
 * before the checkpoint itself, is left out: it summarizes everything before it.
 */
async function checkpointCoverage(root: string, id: string): Promise<Map<number, number>> {
	const coverage = new Map<number, number>();
	let database: Database;
	try {
		database = await openSqliteReadConnection(path.join(root, "conversations", `${id}.db`));
	} catch {
		return coverage;
	}
	try {
		const rows = database
			.query<{ idx: number; step_payload: Uint8Array | null }, [number]>(
				"SELECT idx, step_payload FROM steps WHERE step_type = ? AND coalesce(step_format, 0) = 0",
			)
			.all(CHECKPOINT_STEP_TYPE);
		for (const row of rows) {
			if (!row.step_payload) continue;
			const end = StepSchema.decode(row.step_payload).checkpoint?.includedStepIndexEnd;
			if (end !== undefined && end < row.idx) coverage.set(row.idx, end);
		}
	} catch {
		// The trajectory is optional detail; without it a checkpoint summarizes everything before it.
	} finally {
		database.close();
	}
	return coverage;
}

/** The compact transcript re-encodes every argument value as a JSON string. */
function toolArguments(value: unknown, compact: boolean): Record<string, unknown> {
	if (!isRecord(value)) return {};
	if (!compact) return value;
	const args: Record<string, unknown> = {};
	for (const key in value) {
		const raw = value[key];
		if (typeof raw !== "string") {
			args[key] = raw;
			continue;
		}
		try {
			args[key] = JSON.parse(raw);
		} catch {
			// Truncation cut the encoded value; keep what survived.
			args[key] = raw;
		}
	}
	return args;
}

/**
 * An image agy saved for this conversation. A transcript only vouches for agy's
 * own media directory, so only a bounded regular file directly inside it, whose
 * bytes are an image, is read; the type comes from those bytes, not the label.
 */
async function mediaImage(file: string, mediaDir: string | undefined): Promise<ImageContent | "missing" | undefined> {
	if (!mediaDir) return undefined;
	let realFile: string;
	try {
		const stats = await fs.lstat(file);
		if (!stats.isFile() || stats.size > MAX_IMAGE_INPUT_BYTES) return undefined;
		realFile = await fs.realpath(file);
	} catch (error) {
		// Unreadable media is noted by path rather than failing the whole import.
		return isEnoent(error) ? "missing" : undefined;
	}
	if (path.dirname(realFile) !== mediaDir) return undefined;
	const bytes = await fs.readFile(realFile);
	const mimeType = parseImageMetadata(bytes)?.mimeType;
	return mimeType ? { type: "image", mimeType, data: bytes.toString("base64") } : undefined;
}

/** Images agy attached to a step, and a note for each attachment that is not embedded. */
async function mediaParts(
	value: unknown,
	mediaDir: string | undefined,
): Promise<{ images: ImageContent[]; notes: TextContent[] }> {
	const images: ImageContent[] = [];
	const notes: TextContent[] = [];
	if (!Array.isArray(value)) return { images, notes };
	for (const item of value) {
		if (!isRecord(item)) continue;
		const mimeType = stringField(item, "mime_type") ?? "application/octet-stream";
		const uri = stringField(item, "uri");
		const file = uri ? fileUriPath(uri) : undefined;
		const image = file && mimeType.startsWith("image/") ? await mediaImage(file, mediaDir) : undefined;
		if (image === "missing" || !file) notes.push({ type: "text", text: `[attachment unavailable: ${mimeType}]` });
		else if (image) images.push(image);
		else notes.push({ type: "text", text: `[attachment: ${mimeType} ${file}]` });
	}
	return { images, notes };
}

/** What the user typed: agy wraps it in <USER_REQUEST> beside its own metadata blocks. */
function userRequestText(content: string): string {
	const requests = Array.from(content.matchAll(USER_REQUEST), match => match[1] ?? "");
	return requests.length > 0 ? requests.join("\n\n") : content;
}

function textParts(
	text: string,
	media: { images: ImageContent[]; notes: TextContent[] },
): (TextContent | ImageContent)[] {
	const parts: (TextContent | ImageContent)[] = text ? [{ type: "text", text }] : [];
	return [...parts, ...media.notes, ...media.images];
}

/** An assistant message cannot carry images, so every attachment travels as a note. */
function assistantMediaNotes(media: { images: ImageContent[]; notes: TextContent[] }): TextContent[] {
	if (media.images.length === 0) return media.notes;
	return [...media.notes, { type: "text", text: `[${media.images.length} image attachment(s) omitted]` }];
}

function usage(step: Record<string, unknown>): Usage {
	const input = numberField(step, "input_tokens");
	const output = numberField(step, "output_tokens");
	const cacheRead = numberField(step, "cache_read_tokens");
	if (input + output + cacheRead === 0) return emptyForeignUsage();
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
	content: AssistantMessage["content"],
	model: string,
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
	tokens: Usage = emptyForeignUsage(),
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "antigravity-acp",
		provider: PROVIDER,
		model,
		usage: tokens,
		stopReason,
		timestamp,
	};
}

/**
 * The bundled omp model and effort an agy model label names, when the catalog
 * knows it. A bare id runs at the model's default effort: agy's separate thought
 * level is not in the transcript, and an earlier suffix's effort must not carry over.
 */
function catalogModel(label: string): { id: string; effort?: string } | undefined {
	const collapsed = collapseVariantId(PROVIDER, label);
	const model = getBundledModel(PROVIDER, collapsed.logicalId);
	if (!model) return undefined;
	return { id: collapsed.logicalId, effort: collapsed.effort ?? model.thinking?.defaultLevel };
}

type ImportedItem =
	| { kind: "message"; message: UserMessage | AssistantMessage | ToolResultMessage }
	| { kind: "model"; model: string; effort?: string }
	| { kind: "context"; content: (TextContent | ImageContent)[]; details: AgyStepDetails; inContext: boolean }
	| { kind: "compaction"; summary: string; keptAfterStep?: number };

interface AgyStepDetails {
	stepType: string;
	source?: string;
	status?: string;
}

interface Converted {
	readonly item: ImportedItem;
	readonly stepIndex?: number;
	readonly timestamp: number;
}

/** Imports Antigravity CLI conversations into non-persistent OMP session managers. */
export class AgySessionStore implements ForeignSessionStore {
	readonly source = "agy";
	readonly #root: string;

	/** Uses the supplied agy app data directory, or agy's own default. */
	constructor(root: string = defaultAgyAppDataDir()) {
		this.#root = path.resolve(root);
	}

	/** Lists the conversations agy lists: its index, unsynced conversations on disk, and prompted history. */
	async list(): Promise<ForeignSessionInfo[]> {
		const index = new Map<string, AgyIndexEntry>();
		await readSummaryIndex(this.#root, index);
		const indexed = new Set(index.keys());
		await readHistoryIndex(this.#root, index);
		const brain = await fs.readdir(path.join(this.#root, "brain"), { withFileTypes: true }).catch(() => []);
		for (const entry of brain) {
			if (entry.isDirectory() && !index.has(entry.name)) index.set(entry.name, {});
		}
		// agy's index has not synced these yet; their own trajectory says whether agy hides them.
		for (const [id, entry] of index) {
			if (!indexed.has(id)) entry.hidden = await trajectoryHidden(this.#root, id);
		}
		// A conversation with no recorded workspace opens where the import was started.
		const fallbackCwd = process.cwd();

		const sessions: ForeignSessionInfo[] = [];
		for (const [id, entry] of index) {
			if (entry.hidden) continue;
			const transcript = await findTranscript(this.#root, id);
			if (!transcript) continue;
			const created = entry.created ?? (await firstStepTime(transcript.path)) ?? transcript.modified;
			sessions.push({
				source: this.source,
				id,
				path: transcript.path,
				cwd: entry.cwd ?? fallbackCwd,
				title: entry.title ?? (await readAnnotationTitle(this.#root, id)),
				created: new Date(created),
				modified: new Date(Math.max(entry.modified ?? 0, transcript.modified)),
				messageCount: entry.messageCount,
				firstMessage: entry.firstMessage,
				forkedFrom: entry.forkedFrom,
			});
		}
		return sessions.sort(
			(left, right) => right.modified.getTime() - left.modified.getTime() || left.id.localeCompare(right.id),
		);
	}

	/** Converts one agy transcript into a non-persistent OMP session. */
	async load(info: ForeignSessionInfo): Promise<SessionManager> {
		if (info.source !== this.source) throw new Error(`Cannot load ${info.source} session with AgySessionStore`);
		// The listed form first, then any other form agy left, until one has readable steps.
		const candidates = [info.path, ...transcriptCandidates(this.#root, info.id).filter(file => file !== info.path)];
		let steps: Record<string, unknown>[] = [];
		let source = info.path;
		let failure: unknown;
		for (const candidate of candidates) {
			try {
				steps = await readSteps(candidate);
			} catch (error) {
				if (!isEnoent(error)) failure ??= error;
				continue;
			}
			if (steps.length === 0) continue;
			source = candidate;
			break;
		}
		if (steps.length === 0) {
			throw new Error(`Antigravity session ${info.id} at ${info.path} has no readable steps`, { cause: failure });
		}
		steps = orderSteps(steps);

		const compact = path.basename(source) === COMPACT_TRANSCRIPT;
		let mediaDir: string | undefined;
		try {
			mediaDir = await fs.realpath(path.join(logsDir(this.#root, info.id), "media"));
		} catch {
			// No saved media: nothing is embedded.
		}
		const coverage = steps.some(step => step.type === "CHECKPOINT")
			? await checkpointCoverage(this.#root, info.id)
			: new Map<number, number>();
		const converted: Converted[] = [];
		// Context agy injected while tool results were still due waits until the batch closes,
		// so every tool result directly follows its call.
		let deferred: Converted[] = [];
		// The current planner step's calls by position; answered calls are removed.
		let calls: (ToolCall | undefined)[] = [];
		let pending = 0;
		let plannerIndex: number | undefined;
		let resultOrdinal = 0;
		let plannerOrdinal = 0;
		let modelLabel = "unknown";
		let catalogId: string | undefined;
		let catalogEffort: string | undefined;
		let fallback = info.created.getTime();

		const closeBatch = () => {
			calls = [];
			pending = 0;
			converted.push(...deferred);
			deferred = [];
		};
		const pushContext = (entry: Converted) => {
			if (pending > 0) deferred.push(entry);
			else converted.push(entry);
		};

		for (const step of steps) {
			const type = stringField(step, "type") ?? "UNSPECIFIED";
			const source = stringField(step, "source");
			const status = stringField(step, "status");
			const stepIndex = typeof step.step_index === "number" ? step.step_index : undefined;
			const timestamp = timestampMs(step.created_at, fallback);
			fallback = Math.max(fallback, timestamp);
			const content = typeof step.content === "string" ? step.content : "";
			const error = stringField(step, "error");
			const media = await mediaParts(step.media, mediaDir);
			const failed = status !== undefined && FAILED_STATUSES[status] === true;

			if (type === "USER_INPUT") {
				closeBatch();
				const parts = textParts(userRequestText(content), media);
				if (parts.length === 0) continue;
				const message: UserMessage = { role: "user", content: parts, timestamp };
				if (source === "USER_IMPLICIT") message.synthetic = true;
				converted.push({ item: { kind: "message", message }, stepIndex, timestamp });
				continue;
			}

			if (type === "PLANNER_RESPONSE") {
				closeBatch();
				plannerOrdinal += 1;
				const label = stringField(step, "model");
				if (label && label !== modelLabel) {
					modelLabel = label;
					const resolved = catalogModel(label);
					if (resolved && (resolved.id !== catalogId || resolved.effort !== catalogEffort)) {
						catalogId = resolved.id;
						catalogEffort = resolved.effort;
						converted.push({ item: { kind: "model", model: resolved.id, effort: resolved.effort }, timestamp });
					}
				}
				const key = stepIndex ?? `p${plannerOrdinal}`;
				const blocks: AssistantMessage["content"] = [];
				const thinking = stringField(step, "thinking");
				if (thinking) blocks.push({ type: "thinking", thinking } satisfies ThinkingContent);
				if (content) blocks.push({ type: "text", text: content });
				blocks.push(...assistantMediaNotes(media));
				const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
				for (const [ordinal, raw] of rawCalls.entries()) {
					const name = isRecord(raw) ? stringField(raw, "name") : undefined;
					if (!isRecord(raw) || !name) continue;
					const call: ToolCall = {
						type: "toolCall",
						id: `agy-${key}-${ordinal}`,
						name,
						arguments: toolArguments(raw.args, compact),
					};
					blocks.push(call);
					calls[ordinal] = call;
					pending += 1;
				}
				plannerIndex = stepIndex;
				resultOrdinal = 0;
				let stopReason: AssistantMessage["stopReason"];
				if (status === "ERROR" || status === "INVALID") stopReason = "error";
				else if (status === "CANCELED" || status === "INTERRUPTED") stopReason = "aborted";
				else stopReason = pending > 0 ? "toolUse" : "stop";
				// An empty error or aborted turn still records that the turn ended there (`/retry` needs it).
				if (blocks.length === 0 && stopReason !== "error" && stopReason !== "aborted") continue;
				const message = assistantMessage(blocks, modelLabel, stopReason, timestamp, usage(step));
				if (stopReason === "error") message.errorMessage = error ?? "Antigravity planner step failed";
				converted.push({ item: { kind: "message", message }, stepIndex, timestamp });
				continue;
			}

			if (type === "ERROR_MESSAGE") {
				const message = assistantMessage(assistantMediaNotes(media), modelLabel, "error", timestamp);
				message.errorMessage = error ?? (content || "Antigravity reported an error");
				pushContext({ item: { kind: "message", message }, stepIndex, timestamp });
				continue;
			}

			if (type === "CHECKPOINT") {
				closeBatch();
				const keptAfterStep = stepIndex === undefined ? undefined : coverage.get(stepIndex);
				converted.push({ item: { kind: "compaction", summary: content, keptAfterStep }, stepIndex, timestamp });
				continue;
			}

			if (source === "MODEL") {
				const ordinal =
					stepIndex !== undefined && plannerIndex !== undefined ? stepIndex - plannerIndex - 1 : resultOrdinal;
				resultOrdinal += 1;
				const call = calls[ordinal];
				if (call) {
					calls[ordinal] = undefined;
					pending -= 1;
					let output = content.replace(TOOL_OUTPUT_HEADER, "") || error || "";
					if (!output && status === "CLEARED") output = "(output cleared by Antigravity)";
					const message: ToolResultMessage = {
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: textParts(output, media),
						isError: failed,
						timestamp,
					};
					converted.push({ item: { kind: "message", message }, stepIndex, timestamp });
					if (pending === 0) closeBatch();
					continue;
				}
			}

			const parts = textParts(content || error || "", media);
			if (parts.length === 0) continue;
			pushContext({
				item: {
					kind: "context",
					content: parts,
					details: { stepType: type, source, status },
					inContext: type !== "EPHEMERAL_MESSAGE",
				},
				stepIndex,
				timestamp,
			});
		}
		closeBatch();

		const manager = SessionManager.inMemory(info.cwd);
		const ids = converted.map((_, ordinal) => `agy-${(ordinal + 1).toString(36)}`);
		let parentId: string | null = null;
		for (const [ordinal, { item, timestamp: time }] of converted.entries()) {
			const id = ids[ordinal]!;
			const timestamp = new Date(time).toISOString();
			let entries: SessionEntry[];
			switch (item.kind) {
				case "message": {
					const entry: SessionMessageEntry = { type: "message", id, parentId, timestamp, message: item.message };
					entries = [entry];
					break;
				}
				case "model": {
					const model: ModelChangeEntry = {
						type: "model_change",
						id,
						parentId,
						timestamp,
						model: `${PROVIDER}/${item.model}`,
					};
					entries = [model];
					if (item.effort) {
						const thinking: ThinkingLevelChangeEntry = {
							type: "thinking_level_change",
							id: `${id}-thinking`,
							parentId: id,
							timestamp,
							thinkingLevel: item.effort,
						};
						entries.push(thinking);
					}
					break;
				}
				case "context": {
					const entry: CustomMessageEntry<AgyStepDetails> = {
						type: "custom_message",
						id,
						parentId,
						timestamp,
						customType: "agy-system",
						content: item.content,
						details: item.details,
						display: true,
					};
					if (!item.inContext) entry.excludeFromContext = true;
					entries = [entry];
					break;
				}
				case "compaction": {
					// Whether `included_step_index_end` is inclusive is unverified; keeping only later steps is the safe reading.
					// A tool result cannot open the kept history: its call was summarized away.
					const keptAfter = item.keptAfterStep;
					const kept =
						keptAfter === undefined
							? -1
							: converted.findIndex(
									(candidate, index) =>
										index < ordinal &&
										candidate.stepIndex !== undefined &&
										candidate.stepIndex > keptAfter &&
										!(candidate.item.kind === "message" && candidate.item.message.role === "toolResult"),
								);
					const entry: CompactionEntry = {
						type: "compaction",
						id,
						parentId,
						timestamp,
						summary: item.summary || "Context compacted by Antigravity.",
						shortSummary: "Imported Antigravity compaction",
						firstKeptEntryId: kept >= 0 ? ids[kept]! : id,
						tokensBefore: 0,
					};
					entries = [entry];
					break;
				}
			}
			for (const entry of entries) {
				manager.ingestReplicatedEntry(entry);
				parentId = entry.id;
			}
		}
		if (info.title) await manager.setSessionName(info.title, "auto", "agy-import");
		return manager;
	}
}
