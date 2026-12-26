/**
 * Expiry of old subagent tool output (`omp gc --subagent-output`).
 *
 * In a session family (a root transcript plus its artifact tree) that has been
 * idle, the successful tool results of finished Task subagents lose their text,
 * except its end, to a marker. Only those transcripts are rewritten. No file is deleted: the
 * marker names every spill log (`local://<N>.log`) the result referred to, so
 * a full output saved there can still be read.
 *
 * What a tool recorded about its result is trusted: a failure recorded as a
 * success expires, and only what it says at its end is kept.
 */
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { errorMessage, isEnoent, isRecord, spillUrl, spillUrlIds } from "@oh-my-pi/pi-utils";
import { formatExpiredOutputNotice } from "@oh-my-pi/pi-utils/expired-output";
import { insideSurrogatePair } from "@oh-my-pi/pi-utils/regex/alphabet";
import { extractUriScheme } from "../internal-urls/parse";
import { SHAKE_DELTA_TYPE } from "../session/compaction/types";
import { sessionArtifactsPath } from "../session/session-db-purge";
import { CURRENT_SESSION_VERSION } from "../session/session-entries";
import type { FileSessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { parseRecord, rewriteTranscript, transcriptLines } from "./gc-strip";

/** Characters kept from the end of a result, where errors usually are. */
const KEPT_CHARS = 2000;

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
/**
 * Objects in `details` that outlive the text: pointers to saved output, the
 * paths a read resolved, change records, images and state. Plain values stay too; any other object can repeat
 * the text and goes.
 */
const KEPT_DETAILS: Record<string, true> = {
	meta: true,
	spotlight: true,
	access: true,
	async: true,
	changes: true,
	images: true,
	readTarget: true,
	suffixResolution: true,
	displayReadTargets: true,
	displayReadTargetLinks: true,
};
/** Where result metadata names the log that holds the full output. */
const ARTIFACT_ID_RE = /"artifactId":"(\d+)"/g;
const BLOB_REF_RE = /\bblob:sha256:[a-f0-9]{64}\b/gi;

type JsonRecord = Record<string, unknown>;

/** A successful tool result whose text is only output, and longer than what is kept of it. */
interface ExpirableResult {
	message: JsonRecord;
	content: readonly unknown[];
	/** Its text blocks, joined. */
	text: string;
	details?: JsonRecord;
}

/** What expiring one subagent transcript removes, planned against the file as it was at `stat`. */
export interface SubagentOutputPlan {
	file: string;
	stat: BigIntStats;
	/** Marker of each expiring result, by line index. */
	markers: Map<number, string>;
	/** JSONL bytes removed; uncompressed for an archived `.jsonl.gz`. */
	bytes: number;
	/** `prunedAt` stamp of the expired results. */
	expiredAt: number;
}

/** Whether `toolName` is in {@link OUTPUT_TOOLS}, or an MCP tool by its result's `details`. */
function isOutputTool(toolName: unknown, details: unknown): boolean {
	if (isRecord(details) && typeof details.serverName === "string" && typeof details.mcpToolName === "string") {
		return true;
	}
	// The recorded name as it is: an extension's `search` or `Read` is not the built-in.
	return typeof toolName === "string" && Object.hasOwn(OUTPUT_TOOLS, toolName);
}

/**
 * Whether `details` are those of a `proc://` read, alone or in a path list. Its text can be the
 * only copy: job output lives in the process, and a resumed session reads job states back. Only
 * job and service snapshots record `proc`; a stream page and a list name their URLs instead.
 */
function readsProc({ proc, meta, displayReadTargets }: JsonRecord): boolean {
	const isProcUrl = (target: unknown) => typeof target === "string" && extractUriScheme(target) === "proc";
	return (
		proc !== undefined ||
		(isRecord(meta) && isRecord(meta.source) && isProcUrl(meta.source.value)) ||
		(Array.isArray(displayReadTargets) && displayReadTargets.some(isProcUrl))
	);
}

/**
 * Whether `details` record a failure, work still running when the result was
 * written, or a tool command whose own result would stay.
 */
function mustStay(details: JsonRecord): boolean {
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
		// Paths a search skipped, and files it could not parse.
		(Array.isArray(details.missingPaths) && details.missingPaths.length > 0) ||
		(Array.isArray(details.parseErrors) && details.parseErrors.length > 0) ||
		readsProc(details) ||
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
					(command.mode !== "help" && !isOutputTool(command.tool, command.inner)) ||
					(isRecord(command.inner) && mustStay(command.inner)),
			))
	);
}

