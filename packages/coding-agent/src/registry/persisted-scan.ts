import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ConcatSink, tryParseJson } from "@oh-my-pi/pi-utils";
import { ADVISOR_TRANSCRIPT_FILENAME, isAdvisorTranscriptName } from "../advisor/transcript-names";
import { resolveExplicitModelRole } from "../config/model-resolver";
import { type AiuTotals, addCallAiu, callAiu } from "../session/aiu-billing";
import { assistantTurnProducedOutput, usageContextTokens } from "../session/messages";
import { modelRoleOf } from "../session/session-entries";
import { sessionIdFromContent } from "../session/session-header-id";
import { loadEntriesFromFile, readSessionHeaderId, visitEntriesFromFileStream } from "../session/session-loader";
import {
	customSessionStorage,
	directChildKeyName,
	type SessionStorage,
	type SessionStorageStat,
} from "../session/session-storage";
import { isSubSessionTranscriptName } from "../session/sub-sessions";
import { loadBundledAgents } from "../task/agents";
import { isReadOnlyAgent } from "../task/read-only-policy";
import { persistedVibeChildIds } from "../vibe/lifecycle";
import {
	agentTranscriptStorage,
	type AgentHistorySummary,
	type AgentMetricsSummary,
	type AgentRef,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
} from "./agent-registry";
import { EXTENSION_AGENT_ENTRY, type PersistedScanOptions, sessionFileBelongsToRoot } from "./persisted-agents";
import { getAgentTombstonePath } from "./agent-tombstone";

/** Maximum prefix entries inspected for task metadata. */
const MAX_METADATA_LINES = 64;
/**
 * Upper bound on records scanned to compute an advisor transcript's Hub metrics.
 * Well above any healthy advisor file (post issue #9553 the file grows O(new
 * content)); it exists only so a legacy multi-GB transcript can't stall the
 * render thread when the Hub roster is built.
 */
const MAX_ADVISOR_HISTORY_LINES = 200_000;

interface PersistedAgentMetadata {
	activity?: string;
	createdAt?: number;
	lastActivity?: number;
	history?: AgentHistorySummary;
	/** True when the file is only a SessionManager header (no session_init, no messages). */
	incomplete?: boolean;
	/** The transcript of an agent an extension ran elsewhere (`ctx.startAgent`): see {@link EXTENSION_AGENT_ENTRY}. */
	ranElsewhere?: boolean;
	/** The agent it was shown under (`ctx.startAgent`'s `parent`), when not its owner. */
	parent?: string;
}

interface PersistedTranscript {
	id: string;
	sessionFile: string;
	createdAt?: number;
	lastActivity?: number;
}

/** Size and mtime of a transcript when a ref's history was last read from it; an unchanged transcript is not read again. */
const historyStamps = new WeakMap<AgentRef, string>();

async function transcriptStamp(sessionFile: string, storage?: SessionStorage): Promise<string | undefined> {
	try {
		const stat = storage ? storage.statSync(sessionFile) : await fs.promises.stat(sessionFile);
		return `${stat.size}:${stat.mtimeMs}`;
	} catch (error) {
		// A vanished transcript reads as empty history, as before.
		if (isFilesystemError(error)) throw error;
		return undefined;
	}
}

async function visitPersistedRecords(
	sessionFile: string,
	visit: (entry: unknown) => void | boolean,
	options: { shouldContinue?: () => boolean; maxRecords?: number },
	storage?: SessionStorage,
): Promise<void> {
	if (!storage) {
		await visitEntriesFromFileStream(sessionFile, visit, options);
		return;
	}
	let records = 0;
	const maxRecords = options.maxRecords ?? Infinity;
	if (storage.scanLines) {
		await storage.scanLines(sessionFile, line => {
			if (options.shouldContinue?.() === false || records >= maxRecords) return true;
			const entry = tryParseJson(line);
			// A fixed title slot or blank line is not a transcript record.
			if (entry == null) return false;
			records++;
			return visit(entry) === false || records >= maxRecords;
		});
	} else {
		for (const entry of await loadEntriesFromFile(sessionFile, storage)) {
			if (options.shouldContinue?.() === false || records++ >= maxRecords || visit(entry) === false) break;
		}
	}
}

