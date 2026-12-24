/**
 * Expiry of old subagent tool output (`omp gc --subagent-output`).
 *
 * A session family is a root transcript plus its artifact tree, which holds
 * the subagent transcripts (`<id>.jsonl`, nested per level) and one spill root
 * all of them share. Once a family is idle, {@link planSubagentOutput} selects
 * the successful tool results of its finished subagents: their text becomes
 * {@link EXPIRED_OUTPUT_MARKER} and the spill logs they own are deleted.
 *
 * A spill's path does not say who wrote it, because subagents adopt the root's
 * `ArtifactManager`. A log counts as a subagent's only when
 * - exactly one record in the family claims its id through the metadata the
 *   tool layer writes when it allocates a spill, and that record expires;
 * - that record is in a Task transcript ({@link TranscriptScan.eligible}), not
 *   a `/tan` clone, which starts with a copy of the root's own records;
 * - the family has a single spill id space; and
 * - nothing that stays names it: no other transcript, no message or answer of
 *   its owner, and no other file in the tree (such as `<id>.md`). Only the
 *   text of logs claimed by an expirable result is not searched.
 *
 * Any other log stays, and so does the result that claims it, so a later run
 * can still tell whose it is. The highest-numbered log always stays: a resumed
 * session numbers new spills after it, so a deleted log's URL is never reused.
 */