function expirableResult(message: JsonRecord): ExpirableResult | undefined {
	const { toolName, content, details } = message;
	if (message.role !== "toolResult" || message.isError !== false || typeof toolName !== "string") return undefined;
	// Already pruned to a notice (by compaction or an earlier run), or needed verbatim by its provider.
	if (message.prunedAt !== undefined || message.providerMetadata !== undefined) return undefined;
	if (!Array.isArray(content)) return undefined;
	const text = content.flatMap(block => (isRecord(block) && block.type === "text" ? [block.text] : [])).join("\n");
	if (text.length <= KEPT_CHARS) return undefined;
	if (details !== undefined && (!isRecord(details) || mustStay(details))) return undefined;
	if (!isOutputTool(toolName, details)) return undefined;
	return { message, content, text, details };
}

/**
 * Replace a tool result's text with `marker` and its end, in place. Images stay. `prunedAt`
 * tells providers that bind signed thinking to the history before it that this
 * history was rewritten.
 */
function expireResult({ message, content, text, details }: ExpirableResult, marker: string, expiredAt: number): void {
	const cut = text.length - KEPT_CHARS;
	message.content = [
		{ type: "text", text: marker },
		{ type: "text", text: text.slice(insideSurrogatePair(text, cut) ? cut + 1 : cut) },
		...content.filter(block => !isRecord(block) || block.type !== "text"),
	];
	message.prunedAt = expiredAt;
	for (const [key, value] of Object.entries(details ?? {})) {
		if (key === "displayContent" || (typeof value === "object" && KEPT_DETAILS[key] !== true)) delete details![key];
	}
	// Its map gives the original line of each line of the text, or of a held-out result's `shapedUrl` log.
	const original = isRecord(details?.spotlight) ? details.spotlight.original : undefined;
	if (isRecord(original) && original.shapedUrl === undefined) delete original.map;
}

/** Whether a run whose last message is `message` finished: a plain final answer or a terminal `yield` without an error. */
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
	return item?.status === "success" && endsRunOnYield(item, false);
}

/** Ids of the entries whose result text `record`, a shake pass, replaced in the model's context. */
function shakenResults(record: JsonRecord): unknown[] {
	if (record.type !== "custom" || record.customType !== SHAKE_DELTA_TYPE) return [];
	if (!isRecord(record.data) || !Array.isArray(record.data.ops)) return [];
	return record.data.ops.flatMap(op => (isRecord(op) && op.kind === "toolResult" ? [op.entryId] : []));
}