async function readPersistedHeaderId(sessionFile: string, storage?: SessionStorage): Promise<string | undefined> {
	if (!storage) return readSessionHeaderId(sessionFile);
	try {
		const [prefix] = await storage.readTextSlices(sessionFile, 1024 * 1024, 0);
		return sessionIdFromContent(prefix);
	} catch (error) {
		if (isFilesystemError(error)) throw error;
		return undefined;
	}
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function timestampOf(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

function summarizePersistedTask(task: string): string | undefined {
	const withoutPreamble = task.replace(/^Complete the assignment below,\s*thoroughly:\s*/i, "");
	const lines = withoutPreamble.split(/\r?\n/);
	const targetIndex = lines.findIndex(line => line.trim().toLowerCase() === "# target");
	const targetLines: string[] = [];
	if (targetIndex >= 0) {
		for (const line of lines.slice(targetIndex + 1)) {
			if (line.trimStart().startsWith("# ")) break;
			targetLines.push(line);
		}
	}
	const summary = (targetLines.length > 0 ? targetLines : lines).join(" ").replace(/\s+/g, " ").trim();
	return summary ? summary.slice(0, 1_000) : undefined;
}

function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function inferBundledAgent(systemPrompt: string): { agent?: string; modelRole?: string; readOnly?: boolean } {
	const matches = loadBundledAgents().filter(agent => {
		const rolePrompt = agent.systemPrompt.trim();
		return rolePrompt.length > 0 && systemPrompt.includes(rolePrompt);
	});
	// `task` and `sonic` intentionally share a prompt body. Ambiguous historical
	// prompts stay unlabelled rather than inventing provenance.
	if (matches.length !== 1) return {};
	const [agent] = matches;
	return {
		agent: agent.name,
		modelRole: resolveExplicitModelRole(agent.model),
		readOnly: isReadOnlyAgent(agent),
	};
}

function usageTokens(usage: Record<string, unknown>): number {
	const computed = finiteNumber(usage.input) + finiteNumber(usage.output) + finiteNumber(usage.cacheWrite);
	return computed > 0 ? computed : finiteNumber(usage.totalTokens);
}

interface AssistantMetrics {
	tokens: number;
	tools: number;
	cost: number;
	contextTokens?: number;
	resolvedModel?: string;
	/**
	 * True when this turn produced output, making its model the run's. Uses the
	 * same predicate as the live session, so replaying a transcript reaches the
	 * same verdict the session reached while running it.
	 */
	served: boolean;
}

function assistantMetrics(message: Record<string, unknown>): AssistantMetrics {
	const usage = recordOf(message.usage) ?? {};
	const cost = recordOf(usage.cost);
	const content = Array.isArray(message.content) ? message.content : [];
	const provider = typeof message.provider === "string" ? message.provider : undefined;
	const model = typeof message.model === "string" ? message.model : undefined;
	return {
		tokens: usageTokens(usage),
		tools: content.filter(part => recordOf(part)?.type === "toolCall").length,
		cost: finiteNumber(cost?.total),
		contextTokens: usageContextTokens(usage) || undefined,
		resolvedModel: provider && model ? `${provider}/${model}` : undefined,
		served: assistantTurnProducedOutput({
			stopReason: message.stopReason,
			content,
		} as Pick<AssistantMessage, "stopReason" | "content">),
	};
}

/**
 * Distinguish a filesystem open/read fault (EACCES/EMFILE/EIO — any coded
 * errno except ENOENT) from content incompleteness. Malformed and truncated
 * JSONL records never surface as errors: the stream visitor skips them
 * in-band. ENOENT is the tolerated optional-file race (a transcript listed by
 * readdir can vanish before its metadata is read). So a coded non-ENOENT
 * error means the read itself failed and must propagate — dropping the
 * roster latch so the next call retries — instead of masquerading as an
 * incomplete transcript.
 */
function isFilesystemError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === "string" && code !== "ENOENT";
}

async function readPersistedAgentHistory(
	transcript: PersistedTranscript,
	shouldContinue: () => boolean,
	storage?: SessionStorage,
): Promise<AgentHistorySummary> {
	const parents = new Map<string, string | undefined>();
	const assistantById = new Map<string, AssistantMetrics>();
	const modelChangeById = new Map<string, { model: string; role?: string; resolvedModelIsFallback: boolean }>();
	// Raw-record copy of `sessionEntryLeafId`/`resolveSessionLeafId` (session-entries.ts); keep them in sync.
	let leafId: string | undefined;
	let selfSelectedLeafId: string | undefined;
	let leafTimestamp: number | undefined;
	let directCost = 0;
	const directAiu: AiuTotals = { nano: 0, unknownCalls: 0 };
	// Direct cost and credits mirror lifetime SessionManager usage; legacy metrics below stay leaf-scoped.
	try {
		await visitPersistedRecords(
			transcript.sessionFile,
			entry => {
				const record = recordOf(entry);
				if (!record) return;
				const id = typeof record.id === "string" ? record.id : undefined;
				if (!id) return;
				const parentId = typeof record.parentId === "string" ? record.parentId : undefined;
				parents.set(id, parentId);
				// Same replay rule as `sessionEntryLeafId`: an entry written off the active
				// branch (late usage, a routed bash result) restores the leaf it captured
				// instead of becoming the leaf itself.
				if (typeof record.activeLeafId === "string") {
					leafId = record.activeLeafId;
				} else if (record.activeLeafId === null) {
					leafId = undefined;
				} else {
					leafId = id;
					selfSelectedLeafId = id;
				}
				const parsedTimestamp = timestampOf(record.timestamp);
				if (parsedTimestamp !== undefined) leafTimestamp = parsedTimestamp;
				if (record.type === "model_usage") {
					const usage = recordOf(record.usage);
					const cost = recordOf(usage?.cost);
					directCost += finiteNumber(cost?.total);
					addCallAiu(directAiu, callAiu(record));
					return;
				}
				if (record.type === "model_change" && typeof record.model === "string") {
					modelChangeById.set(id, {
						model: record.model,
						role: typeof record.role === "string" ? record.role : undefined,
						resolvedModelIsFallback: record.resolvedModelIsFallback === true,
					});
					return;
				}
				if (record.type !== "message") return;
				const message = recordOf(record.message);
				if (message?.role === "assistant") {
					const assistant = assistantMetrics(message);
					assistantById.set(id, assistant);
					directCost += assistant.cost;
					addCallAiu(directAiu, callAiu(message));
				}
			},
			// Advisor transcripts are the one file that can grow pathologically large
			// (issue #9553); cap their scan so one bad transcript can't stall the Hub
			// on the render thread. Healthy advisor files sit far below this bound,
			// so their metrics stay exact; a capped legacy file reports approximate
			// (lower-bound) cost/tokens rather than freezing `hub list`.
			{
				shouldContinue,
				maxRecords: isAdvisorTranscriptName(path.basename(transcript.sessionFile))
					? MAX_ADVISOR_HISTORY_LINES
					: undefined,
			},
			storage,
		);
	} catch (error) {
		// Malformed and truncated records are skipped in-band; a vanished file
		// (ENOENT) degrades to empty history. Any other filesystem fault is
		// transient and surfaces to the caller instead of masquerading as a
		// transcript with no history.
		if (isFilesystemError(error)) throw error;
		return {};
	}

	if (leafId !== undefined && !parents.has(leafId)) leafId = selfSelectedLeafId;
	const metrics: AgentMetricsSummary = {
		tokens: 0,
		requests: 0,
		tools: 0,
		cost: 0,
		durationMs: Math.max(
			0,
			(leafTimestamp ?? transcript.lastActivity ?? transcript.createdAt ?? 0) -
				(transcript.createdAt ?? leafTimestamp ?? 0),
		),
		durationKind: "span",
	};
	// Attribution walks leaf → root and stops at the newest turn that actually
	// produced output: that model did this run's work. A `model_change` newer
	// than it was never served (a fallback the session died on), so crediting the
	// run to it would report work the previous model did.
	let resolvedModel: string | undefined;
	let resolvedModelIsFallback: boolean | undefined;
	let modelRole: string | undefined;
	let contextTokens: number | undefined;
	let servedModel: string | undefined;
	let latestModelChange: { model: string; resolvedModelIsFallback: boolean } | undefined;
	const visited = new Set<string>();
	for (let id = leafId; id && !visited.has(id); id = parents.get(id)) {
		visited.add(id);
		const modelChange = modelChangeById.get(id);
		if (modelChange) {
			latestModelChange ??= modelChange;
			modelRole ??= modelRoleOf(modelChange.role);
			// The transition that installed the serving model: it carries the
			// fallback flag the raw message lacks. Every writer records the selector
			// through `formatModelStringWithRouting`, which appends an `@upstream`
			// gateway route the message's bare `provider/model` never has.
			if (
				servedModel !== undefined &&
				resolvedModel === undefined &&
				(modelChange.model === servedModel || modelChange.model.startsWith(`${servedModel}@`))
			) {
				resolvedModel = modelChange.model;
				resolvedModelIsFallback = modelChange.resolvedModelIsFallback;
			}
		}
		const assistant = assistantById.get(id);
		if (!assistant) continue;
		if (servedModel === undefined && assistant.served && assistant.resolvedModel) {
			servedModel = assistant.resolvedModel;
		}
		metrics.requests++;
		metrics.tokens += assistant.tokens;
		metrics.tools += assistant.tools;
		metrics.cost += assistant.cost;
		contextTokens ??= assistant.contextTokens;
	}
	// No transition described the serving model (pre-`model_change` transcript, or
	// the spawn record was pruned) — the message's own model still beats a
	// transition that never ran. Nothing served at all leaves only the last
	// transition to report.
	if (resolvedModel === undefined) {
		resolvedModel = servedModel ?? latestModelChange?.model;
		resolvedModelIsFallback = servedModel !== undefined ? false : latestModelChange?.resolvedModelIsFallback;
	}
	if (contextTokens !== undefined) metrics.contextTokens = contextTokens;
	return {
		directCost,
		directAiu,
		...(metrics.requests > 0 ? { metrics } : {}),
		...(resolvedModel ? { resolvedModel, resolvedModelIsFallback } : {}),
		...(modelRole ? { modelRole } : {}),
	};
}

/**
 * Nested-repo patch files the isolation runner wrote beside a transcript,
 * picked out of the directory listing the scan already holds:
 * `<id>.nested-<n>-<path>.patch`, in capture order.
 */
function nestedPatchFilesFor(dir: string, transcriptName: string, entries: readonly fs.Dirent[]): string[] {
	const prefix = `${transcriptName.slice(0, -".jsonl".length)}.nested-`;
	return entries
		.filter(entry => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".patch"))
		.map(entry => entry.name)
		.sort((a, b) => Number.parseInt(a.slice(prefix.length), 10) - Number.parseInt(b.slice(prefix.length), 10))
		.map(name => path.join(dir, name));
}

