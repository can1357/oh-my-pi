/** Net changes per file, from a session's change journal and its recorded `ssh://` writes. */
import { parseCompactDiff } from "@oh-my-pi/pi-tui/text/diff";
import { changedRegions, toLines } from "../../commit/selective/attribution";
import type { ChangeJournal, ChangeRecord, RecordedWrite } from "../../commit/selective/journal";
import { formatTextPatch } from "../../commit/selective/patch";
import { encodeGitDiffPath } from "../../utils/git-diff-paths";
import { countPatchLines, WHOLE_FILE_CONTEXT } from "./git-source";
import type { RemoteWrite } from "./transcripts";
import type { ChangedFile } from "./types";

/** A shell run that changed more files than this folds into one row. */
const BATCH_FILES = 50;
/** Records of one shell run follow each other faster than an agent can start the next run. */
const BATCH_GAP_MS = 1000;
/** A move's two records are at most this far apart. */
const MOVE_GAP_MS = 5000;
/** Share of the smaller side's lines a moved and edited file keeps. */
const MOVE_SIMILARITY = 0.5;

/** A file with its first and last known content; `undefined` where the record does not hold it. */
interface NetChange {
	before: string | null | undefined;
	after: string | null | undefined;
}

/** Where the content behind a listed file comes from. */
export type FileSource =
	| { kind: "journal"; records: ChangeRecord[]; movedFrom?: ChangeRecord[] }
	| { kind: "ssh"; writes: RemoteWrite[] };

export interface RecordedFile {
	/** On a host, the recorded path (absolute, or `~/…`); on this machine, the name in the file's place. */
	path: string;
	file: ChangedFile;
	source: FileSource;
}

const contents = (text: string | null) => (text === null ? null : { text, mode: "100644" });

/** Patch between two known contents. */
function netPatch(name: string, net: NetChange, options?: { oldPath?: string; context?: number }): string {
	if (net.before === undefined || net.after === undefined) return "";
	return formatTextPatch(name, contents(net.before), contents(net.after), options);
}

interface JournalNet {
	net: NetChange;
	/** The first and the last write, where their content is known. */
	first?: RecordedWrite;
	last?: RecordedWrite;
}

/** Net change of one file's records, oldest first. */
async function journalNet(journal: ChangeJournal, records: readonly ChangeRecord[]): Promise<JournalNet> {
	const replayed = new Map<ChangeRecord, RecordedWrite>();
	// The journal chains the records of each spelling of a path on their own.
	for (const chain of Map.groupBy(records, record => record.path).values()) {
		const writes = (await journal.snapshots(chain, undefined, "drop")) ?? [];
		// What cannot be replayed is missing at the front.
		for (const [index, write] of writes.entries()) replayed.set(chain[chain.length - writes.length + index], write);
	}
	const first = replayed.get(records[0]);
	const last = replayed.get(records[records.length - 1]);
	// History broken in the middle still has a first content, unless the first record is the broken one.
	const start = first ?? (await journal.snapshots(records.slice(0, 1), undefined, "drop"))?.[0];
	return {
		net: {
			before: records[0].base === null ? null : start?.before,
			after: last ? last.after : records[records.length - 1].sum === "-" ? null : undefined,
		},
		first,
		last,
	};
}

function unique(agents: Iterable<string>): string[] {
	return [...new Set(agents)];
}

/** Batch id per record of a shell run that changed more than {@link BATCH_FILES} files. */
export function shellBatches(records: readonly ChangeRecord[]): Map<ChangeRecord, string> {
	const runs = new Map<string, ChangeRecord[]>();
	const batches = new Map<ChangeRecord, string>();
	const close = (run: ChangeRecord[]): void => {
		if (new Set(run.map(record => record.path)).size <= BATCH_FILES) return;
		const id = `${run[0].agent}:${run[0].at}`;
		for (const record of run) batches.set(record, id);
	};
	for (const record of records) {
		if (record.tool !== "bash" && record.tool !== "eval") continue;
		const run = runs.get(record.agent);
		if (run && record.at - run[run.length - 1].at <= BATCH_GAP_MS) {
			run.push(record);
			continue;
		}
		if (run) close(run);
		runs.set(record.agent, [record]);
	}
	for (const run of runs.values()) close(run);
	return batches;
}

