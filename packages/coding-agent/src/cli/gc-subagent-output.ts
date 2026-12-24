/**
 * Expiry of old subagent tool output (`omp gc --subagent-output`).
 *
 * In a session family (a root transcript plus its artifact tree) that has been
 * idle, the successful tool results of finished Task subagents lose their text
 * to a marker. Only those transcripts are rewritten. No file is deleted: the
 * marker names every spill log (`local://<N>.log`) the result referred to, so
 * a full output saved there can still be read.
 *
 * What must stay is told by what the tools record about a failed or incomplete
 * result, which older builds did not all do. A transcript is therefore left
 * alone unless builds from {@link OLDEST_WRITER} on wrote every entry of it.
 */
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { errorMessage, isEnoent, isRecord, spillUrl, spillUrlIds } from "@oh-my-pi/pi-utils";
import { sessionArtifactsPath } from "../session/session-db-purge";
import { CURRENT_SESSION_VERSION, SESSION_TITLE_SLOT_ENTRY_TYPE } from "../session/session-entries";
import type { FileSessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { normalizeToolName } from "../tools/builtin-names";
import { formatExpiredOutputNotice } from "../tools/output-meta-format";
import { parseRecord, rewriteTranscript, transcriptLines } from "./gc-strip";

/** The oldest build whose results {@link mustStay} can judge; checked against every tool in {@link OUTPUT_TOOLS}. */
const OLDEST_WRITER = "19.8.14";
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;

/**
 * Built-in tools whose results are only output. Results that carry state,
 * answers or change records (`yield`, `task`, `todo`, `ask`, `edit`, ...) stay,
 * as do those of tools this list does not know. So do those of `grep`, `lsp`
 * and `ast_grep`, which can say only in their text that they are incomplete.
 */
const OUTPUT_TOOLS: Record<string, true> = {
	read: true,
	bash: true,
	glob: true,
	find: true,
	eval: true,
	web_search: true,
};
/**
 * Objects in `details` that outlive the text: pointers to saved output, change
 * records, images and state. Plain values stay too; any other object can repeat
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
};
/** Where result metadata names the log that holds the full output. */
const ARTIFACT_ID_RE = /"artifactId":"(\d+)"/g;
/** The line `read` gives for a file, or one part of a list, that it could not decode. */
const UNREAD_RE = /^\[Cannot read /m;
const BLOB_REF_RE = /\bblob:sha256:[a-f0-9]{64}\b/gi;

type JsonRecord = Record<string, unknown>;

/** A successful tool result whose text is only output. */
interface ExpirableResult {
	message: JsonRecord;
	content: readonly unknown[];
	details?: JsonRecord;
}

/** What expiring one subagent transcript removes, planned against the file as it was at `stat`. */
export interface SubagentOutputPlan {
	file: string;
	stat: BigIntStats;
	/** Replacement text of each expiring result, by line index. */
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
	return typeof toolName === "string" && OUTPUT_TOOLS[normalizeToolName(toolName)] === true;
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
		// Parts a read could not get or cut short, and paths a glob skipped.
		(Array.isArray(details.notes) && details.notes.length > 0) ||
		(Array.isArray(details.missingPaths) && details.missingPaths.length > 0) ||
		// A `proc://` read reports jobs, whose states a resumed session reads back.
		details.proc !== undefined ||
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
	if (!Array.isArray(content) || !content.some(block => isRecord(block) && block.type === "text")) return undefined;
	if (details !== undefined && (!isRecord(details) || mustStay(details))) return undefined;
	if (content.some(block => isRecord(block) && typeof block.text === "string" && UNREAD_RE.test(block.text))) {
		return undefined;
	}
	if (!isOutputTool(toolName, details)) return undefined;
	return { message, content, details };
}

function expireDetails(details: JsonRecord, marker: string): void {
	for (const [key, value] of Object.entries(details)) {
		if (key === "toolCommands" && Array.isArray(value)) {
			for (const command of value) {
				if (isRecord(command)) delete command.inner;
			}
		} else if (key === "cells" && Array.isArray(value)) {
			// An eval card shows its cells, with their code, instead of the content.
			for (const [i, cell] of value.entries()) {
				if (!isRecord(cell)) continue;
				for (const field of Object.keys(cell)) if (typeof cell[field] === "object") delete cell[field];
				cell.output = i === value.length - 1 ? marker : "";
			}
		} else if (key === "displayContent" || (typeof value === "object" && KEPT_DETAILS[key] !== true)) {
			delete details[key];
		}
	}
}

/**
 * Replace a tool result's text with `marker`, in place. Images stay. `prunedAt`
 * tells providers that bind signed thinking to the history before it that this
 * history was rewritten.
 */
function expireResult({ message, content, details }: ExpirableResult, marker: string, expiredAt: number): void {
	message.content = [
		{ type: "text", text: marker },
		...content.filter(block => !isRecord(block) || block.type !== "text"),
	];
	message.prunedAt = expiredAt;
	if (details) expireDetails(details, marker);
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

/** Whether a build from {@link OLDEST_WRITER} on wrote `entry`; false when it does not say. */
function isRecentEntry({ runtime }: JsonRecord): boolean {
	return (
		isRecord(runtime) &&
		typeof runtime.version === "string" &&
		VERSION_RE.test(runtime.version) &&
		Bun.semver.order(runtime.version, OLDEST_WRITER) >= 0
	);
}

/** Plan expiring `file`; undefined unless it is a finished Task subagent's with output to expire. */
async function planTranscript(file: string): Promise<SubagentOutputPlan | undefined> {
	const stat = await fs.lstat(file, { bigint: true });
	// A rename would split hard links.
	if (!stat.isFile() || stat.nlink !== 1n) return undefined;
	const plan: SubagentOutputPlan = { file, stat, markers: new Map(), bytes: 0, expiredAt: Date.now() };
	/** Parent of each entry, and for a turn entry whether the run ended there. */
	const entries = new Map<string, { parent: unknown; ended?: boolean }>();
	let leaf: unknown;
	let sawHeader = false;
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
		if (record.type === SESSION_TITLE_SLOT_ENTRY_TYPE) continue;
		if (!isRecentEntry(record)) return undefined;
		const message = record.type === "message" && isRecord(record.message) ? record.message : undefined;
		const isTurn = record.type === "message" || record.type === "custom_message";
		if (typeof record.id === "string") {
			entries.set(record.id, {
				parent: record.parentId,
				ended: isTurn ? message !== undefined && endsRun(message) : undefined,
			});
			leaf = record.activeLeafId !== undefined ? record.activeLeafId : record.id;
		}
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
		plan.markers.set(index, marker);
		plan.bytes += saved;
	}
	// The last turn entry on the active branch says whether the subagent finished.
	let tail = typeof leaf === "string" ? entries.get(leaf) : undefined;
	for (let steps = entries.size; tail && tail.ended === undefined && steps > 0; steps--) {
		tail = typeof tail.parent === "string" ? entries.get(tail.parent) : undefined;
	}
	return sawHeader && tail?.ended === true && plan.markers.size > 0 ? plan : undefined;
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