/**
 * Read only the small session prefix needed by the Hub. A subagent's first
 * `session_init` is written before its conversation, so this never walks a
 * multi-megabyte historical transcript just to populate one roster row.
 */
async function readPersistedAgentMetadata(
	sessionFile: string,
	nestedPatchPaths: readonly string[] = [],
	storage?: SessionStorage,
): Promise<PersistedAgentMetadata> {
	// Settle immediately instead of leaving a rejecting promise pending while
	// the transcript stream runs: a stat fault (EACCES/EMFILE/EIO) must not
	// surface as an unhandled rejection if the stream errors first or takes
	// long. ENOENT stays the tolerated optional-file race (a transcript listed
	// by readdir can vanish before its metadata is read); the fault is captured
	// and rethrown only after the stream has settled, so the roster latch drops
	// and the next call retries.
	const stat: Promise<{ file?: SessionStorageStat & { birthtimeMs?: number }; error?: unknown }> = Promise.resolve()
		.then(() => (storage ? storage.statSync(sessionFile) : fs.promises.stat(sessionFile)))
		.then(
			file => ({ file }),
			error => (isFilesystemError(error) ? { error } : { file: undefined }),
		);
	const artifactBase = sessionFile.slice(0, -".jsonl".length);
	const outputPath = `${artifactBase}.md`;
	const patchPath = `${artifactBase}.patch`;
	const artifactFiles = storage
		? [false, false]
		: Promise.all([Bun.file(outputPath).exists(), Bun.file(patchPath).exists()]);
	let createdAt: number | undefined;
	let activity: string | undefined;
	let history: AgentHistorySummary = {};
	let hasSessionInit = false;
	let hasConversation = false;
	let ranElsewhere = false;
	let parent: string | undefined;
	try {
		await visitPersistedRecords(
			sessionFile,
			entry => {
				const record = recordOf(entry);
				if (!record) return;
				if (record.type === "session") {
					createdAt ??= timestampOf(record.timestamp);
					return;
				}
				if (record.type === "model_change") {
					if (typeof record.model === "string") history.resolvedModel = record.model;
					const role = modelRoleOf(typeof record.role === "string" ? record.role : undefined);
					if (role) history.modelRole = role;
					if (typeof record.resolvedModelIsFallback === "boolean") {
						history.resolvedModelIsFallback = record.resolvedModelIsFallback;
					}
					return;
				}
				if (record.type === "message" || record.type === "custom_message") {
					hasConversation = true;
					return;
				}
				if (record.type === "custom" && record.customType === EXTENSION_AGENT_ENTRY) {
					ranElsewhere = true;
					const data = recordOf(record.data);
					if (typeof data?.parent === "string") parent = data.parent;
					return;
				}
				if (record.type !== "session_init") return;
				hasSessionInit = true;
				createdAt ??= timestampOf(record.timestamp);
				if (typeof record.task === "string") activity = summarizePersistedTask(record.task);
				const systemPrompt = Array.isArray(record.systemPrompt)
					? record.systemPrompt.join("\n\n")
					: record.systemPrompt;
				const inferred = typeof systemPrompt === "string" ? inferBundledAgent(systemPrompt) : {};
				history = {
					...history,
					...inferred,
					agent: typeof record.agent === "string" ? record.agent : inferred.agent,
					modelRole:
						typeof record.modelRole === "string" ? record.modelRole : (history.modelRole ?? inferred.modelRole),
					resolvedModel: typeof record.resolvedModel === "string" ? record.resolvedModel : history.resolvedModel,
					readOnly: typeof record.readOnly === "boolean" ? record.readOnly : inferred.readOnly,
				};
				return false;
			},
			{ maxRecords: MAX_METADATA_LINES },
			storage,
		);
	} catch (error) {
		// Malformed and truncated records are skipped in-band by the stream
		// visitor, so the only errors reaching this catch are filesystem
		// faults. ENOENT races degrade to an incomplete record; transient
		// faults (EACCES/EMFILE/EIO) surface so the roster latch drops and the
		// next call retries. A readable transcript with a malformed metadata
		// prefix still yields what it can.
		if (isFilesystemError(error)) throw error;
	}
	const [statResult, [hasOutput, hasPatch]] = await Promise.all([stat, artifactFiles]);
	// A transient stat fault surfaces now that both reads have settled; ENOENT
	// already degraded to an undefined file above.
	if (statResult.error !== undefined) throw statResult.error;
	const file = statResult.file;
	return {
		activity,
		createdAt: createdAt ?? file?.birthtimeMs,
		lastActivity: file?.mtimeMs,
		incomplete: !hasSessionInit && !hasConversation,
		ranElsewhere,
		parent,
		history: {
			...history,
			...(hasOutput ? { outputPath } : {}),
			...(hasPatch ? { patchPath } : {}),
			...(nestedPatchPaths.length > 0 ? { nestedPatchPaths: [...nestedPatchPaths] } : {}),
		},
	};
}