/** Plan expiring `file`; undefined unless it is a finished Task subagent's with output to expire. */
async function planTranscript(file: string): Promise<SubagentOutputPlan | undefined> {
	const stat = await fs.lstat(file, { bigint: true });
	// A rename would split hard links.
	if (!stat.isFile() || stat.nlink !== 1n) return undefined;
	const plan: SubagentOutputPlan = { file, stat, markers: new Map(), bytes: 0, expiredAt: Date.now() };
	/** Parent of each entry, and for a turn entry whether the run ended there, and whether by a `yield`. */
	const entries = new Map<string, { parent: unknown; ended?: boolean; yielded?: boolean }>();
	const expirable: { index: number; id: unknown; marker: string; saved: number }[] = [];
	const shaken = new Set<unknown>();
	let leaf: unknown;
	let sawHeader = false;
	/** Every Task records one; an agent an extension ran elsewhere (`ctx.startAgent`), whose tools are not omp's, never does. */
	let sawInit = false;
	/** Whether the run owes its result through `yield`: only one with an output schema has that tool. */
	let owesYield = false;
	let index = -1;
	for await (const { bytes, text } of transcriptLines(file)) {
		index += 1;
		if (text.trim() === "") continue;
		const record = parseRecord(text);
		// Damaged, or written in a format this build does not read.
		if (!isRecord(record)) return undefined;
		if (record.type === "session") {
			if (typeof record.version === "number" && record.version > CURRENT_SESSION_VERSION) return undefined;
			if (record.forkTrigger !== "task") return undefined;
			sawHeader = true;
			continue;
		}
		if (record.type === "session_init") {
			sawInit = true;
			owesYield = record.outputSchema !== undefined;
		}
		const message = record.type === "message" && isRecord(record.message) ? record.message : undefined;
		const isTurn = record.type === "message" || record.type === "custom_message";
		if (typeof record.id === "string") {
			const ended = isTurn ? message !== undefined && endsRun(message) : undefined;
			entries.set(record.id, { parent: record.parentId, ended, yielded: ended && message?.role === "toolResult" });
			leaf = record.activeLeafId !== undefined ? record.activeLeafId : record.id;
		}
		for (const id of shakenResults(record)) shaken.add(id);
		const result = message && expirableResult(message);
		if (!result) continue;
		const ids = new Set(spillUrlIds(text));
		for (const match of text.matchAll(ARTIFACT_ID_RE)) ids.add(Number(match[1]));
		const marker = formatExpiredOutputNotice([...ids].map(spillUrl));
		expireResult(result, marker, plan.expiredAt);
		const rewritten = JSON.stringify(record);
		const saved = bytes.length - Buffer.byteLength(rewritten);
		// Dropping the last reference to a blob would let the blob sweep delete it.
		if (saved <= 0 || text.match(BLOB_REF_RE)?.some(ref => !rewritten.includes(ref))) continue;
		expirable.push({ index, id: record.id, marker, saved });
	}
	for (const { index, id, marker, saved } of expirable) {
		// A shake edit applies only to the text it was made for: without it, a resume would
		// send the marker and the kept end in place of the shorter text the edit left.
		if (shaken.has(id)) continue;
		plan.markers.set(index, marker);
		plan.bytes += saved;
	}
	// The last turn entry on the active branch says whether the subagent finished. If the run owes a `yield`,
	// that entry must be it: after an earlier one, a reused worker or a late job result can owe another.
	let tail = typeof leaf === "string" ? entries.get(leaf) : undefined;
	for (let steps = entries.size; tail && tail.ended === undefined && steps > 0; steps--) {
		tail = typeof tail.parent === "string" ? entries.get(tail.parent) : undefined;
	}
	const finished = tail?.ended === true && (!owesYield || tail.yielded === true);
	return sawHeader && sawInit && finished && plan.markers.size > 0 ? plan : undefined;
}

/**
 * Plan expiring the output of every finished subagent in the family of
 * `rootTranscript`. Before applying, the caller takes the family's leases and
 * checks that no file in it was written since. A transcript that cannot be read
 * is reported to `errors` and does not affect the others.
 */
export async function planSubagentOutput(rootTranscript: string, errors: string[]): Promise<SubagentOutputPlan[]> {
	try {
		// Through a link, the tree could be another session's, whose root this family does not include.
		if (!(await fs.lstat(sessionArtifactsPath(rootTranscript))).isDirectory()) return [];
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const plans: SubagentOutputPlan[] = [];
	for (const { file, aborted } of await listSubSessionFiles(rootTranscript, { includeCompressed: true })) {
		if (aborted) continue;
		try {
			const plan = await planTranscript(file);
			if (plan) plans.push(plan);
		} catch (error) {
			if (!isEnoent(error)) errors.push(`${file}: ${errorMessage(error)}`);
		}
	}
	return plans;
}

/** Publish the planned transcript ({@link rewriteTranscript}). False, changing nothing, when it changed since. */
export function applySubagentOutput(plan: SubagentOutputPlan, storage: FileSessionStorage): Promise<boolean> {
	return rewriteTranscript(
		plan,
		(text, index) => {
			const marker = plan.markers.get(index);
			const record = marker === undefined ? undefined : parseRecord(text);
			const result = isRecord(record) && isRecord(record.message) ? expirableResult(record.message) : undefined;
			if (marker === undefined || !result) return undefined;
			expireResult(result, marker, plan.expiredAt);
			return JSON.stringify(record);
		},
		storage,
	);
}