/**
 * The records per file of a folder that is gone, without those of the shell run that removed it: that
 * run is recorded as a removal of every file, which would hide what was changed in them before. All
 * of them if nothing else is recorded there.
 */
export function withoutFolderRemoval(files: ReadonlyMap<string, ChangeRecord[]>): ReadonlyMap<string, ChangeRecord[]> {
	const newestFirst = [...files.values()].map(records => records[records.length - 1]).sort((a, b) => b.at - a.at);
	const removal = new Set<ChangeRecord>();
	const { agent } = newestFirst[0];
	let { at } = newestFirst[0];
	for (const record of newestFirst) {
		const removed = record.sum === "-" && (record.tool === "bash" || record.tool === "eval");
		if (!removed || record.agent !== agent || at - record.at > BATCH_GAP_MS) break;
		removal.add(record);
		at = record.at;
	}
	const kept = new Map<string, ChangeRecord[]>();
	for (const [name, records] of files) {
		const before = removal.has(records[records.length - 1]) ? records.slice(0, -1) : records;
		if (before.length > 0) kept.set(name, before);
	}
	return kept.size > 0 ? kept : files;
}

interface Endpoint {
	entry: RecordedFile;
	record: ChangeRecord;
	/** Hash of the content that left or arrived; absent for an empty file. */
	hash?: string;
}

function endpoint(entry: RecordedFile, record: ChangeRecord, text: string | null): Endpoint {
	return { entry, record, ...(text ? { hash: Bun.hash(text).toString(36) } : {}) };
}

/** Net changes of the files in `byName`; a file that ends as it began is left out. */
export async function journalFiles(
	journal: ChangeJournal,
	byName: ReadonlyMap<string, ChangeRecord[]>,
	batches: ReadonlyMap<ChangeRecord, string>,
	signal: AbortSignal,
): Promise<RecordedFile[]> {
	const files: RecordedFile[] = [];
	const removed: Endpoint[] = [];
	const created: Endpoint[] = [];
	for (const [path, records] of byName) {
		signal.throwIfAborted();
		const { net, first, last } = await journalNet(journal, records);
		if (net.before !== undefined && net.before === net.after) continue;
		const missing = net.before === undefined || net.after === undefined;
		const batch = batches.get(records[0]);
		const entry: RecordedFile = {
			path,
			file: {
				path,
				status: net.before === null ? "added" : net.after === null ? "deleted" : "modified",
				...countPatchLines(netPatch(path, net)),
				agents: unique(records.map(record => record.agent)),
				...(batch !== undefined && records.every(record => batches.get(record) === batch) ? { batch } : {}),
				...(missing ? { contentMissing: "unrecorded" } : {}),
			},
			source: { kind: "journal", records },
		};
		files.push(entry);
		if (missing) continue;
		if (net.after === null && last) removed.push(endpoint(entry, records[records.length - 1], last.before));
		else if (net.before === null && first) created.push(endpoint(entry, records[0], first.after));
	}
	const moved = await joinMoves(journal, removed, created);
	return moved.size > 0 ? files.filter(entry => !moved.has(entry)) : files;
}

/** Turn a removal and the creation it belongs to into one renamed file; returns the removals used up. */
async function joinMoves(journal: ChangeJournal, removed: Endpoint[], created: Endpoint[]): Promise<Set<RecordedFile>> {
	const joined = new Set<RecordedFile>();
	const taken = new Set<Endpoint>();
	for (const from of removed) {
		const near = created.filter(
			to =>
				!taken.has(to) &&
				to.record.agent === from.record.agent &&
				to.record.tool === from.record.tool &&
				Math.abs(to.record.at - from.record.at) <= MOVE_GAP_MS,
		);
		const to =
			near.find(candidate => candidate.hash !== undefined && candidate.hash === from.hash) ??
			(from.record.tool === "edit" && near.length === 1 && (await similar(journal, from, near[0]))
				? near[0]
				: undefined);
		if (!to || to.entry.source.kind !== "journal" || from.entry.source.kind !== "journal") continue;
		taken.add(to);
		joined.add(from.entry);
		const { file, source } = to.entry;
		source.movedFrom = from.entry.source.records;
		const net = await movedNet(journal, source.movedFrom, source.records);
		Object.assign(file, {
			oldPath: from.entry.path,
			status: "renamed",
			...countPatchLines(netPatch(file.path, net, { oldPath: from.entry.path })),
			agents: unique([...from.entry.file.agents, ...file.agents]),
		} satisfies Partial<ChangedFile>);
	}
	return joined;
}