async function readStoredVibeChildIds(
	sessionFile: string,
	shouldContinue: () => boolean,
	storage: SessionStorage,
): Promise<Set<string>> {
	const ids = new Set<string>();
	try {
		await visitPersistedRecords(
			sessionFile,
			entry => {
				for (const id of persistedVibeChildIds([entry])) ids.add(id);
			},
			{ shouldContinue },
			storage,
		);
		return ids;
	} catch (error) {
		if (isFilesystemError(error)) throw error;
		return new Set();
	}
}

/** Bytes per positional read of a root transcript while indexing its Vibe children. */
const VIBE_INDEX_READ_BYTES = 1024 * 1024;
/** Bytes before an index's offset that must still be there for the indexed prefix to count as unchanged. */
const VIBE_INDEX_BOUNDARY_BYTES = 64;
/** Root transcripts whose Vibe children stay indexed; the least recently scanned are forgotten first. */
const MAX_VIBE_CHILD_INDEXES = 32;
const LF = new Uint8Array([0x0a]);
/** Bytes parsed at once after a malformed record, doubled while the records after it keep parsing. */
const VIBE_INDEX_RECOVERY_WINDOW = 64 * 1024;

/**
 * Vibe child ids recorded in the first `offset` bytes of one root transcript. Apart from the title
 * slot on its first line, the session writer changes a file in place only by appending (and by
 * truncating a failed append), and replaces it by rename; so while the file keeps its identity, is at
 * least `offset` long and still ends that prefix with `boundary`, only the bytes past `offset` can hold
 * new spawn records.
 */