import type { BigIntStats } from "node:fs";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, parseSpillUrl, spillIdOfFileName } from "@oh-my-pi/pi-utils";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";
import { sessionArtifactsPath } from "../session/session-db-purge";
import { TAN_FORK_BOUNDARY_CUSTOM_TYPE } from "../session/session-entries";
import type { FileSessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { normalizeToolName } from "../tools/builtin-names";
import { parseRecord, rewriteTranscript, transcriptLines, unchangedSincePlan } from "./gc-strip";

/** What an expired tool result says in place of its text. */
export const EXPIRED_OUTPUT_MARKER = "[Output expired: omp gc removed this old subagent tool output]";

/**
 * Built-in tools whose results are only output. Results that carry state,
 * answers or change records (`yield`, `task`, `todo`, `ask`, `edit`, ...) stay,
 * as do those of tools this list does not know.
 */
const OUTPUT_TOOLS: Record<string, true> = {
	read: true,
	bash: true,
	grep: true,
	glob: true,
	find: true,
	eval: true,
	lsp: true,
	ast_grep: true,
	web_search: true,
};
/** `details` fields that repeat or describe a result's text. */
const OUTPUT_DETAIL_KEYS = ["meta", "truncation", "displayContent", "rawContent", "structuredContent"] as const;
/** Spill file names before they moved to the `local://` root: `<N>.<tool>.log` in the session's folder. */
const LEGACY_SPILL_RE = /^(\d+)\..+\.log$/;
/**
 * Anything that could name a spill: its URL, its file name, or an `artifactId`.
 * Broader than `spillUrlIds` on purpose, since a false match only keeps a log.
 */
const SPILL_REFERENCE_RE =
	/(?:\blocal:?[\\/]+|\bartifact:\/\/|\bartifactId\W{1,8})(\d+)|\b(\d+)\.(?:[^\s"'\\/]+\.)?log\b/gi;

type JsonRecord = Record<string, unknown>;

interface SpillLog {
	file: string;
	stat: BigIntStats;
}

/** A tool result that can expire. */
interface ExpiryCandidate {
	index: number;
	/** JSONL bytes its expiry removes. */
	bytes: number;
	/** Spill ids its metadata says the call allocated. */
	claims: ReadonlySet<number>;
	/** Every spill id the record names, claims included. */
	references: ReadonlySet<number>;
}

interface TranscriptScan {
	file: string;
	stat: BigIntStats;
	/** The transcript is a finished Task subagent's, and this file is its only link. */
	eligible: boolean;
	candidates: Set<ExpiryCandidate>;
	/** Spill ids named by the records that stay. */
	references: Set<number>;
	/** {@link references} without the arguments of the transcript's own tool calls. */
	ownReferences: Set<number>;
}

/** What expiring one subagent transcript removes, planned against its files as they were at each `stat`. */
export interface SubagentOutputPlan {
	file: string;
	stat: BigIntStats;
	/** Line indices of the tool results that expire. */
	expire: ReadonlySet<number>;
	/** JSONL bytes removed; uncompressed for an archived `.jsonl.gz`. */
	bytes: number;
	/** Spill logs owned by the expired results. */
	logs: SpillLog[];
	/** `prunedAt` stamp of the expired results. */
	expiredAt: number;
}

function addReferences(target: Set<number>, text: string): void {
	for (const match of text.matchAll(SPILL_REFERENCE_RE)) target.add(Number(match[1] ?? match[2]));
}

/** Spill ids the tool layer recorded when the call behind `details` allocated them. */
function claimedSpills(details: unknown, claims = new Set<number>()): Set<number> {
	if (!isRecord(details)) return claims;
	const claim = (holder: unknown): void => {
		if (isRecord(holder) && typeof holder.artifactId === "string" && /^\d+$/.test(holder.artifactId)) {
			claims.add(Number(holder.artifactId));
		}
	};
	const { meta, spotlight } = details;
	if (isRecord(meta)) {
		claim(meta.truncation);
		claim(meta.minimized);
		if (isRecord(meta.limits)) claim(meta.limits.columnTruncated);
	}
	if (isRecord(spotlight) && isRecord(spotlight.original) && typeof spotlight.original.url === "string") {
		const id = parseSpillUrl(spotlight.original.url);
		if (id !== undefined) claims.add(id);
	}
	if (Array.isArray(details.toolCommands)) {
		for (const command of details.toolCommands) {
			if (isRecord(command)) claimedSpills(command.inner, claims);
		}
	}
	return claims;
}

/** Whether `details` record a failure, or work still running when the result was written. */
function failedOrUnfinished(details: JsonRecord): boolean {
	return (
		details.isError === true ||
		details.success === false ||
		details.timedOut === true ||
		details.outputIncomplete === true ||
		(typeof details.error === "string" && details.error !== "") ||
		(typeof details.exitCode === "number" && details.exitCode !== 0) ||
		(isRecord(details.async) && details.async.state !== "completed") ||
		(Array.isArray(details.backgroundJobs) && details.backgroundJobs.length > 0) ||
		(Array.isArray(details.cells) &&
			details.cells.some(cell => !isRecord(cell) || cell.status !== "complete" || (cell.exitCode ?? 0) !== 0)) ||
		(Array.isArray(details.toolCommands) &&
			details.toolCommands.some(command => !isRecord(command) || command.exitCode !== 0))
	);
}

function isExpirable(message: JsonRecord): boolean {
	const { toolName, details } = message;
	if (message.role !== "toolResult" || message.isError !== false || typeof toolName !== "string") return false;
	// Already pruned to a notice (by compaction or an earlier run), or needed verbatim by its provider.
	if (message.prunedAt !== undefined || message.providerMetadata !== undefined) return false;
	if (!Array.isArray(message.content) || !message.content.some(block => isRecord(block) && block.type === "text")) {
		return false;
	}
	const isMcp = isRecord(details) && typeof details.serverName === "string" && typeof details.mcpToolName === "string";
	if (!isMcp && OUTPUT_TOOLS[normalizeToolName(toolName)] !== true) return false;
	return details === undefined || (isRecord(details) && !failedOrUnfinished(details));
}

function expireDetails(details: JsonRecord): void {
	for (const key of OUTPUT_DETAIL_KEYS) delete details[key];
	if (Array.isArray(details.cells)) {
		for (const cell of details.cells) {
			if (!isRecord(cell)) continue;
			cell.output = "";
			delete cell.views;
		}
	}
	if (Array.isArray(details.toolCommands)) {
		for (const command of details.toolCommands) {
			if (isRecord(command) && isRecord(command.inner)) expireDetails(command.inner);
		}
	}
}

/**
 * Replace a tool result's text with {@link EXPIRED_OUTPUT_MARKER}, in place.
 * Images stay. `prunedAt` tells providers that bind signed thinking to the
 * history before it that this history was rewritten.
 */
function expireMessage(message: JsonRecord, expiredAt: number): void {
	const content = message.content as unknown[];
	message.content = [
		{ type: "text", text: EXPIRED_OUTPUT_MARKER },
		...content.filter(block => !isRecord(block) || block.type !== "text"),
	];
	message.prunedAt = expiredAt;
	if (isRecord(message.details)) expireDetails(message.details);
}

/** Whether a run whose last message is `message` ended by itself: a plain final answer or a terminal `yield`. */
function endsRun(message: JsonRecord): boolean {
	if (message.role === "assistant") {
		return (
			message.stopReason === "stop" &&
			Array.isArray(message.content) &&
			!message.content.some(block => isRecord(block) && block.type === "toolCall")
		);
	}
	if (message.role !== "toolResult" || message.toolName !== "yield" || message.isError !== false) return false;
	const item = yieldItem(message.details);
	return item !== undefined && endsRunOnYield(item, false);
}

/** An assistant message without its thinking and its tool calls, except `yield`, which carries the answer. */
function answerText(message: JsonRecord): string {
	if (!Array.isArray(message.content)) return JSON.stringify(message.content) ?? "";
	return JSON.stringify(
		message.content.filter(
			block => !isRecord(block) || (block.type === "toolCall" ? block.name === "yield" : !("thinking" in block)),
		),
	);
}

async function scanTranscript(file: string, killed: boolean, expiredAt: number): Promise<TranscriptScan> {
	const stat = await fs.lstat(file, { bigint: true });
	const scan: TranscriptScan = {
		file,
		stat,
		eligible: false,
		candidates: new Set(),
		references: new Set(),
		ownReferences: new Set(),
	};
	/** Parent of each entry, and for a turn entry whether the run ended there. */
	const entries = new Map<string, { parent: unknown; ended?: boolean }>();
	let leaf: unknown;
	let isTask = false;
	let sawInit = false;
	let sawTurn = false;
	let index = -1;
	for await (const { bytes, text } of transcriptLines(file)) {
		index += 1;
		const record = parseRecord(text);
		if (!isRecord(record)) {
			addReferences(scan.references, text);
			addReferences(scan.ownReferences, text);
			continue;
		}
		if (record.type === "session") {
			// Headers older than `forkTrigger` have none; the entry order below still tells a clone apart.
			isTask = record.forkTrigger === undefined || record.forkTrigger === "task";
		} else if (record.type === "session_init") {
			sawInit = true;
		} else if (record.type === "custom" && record.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE) {
			isTask = false;
		}
		const message = record.type === "message" && isRecord(record.message) ? record.message : undefined;
		const isTurn = record.type === "message" || record.type === "custom_message";
		if (isTurn && !sawTurn) {
			// A Task records its contract before its first message; a clone's copied messages come first.
			sawTurn = true;
			if (!sawInit) isTask = false;
		}
		if (typeof record.id === "string" && record.type !== "session") {
			entries.set(record.id, {
				parent: record.parentId,
				ended: isTurn ? message !== undefined && endsRun(message) : undefined,
			});
			leaf = record.activeLeafId !== undefined ? record.activeLeafId : record.id;
		}
		if (message && isExpirable(message)) {
			const claims = claimedSpills(message.details);
			const references = new Set(claims);
			addReferences(references, text);
			expireMessage(message, expiredAt);
			const saved = bytes.length - Buffer.byteLength(JSON.stringify(record));
			if (saved > 0) {
				scan.candidates.add({ index, bytes: saved, claims, references });
				continue;
			}
		}
		addReferences(scan.references, text);
		addReferences(scan.ownReferences, message?.role === "assistant" ? answerText(message) : text);
	}
	// The last turn entry on the active branch says whether the subagent finished.
	let tail = typeof leaf === "string" ? entries.get(leaf) : undefined;
	for (let steps = entries.size; tail && tail.ended === undefined && steps > 0; steps--) {
		tail = typeof tail.parent === "string" ? entries.get(tail.parent) : undefined;
	}
	scan.eligible = isTask && !killed && tail?.ended === true && stat.isFile() && stat.nlink === 1n;
	if (!scan.eligible) {
		for (const candidate of scan.candidates) keepCandidate(scan, candidate);
	}
	return scan;
}

function keepCandidate(scan: TranscriptScan, candidate: ExpiryCandidate): void {
	scan.candidates.delete(candidate);
	for (const id of candidate.references) {
		scan.references.add(id);
		scan.ownReferences.add(id);
	}
}

/**
 * Spill logs of a family by id; undefined for an id that has a log which must
 * stay. `files` are the family's files under `artifactsDir`.
 */
async function collectSpillLogs(
	artifactsDir: string,
	files: readonly string[],
): Promise<Map<number, SpillLog | undefined>> {
	const logs = new Map<number, SpillLog | undefined>();
	const layouts = new Set<string>();
	let highest = -1;
	for (const file of files) {
		const relativeDir = path.relative(artifactsDir, path.dirname(file));
		const name = path.basename(file);
		const current = spillIdOfFileName(name);
		const legacy = LEGACY_SPILL_RE.exec(name)?.[1];
		const id = current ?? (legacy === undefined ? undefined : Number(legacy));
		if (id === undefined) continue;
		if (relativeDir === LOCAL_ROOT_DIR) {
			if (current === undefined) continue;
			layouts.add("local");
			highest = Math.max(highest, id);
		} else if (relativeDir.startsWith(`${LOCAL_ROOT_DIR}${path.sep}`)) {
			// A file an agent wrote to its own `local://` folder.
			continue;
		} else {
			// Older sessions: the family's folder, or a subagent's own before it shared the root's manager.
			layouts.add(relativeDir === "" && current === undefined ? "legacy" : `other:${relativeDir}`);
		}
		const stat = await fs.lstat(file, { bigint: true });
		logs.set(id, !logs.has(id) && stat.isFile() && stat.nlink === 1n ? { file, stat } : undefined);
	}
	const [layout] = layouts;
	if (layouts.size !== 1 || layout?.startsWith("other:")) {
		// More than one id space: an id does not say which log it means.
		for (const id of logs.keys()) logs.set(id, undefined);
	}
	if (highest >= 0) logs.set(highest, undefined);
	return logs;
}

/**
 * Plan expiring the output of every finished subagent in the family of
 * `rootTranscript`. `files` are all of the family's files, the root transcript
 * included. Before applying, the caller takes the family's leases and checks
 * that no file in it was written since.
 */
export async function planSubagentOutput(
	rootTranscript: string,
	files: readonly string[],
): Promise<SubagentOutputPlan[]> {
	const artifactsDir = sessionArtifactsPath(rootTranscript);
	// Through a link, the tree could be another session's, whose root this family does not include.
	if (files.length === 1 || !(await fs.lstat(artifactsDir)).isDirectory()) return [];
	const present = new Set(files);
	const expiredAt = Date.now();
	const scans: TranscriptScan[] = [];
	for (const { file, aborted } of await listSubSessionFiles(rootTranscript, { includeCompressed: true })) {
		if (present.delete(file)) scans.push(await scanTranscript(file, aborted, expiredAt));
	}
	if (scans.every(scan => scan.candidates.size === 0)) return [];
	present.delete(rootTranscript);
	const logs = await collectSpillLogs(artifactsDir, [...present]);

	const claimCounts = new Map<number, number>();
	for (const scan of scans) {
		for (const { claims } of scan.candidates) {
			for (const id of claims) claimCounts.set(id, (claimCounts.get(id) ?? 0) + 1);
		}
	}
	/** Spill ids named outside the subagent transcripts: the root, advisors, answers, notes. */
	const outside = new Set<number>();
	if ([...claimCounts.keys()].some(id => logs.get(id))) {
		for (const id of claimCounts.keys()) {
			const log = logs.get(id);
			if (log) present.delete(log.file);
		}
		for (const file of [rootTranscript, ...present]) {
			for await (const { text } of transcriptLines(file)) addReferences(outside, text);
		}
	}
	const mustStay = (id: number, owner: TranscriptScan): boolean =>
		logs.has(id) &&
		(logs.get(id) === undefined ||
			claimCounts.get(id) !== 1 ||
			outside.has(id) ||
			scans.some(scan => (scan === owner ? scan.ownReferences : scan.references).has(id)));
	// Keeping a result keeps what it names, which can hold back another result's log.
	for (let settled = false; !settled;) {
		settled = true;
		for (const scan of scans) {
			for (const candidate of scan.candidates) {
				if (![...candidate.claims].some(id => mustStay(id, scan))) continue;
				keepCandidate(scan, candidate);
				settled = false;
			}
		}
	}

	const plans: SubagentOutputPlan[] = [];
	for (const { file, stat, candidates } of scans) {
		if (candidates.size === 0) continue;
		const plan = { file, stat, expire: new Set<number>(), bytes: 0, logs: [] as SpillLog[], expiredAt };
		for (const candidate of candidates) {
			plan.expire.add(candidate.index);
			plan.bytes += candidate.bytes;
			for (const id of candidate.claims) {
				const log = logs.get(id);
				if (log) plan.logs.push(log);
			}
		}
		plans.push(plan);
	}
	return plans;
}

/**
 * Publish the planned transcript ({@link rewriteTranscript}), then delete the
 * logs its expired results owned. Undefined, changing nothing, when the
 * transcript changed since it was planned; a log that changed since stays.
 */
export async function applySubagentOutput(
	plan: SubagentOutputPlan,
	storage: FileSessionStorage,
): Promise<{ deletedLogs: number } | undefined> {
	const published = await rewriteTranscript(
		plan,
		(text, index) => {
			if (!plan.expire.has(index)) return undefined;
			const record = parseRecord(text);
			if (!isRecord(record) || !isRecord(record.message)) return undefined;
			expireMessage(record.message, plan.expiredAt);
			return JSON.stringify(record);
		},
		storage,
	);
	if (!published) return undefined;
	let deletedLogs = 0;
	for (const log of plan.logs) {
		if (!unchangedSincePlan(log)) continue;
		fsSync.unlinkSync(log.file);
		deletedLogs += 1;
	}
	return { deletedLogs };
}
