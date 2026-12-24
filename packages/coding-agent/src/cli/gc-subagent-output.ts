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
 * - nothing that stays names it: no record as it reads after the expiry, no
 *   tool call, no other file in the tree (such as `<id>.md`), no backup of the
 *   root, and no log that itself stays. A reference that cannot be read, such
 *   as a glob or a URL that does not decode, counts as naming every log.
 *
 * Any other log stays, and so does the result that claims it, so a later run
 * can still tell whose it is. The highest-numbered log always stays: a resumed
 * session numbers new spills after it, so a deleted log's URL is never reused.
 */
import type { BigIntStats } from "node:fs";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord, parseSpillUrl, spillIdOfFileName } from "@oh-my-pi/pi-utils";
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
/** `details` fields that repeat or describe a result's text; a shell trace records the output it saw. */
const OUTPUT_DETAIL_KEYS = [
	"meta",
	"trace",
	"truncation",
	"displayContent",
	"rawContent",
	"structuredContent",
] as const;
/** Spill file names before they moved to the `local://` root: `<N>.<tool>.log` in the session's folder. */
const LEGACY_SPILL_RE = /^(\d+)\..+\.log$/;
/** Any `<N>.log` or legacy `<N>.<tool>.log` name, wherever it appears. */
const LOG_NAME_RE = /(?<!\d)(\d+)(?=\.(?:[^\s"'\\/]{1,200}\.)?log\b)/gi;
/** Ids that may lack `.log`: `local://<N>`, a legacy `artifact://<N>`, or an `artifactId` field. */
const BARE_ID_RE = /(?:\blocal:?[\\/]+|\bartifact(?::\/\/|Id\W{1,8}))(\d+)/gi;
/** The rest of a `local://` URL (`local:/` once a path function collapsed it), or of a path below a `local` folder. */
const LOCAL_NAME_RE = /(?:\b(local):[\\/]*|(?<!\/usr)[\\/]local[\\/]+)([^\s"'`<>\\]*)/gi;
/** A `local://` prefix joined to a computed name: `"local://" + name`. */
const JOINED_URL_RE = /\blocal:\/+[^\s"'`]*\\?["'`]\s*\+/i;
/** A command that enters the spill root, after which a bare glob can name any log. */
const ENTERS_LOCAL_RE = /(?:[\\/]local[\\/]?|\blocal:\/+)\\?["']?\s*(?:&&|;|\\n)/i;
const LOG_PATTERN_RE = /(?:[*?\]}]|\$\w+)\.log\b/i;

/** First bytes of gzip, zstd, xz, bzip2, 7z and zip data. */
const COMPRESSED_RE = /^(?:\x1f\x8b|\x28\xb5\x2f\xfd|\xfd7zXZ|BZh|7z\xbc\xaf|PK\x03\x04)/;
const JOURNAL_RE = /\.jsonl(?:\.gz|\..*\.bak)?$/;

type JsonRecord = Record<string, unknown>;

interface SpillLog {
	file: string;
	stat: BigIntStats;
}

/** Spill ids that something names. */
interface SpillReferences {
	ids: Set<number>;
	/** Something names a log this pass cannot identify, so it could be any. */
	any: boolean;
}

/** A successful tool result whose text is only output. */
interface ExpirableResult {
	message: JsonRecord;
	content: readonly unknown[];
	details?: JsonRecord;
}

/** A tool result that can expire. */
interface ExpiryCandidate {
	index: number;
	/** JSONL bytes its expiry removes. */
	bytes: number;
	/** Spill ids its metadata says the call allocated. */
	claims: ReadonlySet<number>;
	/** What the record names while it is kept. */
	references: SpillReferences;
}

interface TranscriptScan {
	file: string;
	stat: BigIntStats;
	/** The file has a session header, so this build reads its format and its lease can be probed. */
	readable: boolean;
	/** Empty unless the transcript is a finished Task subagent's and this file is its only link. */
	candidates: Set<ExpiryCandidate>;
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

function newReferences(): SpillReferences {
	return { ids: new Set(), any: false };
}

/**
 * Add every spill `text` could name, as `local://` resolves it: percent-escapes
 * are decoded once. Matches too much on purpose, since that only keeps a log.
 */
function addReferences(target: SpillReferences, text: string): void {
	for (const match of text.matchAll(LOG_NAME_RE)) target.ids.add(Number(match[1]));
	for (const match of text.matchAll(BARE_ID_RE)) target.ids.add(Number(match[1]));
	for (const [, scheme, rest = ""] of text.matchAll(LOCAL_NAME_RE)) {
		let name = rest;
		if (scheme && rest.includes("%")) {
			try {
				name = decodeURIComponent(rest);
			} catch {
				target.any = true;
				return;
			}
			for (const match of name.matchAll(LOG_NAME_RE)) target.ids.add(Number(match[1]));
		}
		// A glob, brace list or variable names any log, unless it ends in another extension.
		if (/^\d+\.log\b/i.test(name) || !/[*?[{$]/.test(name) || (!scheme && name.includes("/"))) continue;
		if (!/\.(?!log\b)[a-z]\w*\W*$/i.test(name)) target.any = true;
	}
	if (JOINED_URL_RE.test(text) || (ENTERS_LOCAL_RE.test(text) && LOG_PATTERN_RE.test(text))) target.any = true;
	// The loader restores these records from the blob store; what they name is not in this line.
	if (text.includes('"cursorHistory"') && text.includes("blob:sha256:")) target.any = true;
}

function mergeReferences(target: SpillReferences, source: SpillReferences): void {
	for (const id of source.ids) target.ids.add(id);
	target.any ||= source.any;
}

/**
 * Whether a journal line is JSON text, even if cut short. Any other content was
 * written in a format this build does not read, so what it names is unknown.
 */
function isJournalLine(text: string): boolean {
	const line = text.trimStart();
	return line === "" || line.startsWith("{");
}

async function addFileReferences(target: SpillReferences, file: string): Promise<void> {
	const isJournal = JOURNAL_RE.test(file);
	let first = true;
	for await (const { bytes, text } of transcriptLines(file)) {
		if (first && COMPRESSED_RE.test(Buffer.from(bytes.subarray(0, 8)).toString("latin1"))) target.any = true;
		first = false;
		if (isJournal && !isJournalLine(text)) target.any = true;
		addReferences(target, text);
	}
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
	if (isRecord(spotlight) && isRecord(spotlight.original)) {
		for (const url of [spotlight.original.url, spotlight.original.shapedUrl]) {
			const id = typeof url === "string" ? parseSpillUrl(url) : undefined;
			if (id !== undefined) claims.add(id);
		}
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
		// A fetch that got no page, and a search its deadline or its judge cut short.
		details.method === "failed" ||
		details.method === "blocked" ||
		(details.coverage !== undefined && details.coverage !== "complete") ||
		// A service outlives the call that started it; its result is a start or readiness report.
		details.service !== undefined ||
		(isRecord(details.meta) && details.meta.artifactError !== undefined) ||
		(isRecord(details.async) && details.async.state !== "completed") ||
		(Array.isArray(details.backgroundJobs) && details.backgroundJobs.length > 0) ||
		(Array.isArray(details.cells) &&
			details.cells.some(cell => !isRecord(cell) || cell.status !== "complete" || (cell.exitCode ?? 0) !== 0)) ||
		(Array.isArray(details.toolCommands) &&
			details.toolCommands.some(
				command =>
					!isRecord(command) ||
					command.exitCode !== 0 ||
					(isRecord(command.inner) && failedOrUnfinished(command.inner)),
			))
	);
}

function expirableResult(message: JsonRecord): ExpirableResult | undefined {
	const { toolName, content, details } = message;
	if (message.role !== "toolResult" || message.isError !== false || typeof toolName !== "string") return undefined;
	// Already pruned to a notice (by compaction or an earlier run), or needed verbatim by its provider.
	if (message.prunedAt !== undefined || message.providerMetadata !== undefined) return undefined;
	if (!Array.isArray(content) || !content.some(block => isRecord(block) && block.type === "text")) return undefined;
	if (details !== undefined && (!isRecord(details) || failedOrUnfinished(details))) return undefined;
	const isMcp = typeof details?.serverName === "string" && typeof details.mcpToolName === "string";
	if (!isMcp && OUTPUT_TOOLS[normalizeToolName(toolName)] !== true) return undefined;
	return { message, content, details };
}

function expireDetails(details: JsonRecord): void {
	for (const key of OUTPUT_DETAIL_KEYS) delete details[key];
	if (isRecord(details.spotlight)) {
		// The original's text went with its log, and the line map means nothing without it.
		delete details.spotlight.original;
		delete details.spotlight.request;
	}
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
function expireResult({ message, content, details }: ExpirableResult, expiredAt: number): void {
	message.content = [
		{ type: "text", text: EXPIRED_OUTPUT_MARKER },
		...content.filter(block => !isRecord(block) || block.type !== "text"),
	];
	message.prunedAt = expiredAt;
	if (!details) return;
	expireDetails(details);
	// An eval card shows its cells' output instead of the content.
	const lastCell: unknown = Array.isArray(details.cells) ? details.cells.at(-1) : undefined;
	if (isRecord(lastCell)) lastCell.output = EXPIRED_OUTPUT_MARKER;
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

/**
 * Find the results of `file` that can expire, adding to `retained` what every
 * record names as it reads after the expiry.
 */
async function scanTranscript(
	file: string,
	killed: boolean,
	expiredAt: number,
	retained: SpillReferences,
): Promise<TranscriptScan> {
	const stat = await fs.lstat(file, { bigint: true });
	const scan: TranscriptScan = { file, stat, readable: false, candidates: new Set() };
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
			if (!isJournalLine(text)) retained.any = true;
			addReferences(retained, text);
			continue;
		}
		if (record.type === "session") {
			scan.readable = true;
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
		const result = message && expirableResult(message);
		if (result) {
			const claims = claimedSpills(result.details);
			const references = newReferences();
			for (const id of claims) references.ids.add(id);
			addReferences(references, text);
			expireResult(result, expiredAt);
			const rewritten = JSON.stringify(record);
			const saved = bytes.length - Buffer.byteLength(rewritten);
			if (saved > 0) {
				scan.candidates.add({ index, bytes: saved, claims, references });
				addReferences(retained, rewritten);
				continue;
			}
		}
		addReferences(retained, text);
	}
	// The last turn entry on the active branch says whether the subagent finished.
	let tail = typeof leaf === "string" ? entries.get(leaf) : undefined;
	for (let steps = entries.size; tail && tail.ended === undefined && steps > 0; steps--) {
		tail = typeof tail.parent === "string" ? entries.get(tail.parent) : undefined;
	}
	if (!isTask || killed || tail?.ended !== true || !stat.isFile() || stat.nlink !== 1n) {
		for (const { references } of scan.candidates) mergeReferences(retained, references);
		scan.candidates.clear();
	}
	return scan;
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

async function hasSessionHeader(file: string): Promise<boolean> {
	for await (const { text } of transcriptLines(file)) {
		const record = parseRecord(text);
		if (!isRecord(record)) return false;
		if (record.type === "session") return true;
	}
	return false;
}

/**
 * Files outside the family's listing that can lead to its logs: rewrite backups
 * beside the root, and targets of links in its tree. A link to a log adds the
 * log to `retained`.
 */
async function collectLinkedFiles(
	rootTranscript: string,
	artifactsDir: string,
	logs: ReadonlyMap<number, SpillLog | undefined>,
	retained: SpillReferences,
): Promise<string[]> {
	const backupPrefix = `${path.basename(artifactsDir)}.jsonl.`;
	const dir = path.dirname(rootTranscript);
	const found = (await fs.readdir(dir))
		.filter(name => name.startsWith(backupPrefix) && name.endsWith(".bak"))
		.map(name => path.join(dir, name));
	const realRoot = await fs.realpath(artifactsDir);
	const idByPath = new Map<string, number>();
	for (const [id, log] of logs) {
		if (log) idByPath.set(path.join(realRoot, path.relative(artifactsDir, log.file)), id);
	}
	for (const entry of await fs.readdir(artifactsDir, { recursive: true, withFileTypes: true })) {
		if (!entry.isSymbolicLink()) continue;
		let target: string;
		try {
			target = await fs.realpath(path.join(entry.parentPath, entry.name));
			if (!(await fs.stat(target)).isFile()) continue;
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		const id = idByPath.get(target);
		if (id !== undefined) retained.ids.add(id);
		else if (!target.startsWith(realRoot + path.sep)) found.push(target);
	}
	return found;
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
	if (!(await hasSessionHeader(rootTranscript))) return [];
	const present = new Set(files);
	const expiredAt = Date.now();
	/** What the family names once every candidate has expired and its logs are gone. */
	const retained = newReferences();
	const scans: TranscriptScan[] = [];
	for (const { file, aborted } of await listSubSessionFiles(rootTranscript, { includeCompressed: true })) {
		if (present.delete(file)) scans.push(await scanTranscript(file, aborted, expiredAt, retained));
	}
	if (scans.some(scan => !scan.readable) || scans.every(scan => scan.candidates.size === 0)) return [];
	present.delete(rootTranscript);
	const logs = await collectSpillLogs(artifactsDir, [...present]);

	const claimCounts = new Map<number, number>();
	for (const scan of scans) {
		for (const { claims } of scan.candidates) {
			for (const id of claims) claimCounts.set(id, (claimCounts.get(id) ?? 0) + 1);
		}
	}
	if ([...claimCounts.keys()].some(id => logs.get(id))) {
		// Searched below if they turn out to stay.
		for (const id of claimCounts.keys()) {
			const log = logs.get(id);
			if (log) present.delete(log.file);
		}
		const linked = await collectLinkedFiles(rootTranscript, artifactsDir, logs, retained);
		for (const file of new Set([rootTranscript, ...present, ...linked])) await addFileReferences(retained, file);
	}
	const mustStay = (id: number): boolean =>
		logs.has(id) && (logs.get(id) === undefined || claimCounts.get(id) !== 1 || retained.any || retained.ids.has(id));
	// Keeping a result keeps what it names, and what its logs name in turn.
	for (let settled = false; !settled;) {
		settled = true;
		for (const scan of scans) {
			for (const candidate of scan.candidates) {
				if (![...candidate.claims].some(mustStay)) continue;
				scan.candidates.delete(candidate);
				mergeReferences(retained, candidate.references);
				for (const id of candidate.claims) {
					const log = logs.get(id);
					if (log) await addFileReferences(retained, log.file);
				}
				settled = false;
			}
		}
	}

	const plans: SubagentOutputPlan[] = [];
	for (const { file, stat, candidates } of scans) {
		if (candidates.size === 0) continue;
		const expire = new Set<number>();
		const plan: SubagentOutputPlan = { file, stat, expire, bytes: 0, logs: [], expiredAt };
		for (const candidate of candidates) {
			expire.add(candidate.index);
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
 * Publish the planned transcript ({@link rewriteTranscript}). False, changing
 * nothing, when it changed since it was planned.
 */
export function publishExpiredTranscript(plan: SubagentOutputPlan, storage: FileSessionStorage): Promise<boolean> {
	return rewriteTranscript(
		plan,
		(text, index) => {
			if (!plan.expire.has(index)) return undefined;
			const record = parseRecord(text);
			const result = isRecord(record) && isRecord(record.message) ? expirableResult(record.message) : undefined;
			if (!result) return undefined;
			expireResult(result, plan.expiredAt);
			return JSON.stringify(record);
		},
		storage,
	);
}

/**
 * Delete the logs the planned results owned; returns how many. Any transcript
 * of the family can name them until its own rewrite is published, so call this
 * only after every plan of the family was. A log that changed since stays.
 */
export function deleteExpiredLogs(plan: SubagentOutputPlan): number {
	let deleted = 0;
	for (const log of plan.logs) {
		if (!unchangedSincePlan(log)) continue;
		fsSync.unlinkSync(log.file);
		deleted += 1;
	}
	return deleted;
}