interface VibeChildIndex {
	dev: bigint;
	ino: bigint;
	/** Bytes indexed, always just past a whole record. */
	offset: number;
	/** The bytes just before `offset`. */
	boundary: Buffer;
	ids: ReadonlySet<string>;
}

/** One scan's Vibe child ids, and the index the next scan extends. */
interface VibeChildScan {
	index: VibeChildIndex | undefined;
	/** The index's ids, plus any named by a final record not yet ended by a newline. */
	ids: ReadonlySet<string>;
}

/** Each root transcript's index after its latest scan; a scan extends the one before it, so concurrent scans take turns. */
const vibeChildIndexes = new Map<string, Promise<VibeChildIndex | undefined>>();

/**
 * Add the Vibe children named by the records in `bytes`, parsed and skipped as the session stream
 * visitor does, and return how many bytes were consumed: a record still unfinished at the end stays
 * unread.
 */
function collectVibeChildIds(bytes: Uint8Array, ids: Set<string>): number {
	let consumed = 0;
	// `parseChunk` costs time in its whole input even when it stops at the first bad line, so after a
	// malformed record each parse gets a newline-cut window, not the rest of the buffer.
	let window = Number.POSITIVE_INFINITY;
	while (consumed < bytes.length) {
		let input = bytes.subarray(consumed);
		if (window < input.length) {
			const cut = input.indexOf(0x0a, window - 1);
			if (cut !== -1) input = input.subarray(0, cut + 1);
		}
		const partial = consumed + input.length < bytes.length;
		const { values, error, read, done } = Bun.JSONL.parseChunk(input);
		for (const id of persistedVibeChildIds(values)) ids.add(id);
		if (error) {
			// A malformed record is skipped through the next newline.
			const newline = input.indexOf(0x0a, read);
			if (newline === -1) break;
			consumed += newline + 1;
			window = VIBE_INDEX_RECOVERY_WINDOW;
			continue;
		}
		if (read === 0) {
			// A record longer than the window: widen it. Otherwise the record is unfinished.
			if (!partial) break;
			window *= 2;
			continue;
		}
		consumed += done ? input.length : read;
		if (partial) window *= 2;
	}
	return consumed;
}

/** The last {@link VIBE_INDEX_BOUNDARY_BYTES} of `before` followed by `bytes`, copied out of the read buffer. */
function boundaryAfter(before: Buffer, bytes: Uint8Array): Buffer {
	if (bytes.length >= VIBE_INDEX_BOUNDARY_BYTES) return Buffer.from(bytes.subarray(-VIBE_INDEX_BOUNDARY_BYTES));
	return Buffer.concat([before, bytes]).subarray(-VIBE_INDEX_BOUNDARY_BYTES);
}

/**
 * `previous` extended with the records appended to `sessionFile` since, or the whole file indexed
 * afresh once it no longer starts with what `previous` indexed. A stopped scan leaves `previous` as
 * it was.
 */