async function movedNet(journal: ChangeJournal, from: ChangeRecord[], to: ChangeRecord[]): Promise<NetChange> {
	return { before: (await journalNet(journal, from)).net.before, after: (await journalNet(journal, to)).net.after };
}

/** Whether an edit that removed one file and created another moved it with changes. */
async function similar(journal: ChangeJournal, from: Endpoint, to: Endpoint): Promise<boolean> {
	if (from.entry.source.kind !== "journal" || to.entry.source.kind !== "journal") return false;
	const before = toLines((await journalNet(journal, from.entry.source.records)).last?.before ?? null);
	const after = toLines((await journalNet(journal, to.entry.source.records)).first?.after ?? null);
	let kept = before.length;
	for (const region of changedRegions(before, after)) kept -= region.i2 - region.i1;
	return kept > 1 && kept >= MOVE_SIMILARITY * Math.min(before.length, after.length);
}

/** Drop batch ids that no longer mark more than {@link BATCH_FILES} of a group's files. */
export function dropSmallBatches(files: readonly RecordedFile[]): void {
	const sizes = new Map<string, number>();
	for (const { file } of files) if (file.batch !== undefined) sizes.set(file.batch, (sizes.get(file.batch) ?? 0) + 1);
	for (const { file } of files) {
		if (file.batch !== undefined && (sizes.get(file.batch) ?? 0) <= BATCH_FILES) delete file.batch;
	}
}

/** One `ssh://` file from its writes, oldest first; `undefined` when it ends as it began. */
export function sshFile(path: string, writes: RemoteWrite[]): RecordedFile | undefined {
	const net = sshNet(writes);
	if (net.before !== undefined && net.before === net.after) return undefined;
	const missing = net.before === undefined || net.after === undefined;
	const source: FileSource = { kind: "ssh", writes };
	return {
		path,
		file: {
			path,
			status: "modified",
			...countPatchLines(missing ? sshFragments(path, writes) : netPatch(path, net)),
			agents: unique(writes.map(write => write.agent)),
			...(missing ? { contentMissing: "unrecorded" } : {}),
		},
		source,
	};
}

function sshNet(writes: readonly RemoteWrite[]): NetChange {
	return { before: writes[0].before, after: writes[writes.length - 1].after };
}

/** The recorded edits one after another: all that is known when a transcript lacks whole contents. */
function sshFragments(name: string, writes: readonly RemoteWrite[]): string {
	const hunks: string[] = [];
	for (const write of writes) {
		// An empty file has no line to show.
		if (write.diff === undefined && write.after === "") continue;
		// A `write` call replaces a content it never saw.
		const parsed =
			write.diff === undefined && write.after !== undefined
				? [
						{
							oldStart: 0,
							newStart: 1,
							lines: write.after
								.replace(/\n$/, "")
								.split("\n")
								.map(line => `+${line}`),
						},
					]
				: parseCompactDiff(write.diff ?? "");
		for (const { oldStart, newStart, lines } of parsed) {
			const removed = lines.filter(line => !line.startsWith("+")).length;
			const added = lines.filter(line => !line.startsWith("-")).length;
			hunks.push(`@@ -${oldStart},${removed} +${newStart},${added} @@\n${lines.join("\n")}\n`);
		}
	}
	if (hunks.length === 0) return "";
	const [from, to] = [encodeGitDiffPath(`a/${name}`), encodeGitDiffPath(`b/${name}`)];
	return `diff --git ${from} ${to}\n--- ${from}\n+++ ${to}\n${hunks.join("")}`;
}

/** Unified diff of a recorded file with whole-file context, under the names its group shows. */
export async function recordedPatch(journal: ChangeJournal, { file, source }: RecordedFile): Promise<string> {
	const options = { oldPath: file.oldPath, context: WHOLE_FILE_CONTEXT };
	if (source.kind === "journal") {
		const net = source.movedFrom
			? await movedNet(journal, source.movedFrom, source.records)
			: (await journalNet(journal, source.records)).net;
		return netPatch(file.path, net, options);
	}
	const net = sshNet(source.writes);
	return net.before === undefined || net.after === undefined
		? sshFragments(file.path, source.writes)
		: netPatch(file.path, net, options);
}
