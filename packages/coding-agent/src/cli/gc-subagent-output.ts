/**
 * Expiry of old subagent tool output (`omp gc --subagent-output`).
 *
 * In a session family (a root transcript plus its artifact tree) that has been
 * idle, the successful tool results of finished Task subagents lose their text
 * to a marker. Only those transcripts are rewritten. No file is deleted: the
 * marker names every spill log the result referred to (`local://<N>.log`, or
 * the file of a log from before v19), so a full output saved there can still
 * be read.
 */
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	errorMessage,
	isEnoent,
	isRecord,
	legacySpillIdOfFileName,
	legacySpillUrlIds,
	spillFileName,
	spillUrl,
	spillUrlIds,
} from "@oh-my-pi/pi-utils";
import { JSONL_SUFFIX } from "../advisor/transcript-names";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";
import { sessionArtifactsPath } from "../session/session-db-purge";
import { CURRENT_SESSION_VERSION, TAN_FORK_BOUNDARY_CUSTOM_TYPE } from "../session/session-entries";
import type { FileSessionStorage } from "../session/session-storage";
import { listSubSessionFiles } from "../session/sub-sessions";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { normalizeToolName } from "../tools/builtin-names";
import { formatExpiredOutputNotice } from "../tools/output-meta-format";
import { parseRecord, rewriteTranscript, transcriptLines } from "./gc-strip";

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

/** Finds the logs on disk that a transcript of one session family refers to. */
class FamilyLogs {
	readonly #root: string;
	readonly #listings = new Map<string, Promise<string[]>>();

	/** @param root The root session's folder. */
	constructor(root: string) {
		this.#root = root;
	}

	#list(dir: string): Promise<string[]> {
		let listing = this.#listings.get(dir);
		if (!listing) {
			listing = fs.readdir(dir).catch(error => {
				if (isEnoent(error)) return [];
				throw error;
			});
			this.#listings.set(dir, listing);
		}
		return listing;
	}

	/** The folders `transcript`'s logs can be in: the root's, which a Task shares, and those down to its own. */
	#folders(transcript: string): string[] {
		const folders = [this.#root];
		for (let dir = sessionArtifactsPath(transcript); dir.length > this.#root.length; dir = path.dirname(dir)) {
			folders.push(dir);
		}
		return folders;
	}

	/** Files that held spill `id` before v19 (`<id>.<tool>.log`), relative to the root session's folder. */
	async #legacyFiles(transcript: string, id: number): Promise<string[]> {
		const files: string[] = [];
		for (const dir of this.#folders(transcript)) {
			for (const name of await this.#list(dir)) {
				if (legacySpillIdOfFileName(name) === id) files.push(path.relative(this.#root, path.join(dir, name)));
			}
		}
		return files;
	}

	async #hasSpill(transcript: string, id: number): Promise<boolean> {
		for (const dir of this.#folders(transcript)) {
			if ((await this.#list(path.join(dir, LOCAL_ROOT_DIR))).includes(spillFileName(id))) return true;
		}
		return false;
	}

	/**
	 * Names of the logs that `text`, a line of `transcript`, refers to. Undefined when
	 * one cannot be told: its file is gone, or more than one file could be it.
	 */
	async names(transcript: string, text: string): Promise<string[] | undefined> {
		const spills = new Set(spillUrlIds(text));
		const legacy = new Set(legacySpillUrlIds(text));
		for (const match of text.matchAll(ARTIFACT_ID_RE)) {
			const id = Number(match[1]);
			if (spills.has(id) || legacy.has(id)) continue;
			// A bare id does not say which of the two file names it stands for.
			const isSpill = await this.#hasSpill(transcript, id);
			if (isSpill && (await this.#legacyFiles(transcript, id)).length > 0) return undefined;
			(isSpill ? spills : legacy).add(id);
		}
		const names = [...spills].map(spillUrl);
		for (const id of legacy) {
			const files = await this.#legacyFiles(transcript, id);
			if (files.length !== 1) return undefined;
			names.push(`${files[0]} in the root session's folder`);
		}
		return names;
	}
}

/**
 * Whether a header can be a Task's. One older than `forkTrigger` names its parent's transcript, the
 * one `file`'s folder belongs to, or no parent; a clone names a session id, and a branch the transcript it left.
 */
function isTaskHeader(header: JsonRecord, file: string): boolean {
	if (header.forkTrigger !== undefined) return header.forkTrigger === "task";
	const { parentSession } = header;
	if (parentSession === undefined) return true;
	return (
		typeof parentSession === "string" &&
		path.basename(parentSession) === `${path.basename(path.dirname(file))}${JSONL_SUFFIX}`
	);
}

/** Plan expiring `file`; undefined unless it is a finished Task subagent's with output to expire. */
async function planTranscript(file: string, familyLogs: FamilyLogs): Promise<SubagentOutputPlan | undefined> {
	const stat = await fs.lstat(file, { bigint: true });
	// A rename would split hard links.
	if (!stat.isFile() || stat.nlink !== 1n) return undefined;
	const plan: SubagentOutputPlan = { file, stat, markers: new Map(), bytes: 0, expiredAt: Date.now() };
	/** Parent of each entry, and for a turn entry whether the run ended there. */
	const entries = new Map<string, { parent: unknown; ended?: boolean }>();
	let leaf: unknown;
	let sawHeader = false;
	let sawInit = false;
	let sawTurn = false;
	let index = -1;
	for await (const { bytes, text } of transcriptLines(file)) {
		index += 1;
		if (text.trim() === "") continue;
		const record = parseRecord(text);
		// Damaged, or written in a format this build does not read.
		if (!isRecord(record)) return undefined;
		if (record.type === "session") {
			if (typeof record.version === "number" && record.version > CURRENT_SESSION_VERSION) return undefined;
			if (!isTaskHeader(record, file)) return undefined;
			sawHeader = true;
			continue;
		}
		if (record.type === "session_init") sawInit = true;
		if (record.type === "custom" && record.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE) return undefined;
		const message = record.type === "message" && isRecord(record.message) ? record.message : undefined;
		const isTurn = record.type === "message" || record.type === "custom_message";
		// A Task records its contract before its first message; a clone's copied messages come first.
		if (isTurn && !sawTurn && !sawInit) return undefined;
		sawTurn ||= isTurn;
		if (typeof record.id === "string") {
			entries.set(record.id, {
				parent: record.parentId,
				ended: isTurn ? message !== undefined && endsRun(message) : undefined,
			});
			leaf = record.activeLeafId !== undefined ? record.activeLeafId : record.id;
		}
		const result = message && expirableResult(message);
		if (!result) continue;
		const logs = await familyLogs.names(file, text);
		if (!logs) continue;
		const marker = formatExpiredOutputNotice(logs);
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
	const root = sessionArtifactsPath(rootTranscript);
	try {
		// Through a link, the tree could be another session's, whose root this family does not include.
		if (!(await fs.lstat(root)).isDirectory()) return [];
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const plans: SubagentOutputPlan[] = [];
	const familyLogs = new FamilyLogs(root);
	for (const { file, aborted } of await listSubSessionFiles(rootTranscript, { includeCompressed: true })) {
		if (aborted) continue;
		try {
			const plan = await planTranscript(file, familyLogs);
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