async function indexVibeChildIds(
	sessionFile: string,
	previous: VibeChildIndex | undefined,
	shouldContinue: () => boolean,
): Promise<VibeChildScan> {
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(sessionFile, "r");
	} catch (error) {
		if (isFilesystemError(error)) throw error;
		return { index: undefined, ids: new Set() };
	}
	try {
		const stat = await handle.stat({ bigint: true });
		const size = Number(stat.size);
		let base = previous;
		if (base && (base.dev !== stat.dev || base.ino !== stat.ino || size < base.offset)) base = undefined;
		if (base && base.boundary.length > 0) {
			const boundary = Buffer.allocUnsafe(base.boundary.length);
			const { bytesRead } = await handle.read(boundary, 0, boundary.length, base.offset - boundary.length);
			if (bytesRead !== boundary.length || !boundary.equals(base.boundary)) base = undefined;
		}
		if (base?.offset === size) return { index: base, ids: base.ids };
		const ids = new Set(base?.ids);
		let offset = base?.offset ?? 0;
		let boundary = base?.boundary ?? Buffer.alloc(0);
		let position = offset;
		// Bytes read past `offset` that are not a whole record yet.
		const sink = new ConcatSink();
		const chunk = Buffer.allocUnsafe(VIBE_INDEX_READ_BYTES);
		while (position < size) {
			if (!shouldContinue()) return { index: previous, ids: previous?.ids ?? new Set() };
			const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
			if (bytesRead === 0) break;
			position += bytesRead;
			const bytes = chunk.subarray(0, bytesRead);
			sink.append(bytes);
			// Only newline-ended bytes are parsed, and only once a read ends a line: an unfinished record
			// is not re-parsed on every read.
			if (bytes.lastIndexOf(0x0a) === -1) continue;
			const pending = sink.flush()!;
			const consumed = collectVibeChildIds(pending.subarray(0, pending.lastIndexOf(0x0a) + 1), ids);
			if (consumed === 0) continue;
			boundary = boundaryAfter(boundary, pending.subarray(0, consumed));
			offset += consumed;
			sink.consume(consumed);
		}
		const index = { dev: stat.dev, ino: stat.ino, offset, boundary, ids };
		const rest = sink.flush();
		if (!rest) return { index, ids };
		// The stream visitor also reads a final record that has no newline yet. It counts for this scan; the
		// index stops before it, so the next scan reads it again once it is complete or gone.
		const scanIds = new Set(ids);
		collectVibeChildIds(Buffer.concat([rest, LF]), scanIds);
		return { index, ids: scanIds };
	} finally {
		await handle.close();
	}
}

/** Vibe child ids the root transcript's spawn records name, reading only what it appended since the last scan. */
async function readPersistedVibeChildIds(
	sessionFile: string,
	shouldContinue: () => boolean,
): Promise<ReadonlySet<string>> {
	const key = path.resolve(sessionFile);
	const previous = vibeChildIndexes.get(key);
	const next = (async () => indexVibeChildIds(key, await previous, shouldContinue))();
	// Re-inserted as the most recent. A failed read is rethrown to this scan and leaves the file to be indexed afresh.
	vibeChildIndexes.delete(key);
	vibeChildIndexes.set(
		key,
		next.then(
			scan => scan.index,
			() => undefined,
		),
	);
	for (const oldest of vibeChildIndexes.keys()) {
		if (vibeChildIndexes.size <= MAX_VIBE_CHILD_INDEXES) break;
		vibeChildIndexes.delete(oldest);
	}
	return (await next).ids;
}

export async function scanPersistedSubagents(
	registry: AgentRegistryApi,
	sessionFile: string,
	options: PersistedScanOptions,
): Promise<void> {
	const shouldContinue = options.shouldContinue ?? (() => true);
	const hydrateHistory = options.hydrateHistory ?? true;
	const storage = customSessionStorage(options.storage);
	if (!shouldContinue()) return;
	// The main transcript can be large: index it at most once per scan, and only for a transcript the registry does not hold yet.
	let vibeOwnedIds: Promise<ReadonlySet<string>> | undefined;
	const vibeOwned = () =>
		(vibeOwnedIds ??= storage
			? readStoredVibeChildIds(sessionFile, shouldContinue, storage)
			: readPersistedVibeChildIds(sessionFile, shouldContinue));
	const root = sessionFile.slice(0, -6);
	// The main session a restored agent's record names (`history.rootSessionId`): the one whose tree this restores.
	let rootSessionId: Promise<string | undefined> | undefined;
	const readRootSessionId = () => (rootSessionId ??= readPersistedHeaderId(sessionFile, storage));
	const transcripts: PersistedTranscript[] = [];
	await registerPersistedSubagentsFromDir(
		registry,
		root,
		undefined,
		vibeOwned,
		readRootSessionId,
		transcripts,
		shouldContinue,
		sessionFile,
		storage,
		options.owned,
		options.onCopiedRef,
	);
	if (!hydrateHistory || !shouldContinue()) return;
	let nextTranscript = 0;
	const workers = Array.from({ length: Math.min(4, transcripts.length) }, async () => {
		for (;;) {
			if (!shouldContinue()) return;
			const index = nextTranscript++;
			const transcript = transcripts[index];
			if (!transcript) return;
			const ref = registry.get(transcript.id);
			if (!ref || ref.sessionFile !== transcript.sessionFile || agentTranscriptStorage(ref) !== storage) continue;
			const stamp = await transcriptStamp(transcript.sessionFile, storage);
			if (stamp !== undefined && historyStamps.get(ref) === stamp) continue;
			const history = await readPersistedAgentHistory(transcript, shouldContinue, storage);
			if (!shouldContinue()) return;
			if (registry.get(transcript.id) !== ref) continue;
			if (registry.setHistory(transcript.id, history, transcript.sessionFile) && stamp !== undefined) {
				historyStamps.set(ref, stamp);
			}
		}
	});
	await Promise.all(workers);
}

async function registerPersistedSubagentsFromDir(
	registry: AgentRegistryApi,
	dir: string,
	parentId: string | undefined,
	vibeOwned: () => Promise<ReadonlySet<string>>,
	rootSessionId: () => Promise<string | undefined>,
	transcripts: PersistedTranscript[],
	shouldContinue: () => boolean,
	rootSessionFile: string,
	storage: SessionStorage | undefined,
	owned?: Map<string, string>,
	onCopiedRef?: (ref: AgentRef) => void,
): Promise<void> {
	if (!shouldContinue()) return;
	let entries: readonly (fs.Dirent | string)[];
	try {
		entries = storage
			? storage.listFilesSync(dir, "*.jsonl")
			: await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return;
		throw error;
	}
	if (!shouldContinue()) return;
	const childDirectories = new Set<string>();
	for (const entry of entries) {
		if (typeof entry !== "string" && entry.isDirectory()) childDirectories.add(entry.name);
	}
	const resolvedDir = storage ? path.resolve(dir) : dir;
	let entriesSinceYield = 0;
	for (const entry of entries) {
		if (!shouldContinue()) return;
		if (++entriesSinceYield >= 16) {
			entriesSinceYield = 0;
			await Bun.sleep(0);
		}
		if (!shouldContinue()) return;
		const name =
			typeof entry === "string" ? directChildKeyName(resolvedDir, entry) : entry.isFile() ? entry.name : undefined;
		if (!name || !isSubSessionTranscriptName(name, { includeAdvisors: true })) continue;
		const sessionFile = typeof entry === "string" ? entry : path.join(dir, name);
		// The advisor transcript is observability-only: register it as a non-peer
		// `advisor` kind under its owning session so the Hub can show its read-only
		// transcript, but it never joins agent-facing rosters and is not revivable.
		if (isAdvisorTranscriptName(name)) {
			const owner = parentId ?? MAIN_AGENT_ID;
			// `__advisor.jsonl` → the default advisor (no slug); `__advisor.<slug>.jsonl`
			// → a named advisor, keyed and labeled by its slug.
			const slug = name === ADVISOR_TRANSCRIPT_FILENAME ? "" : name.slice("__advisor.".length, -".jsonl".length);
			const advisorId = slug ? `${owner}/advisor:${slug}` : `${owner}/advisor`;
			const displayName = slug ? `advisor:${slug}` : "advisor";
			const existing = registry.get(advisorId);
			// Never clobber a non-advisor ref that happens to share this id (a freak
			// user task literally named `<owner>/advisor`): leave it, skip the advisor.
			if (existing && existing.kind !== "advisor") continue;
			if (!existing || existing.sessionFile !== sessionFile || agentTranscriptStorage(existing) !== storage) {
				const [metadata, rootId] = await Promise.all([
					readPersistedAgentMetadata(sessionFile, [], storage),
					rootSessionId(),
				]);
				if (!shouldContinue()) return;
				// The id is reused across `/new`; refresh it to the current session's file.
				if (existing) registry.unregister(advisorId);
				registry.register({
					id: advisorId,
					displayName,
					kind: "advisor",
					parentId: owner,
					session: null,
					sessionFile,
					sessionStorage: storage,
					activity: metadata.activity,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
					history: { ...metadata.history, readOnly: true, rootSessionId: rootId },
					status: "parked",
				});
				owned?.set(advisorId, sessionFile);
				transcripts.push({
					id: advisorId,
					sessionFile,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
				});
			} else if (existing) {
				owned?.set(advisorId, sessionFile);
				transcripts.push({
					id: advisorId,
					sessionFile,
					createdAt: existing.createdAt,
					lastActivity: existing.lastActivity,
				});
			}
			continue;
		}
		const id = name.slice(0, -6);
		const existing = registry.get(id);
		const sameStorage = !!existing && agentTranscriptStorage(existing) === storage;
		if ((!sameStorage || existing?.sessionFile !== sessionFile) && (await vibeOwned()).has(id)) continue;
		let tombstoned = false;
		try {
			if (storage) tombstoned = await storage.exists(getAgentTombstonePath(sessionFile));
			else {
				await fs.promises.access(getAgentTombstonePath(sessionFile));
				tombstoned = true;
			}
		} catch (error) {
			// A missing tombstone is the normal case. Any other fault (EACCES/
			// EMFILE/EIO) is transient: surface it so the roster latch drops and
			// the next call retries instead of silently skipping this transcript.
			if (isFilesystemError(error)) throw error;
		}
		if (!shouldContinue()) return;
		const replaceable =
			existing !== undefined &&
			existing.kind === "sub" &&
			existing.status === "parked" &&
			existing.session === null &&
			typeof existing.sessionFile === "string" &&
			(!sameStorage || !sessionFileBelongsToRoot(existing.sessionFile, rootSessionFile));
		if (existing && !replaceable) {
			// A fork or rewind can copy a running, idle or killed transcript without
			// detaching its source ref (a killed one revived after the copy runs again
			// from its source). The copy keeps the source transcript's header id; a
			// separately created same-id agent does not. Report only proven copies,
			// and never replace the live owner.
			if (
				sameStorage &&
				existing.kind === "sub" &&
				existing.sessionFile !== null &&
				existing.sessionFile !== sessionFile &&
				existing.status !== "parked"
			) {
				const [sourceHeaderId, copiedHeaderId] = await Promise.all([
					readPersistedHeaderId(existing.sessionFile, storage),
					readPersistedHeaderId(sessionFile, storage),
				]);
				if (!shouldContinue()) return;
				if (sourceHeaderId !== undefined && sourceHeaderId === copiedHeaderId && registry.get(id) === existing) {
					onCopiedRef?.(existing);
				}
			}
			if (sameStorage && existing.sessionFile === sessionFile) {
				// A fork that copied this tree moved the live ref onto its own id; its transcript still names this root.
				const rootId = await rootSessionId();
				if (!shouldContinue()) return;
				if (rootId !== undefined && existing.history?.rootSessionId !== rootId) {
					registry.setHistory(id, { rootSessionId: rootId }, sessionFile);
				}
				owned?.set(id, sessionFile);
				transcripts.push({
					id,
					sessionFile,
					createdAt: existing.createdAt,
					lastActivity: existing.lastActivity,
				});
			}
		} else {
			const expected = existing ?? null;
			const [metadata, rootId] = await Promise.all([
				readPersistedAgentMetadata(
					sessionFile,
					storage ? [] : nestedPatchFilesFor(dir, name, entries as readonly fs.Dirent[]),
					storage,
				),
				rootSessionId(),
			]);
			if (!shouldContinue()) return;
			// Metadata reads yield. A spawn may claim the id while this scan is
			// inspecting the file; never replace that live generation with a
			// transcript-derived parked ref.
			const current = registry.get(id);
			const stillUnclaimed = expected === null && !current;
			const stillReplaceable =
				expected !== null && current === expected && current.status === "parked" && current.session === null;
			// SessionManager.open writes title+session before createAgentSession
			// claims the id. Parking that stub makes the spawn's expectedAgentRef:null
			// CAS fail with "already owned by another session generation".
			if ((stillUnclaimed || stillReplaceable) && !(metadata.incomplete && !tombstoned)) {
				const input = {
					id,
					displayName: id,
					kind: "sub" as const,
					parentId: metadata.parent ?? parentId ?? MAIN_AGENT_ID,
					...(metadata.parent ? { ownerId: parentId ?? MAIN_AGENT_ID } : {}),
					session: null,
					sessionFile,
					sessionStorage: storage,
					activity: metadata.activity,
					createdAt: metadata.createdAt,
					lastActivity: metadata.lastActivity,
					history: { ...metadata.history, rootSessionId: rootId },
					status: tombstoned ? ("aborted" as const) : ("parked" as const),
					...(metadata.ranElsewhere ? { runsElsewhere: true as const } : {}),
				};
				const vacated = stillUnclaimed || (expected !== null && registry.unregister(id, expected));
				if (vacated && registry.registerIfAvailable(input, null)) {
					const ref = registry.get(id);
					owned?.set(id, sessionFile);
					transcripts.push({
						id,
						sessionFile,
						createdAt: ref?.createdAt,
						lastActivity: ref?.lastActivity,
					});
				}
			}
		}
		// A transcript stem is not proof of a child directory: "." and ".."
		// revisit ancestors, and symlinks can point back into the same tree.
		if (storage ? id && id !== "." && id !== ".." : childDirectories.has(id)) {
			await registerPersistedSubagentsFromDir(
				registry,
				sessionFile.slice(0, -6),
				id,
				vibeOwned,
				rootSessionId,
				transcripts,
				shouldContinue,
				rootSessionFile,
				storage,
				owned,
				onCopiedRef,
			);
		}
	}
}
