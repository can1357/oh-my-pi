/**
 * Protocol handler for `merge://` URLs: the git index's view of an in-progress
 * merge, rebase, cherry-pick, revert, or `git am`.
 *
 * - `merge://` — every unresolved path grouped by conflict kind, with the
 *   operation's sides and progress; blocks registered as `conflict://<N>`.
 * - `merge://preview/<rev>` / `merge://preview/<ours>..<theirs>` — the
 *   conflicts a merge would produce, before running it.
 * - `merge://<path>` — one path's kind, stages, and per-side changes.
 * - `merge://<path>/base|ours|theirs` — one stage's full content.
 * - `write merge://` — resolve whole paths (or globs) with directives
 *   (`<path>: @ours|@theirs|@delete|@worktree`).
 *
 * A real unresolved path wins over the reserved `message` / `preview/` forms:
 * they apply only when no unresolved path (or its stage) has that name.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	VcsGitRepo,
	VcsMarkerHit,
	VcsMergePreview,
	VcsMergeState,
	VcsUnmergedEntry,
	VcsUnmergedStage,
} from "@oh-my-pi/pi-natives";
import { diffLines } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ToolSession } from "../tools";
import { classifyConflict, getConflictHistory } from "../tools/conflict-detect";
import {
	type ConflictEntry,
	continueCommand,
	describeKind,
	describeOperation,
	kindOptions,
	type ResolveChoice,
	type UnmergedKind,
} from "../tools/conflict-region";
import { parseMergeDirectives, type RegisteredPath, registerUnmergedConflicts } from "../tools/merge-conflicts";
import { ToolError } from "../tools/tool-errors";
import { withRepoLock } from "../utils/repo-lock";
import { resolveCwd } from "./forge-diff";
import { decodeTargetPath } from "./git-protocol";
import mergeDoc from "../prompts/internal-urls/merge.md" with { type: "text" };
import type {
	InternalResource,
	InternalUrl,
	InternalWriteResult,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
	WriteContext,
} from "./types";

/** The unresolved paths of the checkout `context` addresses, or an error. */
function requireRepo(context: ResolveContext | WriteContext | undefined): { repo: VcsGitRepo; cwd: string } {
	// Reads and writes select the checkout the same way: the session's
	// selected child checkout (`activeRepoRoot`, carried by both contexts)
	// when it has one, else the caller's cwd. Resolving a path a read listed
	// from another checkout would mutate the wrong repository, and the
	// returned `cwd` is the checkout opened, so the repo lock keys on the
	// repository actually being mutated. Sessionless callers (completions)
	// fall through to `resolveCwd`.
	const cwd = context?.activeRepoRoot ?? context?.session?.getActiveRepoRoot?.() ?? resolveCwd(context);
	const repo = vcs.git(cwd);
	if (!repo) {
		throw new Error(`merge:// requires a git repository (not found from '${cwd}')`);
	}
	return { repo, cwd };
}

/** The URL's target: `host/path` joined, decoded, without a trailing slash. */
function targetOf(url: InternalUrl): string {
	const host = url.rawHost;
	const tail = decodeTargetPath(url, "merge");
	return host ? (tail ? `${host}/${tail}` : host) : "";
}

function buildResource(url: InternalUrl, content: string, immutable?: boolean): InternalResource {
	const normalized = content.endsWith("\n") ? content : `${content}\n`;
	return {
		url: url.rawHref ?? url.href,
		content: normalized,
		contentType: "text/markdown",
		size: Buffer.byteLength(normalized, "utf-8"),
		immutable,
	};
}

const KIND_ORDER: readonly UnmergedKind[] = [
	"content",
	"add-add",
	"deleted-by-us",
	"deleted-by-them",
	"both-deleted",
	"added-by-us",
	"added-by-them",
];

/** Count of each kind, in inventory order. */
function kindCounts(entries: readonly VcsUnmergedEntry[]): Map<UnmergedKind, number> {
	const counts = new Map<UnmergedKind, number>();
	for (const entry of entries) {
		const kind = entry.kind as UnmergedKind;
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
	}
	return new Map([...counts.entries()].sort((a, b) => KIND_ORDER.indexOf(a[0]) - KIND_ORDER.indexOf(b[0])));
}

/** The inventory's summary names, with the modify/delete kinds merged. */
function summaryParts(counts: ReadonlyMap<UnmergedKind, number>): string[] {
	const parts: string[] = [];
	const push = (label: string, kinds: readonly UnmergedKind[]) => {
		const total = kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0);
		if (total > 0) parts.push(`${total} ${label}`);
	};
	push("content", ["content"]);
	push("add/add", ["add-add"]);
	push("modify/delete", ["deleted-by-us", "deleted-by-them"]);
	push("both deleted", ["both-deleted"]);
	push("added by us", ["added-by-us"]);
	push("added by them", ["added-by-them"]);
	return parts;
}

/** The line naming unresolved paths `merge://` cannot address: their names are not valid UTF-8. */
function nonUtf8Note(count: number): string {
	return `${count} unresolved path(s) have names that are not valid UTF-8, so merge:// cannot address them. List them with \`git diff --name-only --diff-filter=U\` and resolve them with git.`;
}

/** One listed unresolved path and, when `merge://` registered its blocks, what it registered. */
interface InventoryRow {
	path: string;
	kind: UnmergedKind;
	registered?: RegisteredPath;
}

/** A row's registered block count, `0` when it has none. */
function registeredBlocks(row: InventoryRow): number {
	return row.registered?.blocks ?? 0;
}

/** One grouped listing of unresolved paths; content/add-add rows first. */
function groupLines(rows: ReadonlyArray<InventoryRow>, withIds: boolean): string[] {
	const lines: string[] = [];
	for (const kind of ["content", "add-add"] as const) {
		const group = rows.filter(row => row.kind === kind);
		if (group.length === 0) continue;
		lines.push(`${kind === "content" ? "content" : "add/add"} — ${describeKind(kind)}`);
		const ordered = [...group].sort((a, b) =>
			withIds
				? registeredBlocks(b) - registeredBlocks(a) || a.path.localeCompare(b.path)
				: a.path.localeCompare(b.path),
		);
		for (const row of ordered) lines.push(rowLines(row, withIds));
	}
	lines.push(...modifyDeleteLines(rows));
	for (const kind of ["both-deleted", "added-by-us", "added-by-them"] as const) {
		const group = rows.filter(row => row.kind === kind);
		if (group.length === 0) continue;
		lines.push(describeKind(kind));
		for (const row of [...group].sort((a, b) => a.path.localeCompare(b.path))) lines.push(`  ${row.path}`);
	}
	return lines;
}

function modifyDeleteLines(rows: ReadonlyArray<{ path: string; kind: UnmergedKind }>): string[] {
	const lines: string[] = [];
	let opened = false;
	for (const [kind, side] of [
		["deleted-by-us", "deleted by us"],
		["deleted-by-them", "deleted by them"],
	] as const) {
		const group = rows.filter(row => row.kind === kind);
		if (group.length === 0) continue;
		if (!opened) {
			lines.push("modify/delete:");
			opened = true;
		}
		lines.push(`  ${side}`);
		for (const row of [...group].sort((a, b) => a.path.localeCompare(b.path))) lines.push(`    ${row.path}`);
	}
	return lines;
}

function rowLines(row: InventoryRow, withIds: boolean): string {
	const { registered } = row;
	if (!withIds || !registered) return `  ${row.path}`;
	if (registered.blocks === null) {
		return `  ${row.path}  (no blocks registered: ${registered.overCap ? "over the scan cap" : "blocks too large to register"})`;
	}
	if (registered.blocks === 0) return `  ${row.path}  (no conflict markers — binary or side-picked)`;
	const ids =
		registered.firstId !== undefined && registered.lastId !== undefined && registered.firstId !== registered.lastId
			? `(#${registered.firstId}-#${registered.lastId})`
			: registered.firstId !== undefined
				? `(#${registered.firstId})`
				: "";
	return `  ${registered.blocks} block${registered.blocks === 1 ? "" : "s"}  ${row.path}  ${ids}`;
}

/** The inventory of an in-progress operation. */
async function inventoryText(
	session: ToolSession | undefined,
	repo: VcsGitRepo,
	state: VcsMergeState,
	signal: AbortSignal | undefined,
): Promise<string> {
	const lines: string[] = [];
	const operation = describeOperation(state.operation);
	if (state.entries.length === 0 && state.nonUtf8Paths === 0) {
		if (!state.operation) {
			return "No merge, rebase, cherry-pick, revert or git am is in progress. Preview a merge before running it: merge://preview/<branch>.";
		}
		lines.push(`All paths of this ${operation} are resolved.`);
		let hits: VcsMarkerHit[] | undefined;
		try {
			hits = await repo.mergeMarkerHits(signal);
		} catch {
			hits = undefined;
		}
		if (hits === undefined) {
			lines.push(
				"Leftover conflict markers could not be checked in this checkout. Inspect the staged files (read <path>:conflicts) before continuing.",
			);
		} else if (hits.length > 0) {
			const shown = hits.slice(0, 10).map(hit => `${hit.path} (${hit.blocks} block${hit.blocks === 1 ? "" : "s"})`);
			const more = hits.length > 10 ? `, …(+${hits.length - 10} more)` : "";
			lines.push(
				`Leftover conflict markers in staged files: ${hits.length} — ${shown.join(", ")}${more}. Resolve them (read <path>:conflicts), restage, then continue.`,
			);
		} else {
			const command = continueCommand(state.operation);
			lines.push(
				command
					? `No conflict markers remain in staged files. Continue with \`${command}\`.`
					: "No conflict markers remain in staged files.",
			);
		}
		return lines.join("\n");
	}
	const progress =
		state.applied !== undefined && state.total !== undefined ? `, commit ${state.applied} of ${state.total}` : "";
	if (state.operation && state.operation !== "unmerged-index") {
		lines.push(
			`${operation.charAt(0).toUpperCase()}${operation.slice(1)} in progress: ours = ${state.ours ?? "?"}, theirs = ${state.theirs ?? "?"}${progress}.`,
		);
	} else {
		lines.push(`Unresolved paths (index conflict, no operation in progress)${progress}.`);
	}
	if (state.entries.length > 0) {
		const summary = summaryParts(kindCounts(state.entries)).join(", ");
		lines.push(`Unresolved: ${state.entries.length} path(s)${summary ? ` — ${summary}` : ""}`);
	}
	if (state.nonUtf8Paths > 0) lines.push(nonUtf8Note(state.nonUtf8Paths));
	const command = continueCommand(state.operation);
	if (state.entries.length > 0) {
		lines.push(
			'Resolve blocks with `conflict://<N>` writes, whole paths with `write({ path: "merge://", content: "<path or glob>: @ours|@theirs|@delete|@worktree" })`; when nothing remains run the continue command named below.',
		);
	}
	const registered = session
		? await registerUnmergedConflicts(session, repo.info().repoRoot, state.entries, signal)
		: [];
	const byPath = new Map(registered.map(row => [row.path, row]));
	const rows: InventoryRow[] = state.entries.map(entry => ({
		path: entry.path,
		kind: entry.kind as UnmergedKind,
		registered: byPath.get(entry.path),
	}));
	if (rows.length > 0) lines.push("", ...groupLines(rows, true));
	if (command) {
		lines.push(`When nothing remains, run \`${command}\` (undo: \`git ${state.operation} --abort\`).`);
	}
	if (registered.some(row => row.noBase)) {
		lines.push(
			'Blocks carry no base section (merge.conflictStyle is "merge"); set merge.conflictStyle = zdiff3 for base sections and additive/competing classification.',
		);
	}
	return lines.join("\n");
}

/** `+added -removed` of one stage against the base, via a line diff. */
function sideChanges(base: readonly string[], side: readonly string[]): string {
	let added = 0;
	let removed = 0;
	for (const change of diffLines(`${base.join("\n")}\n`, `${side.join("\n")}\n`)) {
		if (change.added) added += change.count;
		if (change.removed) removed += change.count;
	}
	return `+${added} -${removed}`;
}

/** One unresolved path's detail, including its per-side stage changes. */
async function pathDetailText(
	repo: VcsGitRepo,
	entry: VcsUnmergedEntry,
	blocks: readonly ConflictEntry[],
	signal: AbortSignal | undefined,
): Promise<string> {
	const kind = entry.kind as UnmergedKind;
	const lines = [`${entry.path} — ${describeKind(kind)}`];
	const describe = (stage: VcsUnmergedStage | null | undefined) =>
		stage ? `${stage.id.slice(0, 7)} (${stage.mode})` : "(absent: deleted on that side)";
	lines.push(
		`stages: base ${describe(entry.stages[0])}, ours ${describe(entry.stages[1])}, theirs ${describe(entry.stages[2])}`,
	);
	if ((kind === "content" || kind === "add-add") && entry.stages[1] && entry.stages[2]) {
		const stageText = async (stage: number) => {
			const content = await repo.mergeStageContent(entry.path, stage, signal);
			if (content.binary) return null;
			const text = new TextDecoder().decode(content.bytes);
			// Only a terminal newline ends the last line; keep an unterminated one.
			const lines = text.split("\n");
			if (lines[lines.length - 1] === "") lines.pop();
			return { lines, truncated: content.truncated };
		};
		// An add/add conflict has no base stage: treat it as empty.
		const [base, ours, theirs] = await Promise.all([stageText(1), stageText(2), stageText(3)]);
		const baseLines = base?.lines ?? [];
		if (ours && theirs) {
			lines.push(`ours vs base: ${sideChanges(baseLines, ours.lines)}`);
			lines.push(`theirs vs base: ${sideChanges(baseLines, theirs.lines)}`);
			if (base?.truncated || ours.truncated || theirs.truncated) {
				lines.push("stage stats are partial: a stage was truncated at 8 MiB");
			}
			const oursSet = new Set(ours.lines);
			const missing = theirs.lines.filter(line => line.trim() !== "" && !oursSet.has(line));
			lines.push(`theirs added lines missing from ours: ${missing.length}`);
			for (const line of missing.slice(0, 40)) lines.push(`+${line}`);
		}
	}
	const history = blocks.length
		? blocks
				.map(block => {
					const range =
						block.startLine === block.endLine ? `L${block.startLine}` : `L${block.startLine}-${block.endLine}`;
					const cls = classifyConflict(block);
					const suffix = cls === "additive" ? " · additive" : cls === "competing" ? " · competing" : "";
					return `#${block.id} ${range}${suffix}`;
				})
				.join(", ")
		: "none registered — read this file or merge:// to register them";
	lines.push(`conflict blocks: ${history}`);
	const recorded = await rerereRecorded(repo, entry.path);
	if (recorded) {
		const recordedLines = recorded.resolution.split("\n").length;
		lines.push(
			`rerere: a resolution of this conflict is recorded (${recordedLines} line(s)) — resolve it with @rerere`,
		);
	}
	const options = kindOptions(kind)
		.map(choice => `@${choice}`)
		.join("|");
	lines.push(
		`Read a side with \`merge://${entry.path}/base|ours|theirs\`; resolve this path with \`write({ path: "merge://", content: "${entry.path}: ${options}" })\` or a block with \`write({ path: "conflict://<N>", content })\`.`,
	);
	return lines.join("\n");
}

/** The `merge://preview/<rev>` (or `<ours>..<theirs>`) read body. */
async function previewText(repo: VcsGitRepo, rev: string, signal: AbortSignal | undefined): Promise<string> {
	const [ours, theirs] = rev.includes("..") ? rev.split("..", 2) : [undefined, rev];
	const preview: VcsMergePreview = await repo.mergePreview(theirs, ours, null, signal);
	const oursLabel = ours ?? "HEAD";
	const base = await repo.mergeBase(ours ?? "HEAD", theirs, signal).catch(() => null);
	const baseLabel = base ? base.slice(0, 7) : "none";
	if (preview.clean) {
		return `Preview: merging ${theirs} into ${oursLabel} (merge base ${baseLabel}) is clean — no conflicts.`;
	}
	const lines = [
		`Preview: merging ${theirs} into ${oursLabel} (merge base ${baseLabel}) — ${preview.entries.length} path(s) would conflict.`,
	];
	const rows = preview.entries.map(entry => ({ path: entry.path, kind: entry.kind as UnmergedKind }));
	lines.push("", ...groupLines(rows, false));
	if (preview.notes.length > 0) {
		lines.push("notes:");
		for (const note of preview.notes) lines.push(`  ${note}`);
	}
	return lines.join("\n");
}

/** path → preimage id, from `<gitDir>/MERGE_RR` (git's rerere map). */
async function rerereMap(repo: VcsGitRepo): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	try {
		const text = await Bun.file(path.join(repo.info().gitDir, "MERGE_RR")).text();
		for (const record of text.split("\0")) {
			const tab = record.indexOf("\t");
			if (tab > 0) map.set(record.slice(tab + 1), record.slice(0, tab));
		}
	} catch {
		// No rerere state: every path reads as unrecorded.
	}
	return map;
}

/**
 * Normalized preimages per rr-cache directory, keyed by entry id. A preimage's
 * content is immutable for its id, so entries are read once; the directory
 * listing is refreshed on each call so newly recorded resolutions are seen.
 */
const rererePreimageIndex = new Map<string, Map<string, string>>();

async function rererePreimages(cache: string): Promise<Map<string, string>> {
	let names: string[];
	try {
		names = await fs.readdir(cache);
	} catch {
		return new Map();
	}
	let index = rererePreimageIndex.get(cache);
	if (!index) {
		index = new Map();
		rererePreimageIndex.set(cache, index);
	}
	for (const name of index.keys()) {
		if (!names.includes(name)) index.delete(name);
	}
	await Promise.all(
		names.map(async name => {
			if (index.has(name)) return;
			const preimage = await Bun.file(path.join(cache, name, "preimage"))
				.text()
				.catch(() => null);
			if (preimage !== null) index.set(name, normalizePreimage(preimage));
		}),
	);
	return index;
}

/** The recorded resolution of one path, or null. */
async function rerereRecorded(repo: VcsGitRepo, pathName: string): Promise<{ resolution: string } | null> {
	const cache = path.join(repo.info().gitDir, "rr-cache");
	const readPostimage = async (id: string) =>
		Bun.file(path.join(cache, id, "postimage"))
			.text()
			.catch(() => null);
	const mapped = (await rerereMap(repo)).get(pathName);
	if (mapped) {
		const resolution = await readPostimage(mapped);
		if (resolution !== null) return { resolution };
	}
	// git drops MERGE_RR entries once it auto-applies a recorded resolution:
	// match the worktree's conflict text against the recorded preimages instead.
	let current: string;
	try {
		current = normalizePreimage(await Bun.file(path.join(repo.info().repoRoot, pathName)).text());
	} catch {
		return null;
	}
	for (const [name, preimage] of await rererePreimages(cache)) {
		if (preimage !== current) continue;
		const resolution = await readPostimage(name);
		if (resolution !== null) return { resolution };
	}
	return null;
}

/** Conflict text with marker labels dropped, as rerere's preimage stores it. */
function normalizePreimage(text: string): string {
	// git stores the conflict with common leading/trailing lines hoisted out of
	// the markers, while a conflict regenerated from the index keeps them
	// inside: strip them from both sides before comparing.
	const lines = text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map(line => line.replace(/^(<{7}|\|{7}|>{7}) .*$/, "$1"));
	const start = lines.findIndex(line => line.startsWith("<<<<<<<"));
	if (start === -1) return "";
	const sep = lines.indexOf("=======", start);
	const end = lines.findLastIndex(line => line.startsWith(">>>>>>>"));
	if (sep === -1 || end < sep) return "";
	const baseIndex = lines.findIndex((line, index) => index > start && index < sep && line.startsWith("|||||||"));
	const ours = lines.slice(start + 1, baseIndex === -1 ? sep : baseIndex);
	const theirs = lines.slice(sep + 1, end);
	let lead = 0;
	while (lead < ours.length && lead < theirs.length && ours[lead] === theirs[lead]) lead++;
	let tail = 0;
	while (
		tail < ours.length - lead &&
		tail < theirs.length - lead &&
		ours[ours.length - 1 - tail] === theirs[theirs.length - 1 - tail]
	) {
		tail++;
	}
	const trim = (side: string[]) => side.slice(lead, side.length - tail).join("\n");
	return `<<<<<<<\n${trim(ours)}\n=======\n${trim(theirs)}\n>>>>>>>`;
}

/** Operations that carry a pending commit message in `MERGE_MSG`. */
const MESSAGE_OPERATIONS: Record<string, true> = {
	merge: true,
	rebase: true,
	"cherry-pick": true,
	revert: true,
	am: true,
};

/** `merge://message`: the pending commit message, MERGE_MSG. */
async function messageResource(
	url: InternalUrl,
	repo: VcsGitRepo,
	signal: AbortSignal | undefined,
): Promise<InternalResource> {
	const state = await repo.mergeState(signal);
	if (!state.operation || !MESSAGE_OPERATIONS[state.operation]) {
		return buildResource(
			url,
			"No merge, rebase, cherry-pick, revert or git am is in progress in this checkout, so there is no pending commit message. Preview a merge before running it: merge://preview/<branch>.",
		);
	}
	const text = await Bun.file(path.join(repo.info().gitDir, "MERGE_MSG"))
		.text()
		.catch(() => "");
	if (!text.trim()) {
		return buildResource(
			url,
			'No pending commit message (MERGE_MSG is empty or absent). Write one with `write({ path: "merge://message", content })` before the continue command.',
		);
	}
	return buildResource(url, text.replace(/\n$/, ""));
}

/**
 * Write git's recorded rerere resolution for `pathName` over its worktree
 * file, so the following `worktree` resolve stages it. Throws when nothing was
 * recorded, or when the recorded resolution still holds conflict markers.
 */
async function resolveWithRerere(repo: VcsGitRepo, absolutePath: string, pathName: string): Promise<void> {
	const recorded = await rerereRecorded(repo, pathName);
	if (!recorded) {
		throw new ToolError(
			`no recorded resolution for ${pathName} (rerere has not seen this conflict before) — resolve its blocks with conflict://<N>`,
		);
	}
	if (/^(<{7}|\|{7}|={7}|>{7})( |$)/m.test(recorded.resolution)) {
		throw new ToolError(
			`the recorded resolution of ${pathName} still holds conflict markers (git recorded a conflict, not a resolution) — resolve its blocks with conflict://<N>`,
		);
	}
	await Bun.write(absolutePath, recorded.resolution);
}

/** `merge://preview/rebase/<onto>`: replay each commit a rebase would replay. */
async function rebasePreviewText(repo: VcsGitRepo, onto: string, signal: AbortSignal | undefined): Promise<string> {
	// The replay runs in the vcs crate against one quarantined object
	// directory, so this read creates no objects in the user's repository:
	// carried-forward trees, a root commit's empty-tree base, and merge
	// commits (which a plain rebase drops) are handled there.
	const preview = await repo.mergePreviewRebase(onto, signal);
	const baseLabel = preview.base ? preview.base.slice(0, 7) : "none";
	switch (preview.outcome) {
		case "unborn-head":
			return "Preview: nothing to replay onto HEAD (unborn HEAD).";
		case "nothing-to-replay":
			return `Preview: rebasing onto ${onto} replays nothing (HEAD already contains it).`;
		case "clean":
			return `Preview: rebasing ${preview.total} commit(s) onto ${onto} (merge base ${baseLabel}) is clean — no conflicts.`;
		case "unsupported-merge": {
			const at = `${(preview.stopIndex ?? 0) + 1}/${preview.total}`;
			const commit = `${preview.stopCommit?.slice(0, 7) ?? "?"} ${preview.stopSubject ?? ""}`.trimEnd();
			return `Preview: rebasing ${preview.total} commit(s) onto ${onto} (merge base ${baseLabel}) cannot be previewed past commit ${at}: ${commit} is a merge commit — a plain rebase drops merges instead of replaying them, so preview the commits after it separately.`;
		}
		case "stop": {
			const rows = preview.entries.map(entry => ({ path: entry.path, kind: entry.kind as UnmergedKind }));
			const lines = [
				`Preview: rebasing ${preview.total} commit(s) onto ${onto} (merge base ${baseLabel}) stops at commit ${(preview.stopIndex ?? 0) + 1}/${preview.total}: ${preview.stopCommit?.slice(0, 7) ?? "?"} ${preview.stopSubject ?? ""}`.trimEnd(),
				`${preview.entries.length} path(s) would conflict:`,
				"",
				...groupLines(rows, false),
			];
			if (preview.notes.length > 0) {
				lines.push("notes:");
				for (const note of preview.notes) lines.push(`  ${note}`);
			}
			return lines.join("\n");
		}
	}
	throw new ToolError(`merge://preview/rebase/${onto}: unknown preview outcome '${String(preview.outcome)}'`);
}

/**
 * Handler for `merge://` URLs: an index-backed inventory of the operation in
 * progress, per-path and per-stage reads, a pre-merge preview, and
 * whole-path resolution through write directives.
 */
export class MergeProtocolHandler implements ProtocolHandler {
	readonly scheme = "merge";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "lines",
		immutable: false,
		write: {
			via: "handler",
			payload: "text",
			scope: "workspace",
			tier: () => "write",
			rewrites: () => undefined,
		},
	};

	promptDoc(): string {
		return mergeDoc.trim();
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const { repo } = requireRepo(context);
		const signal = context?.signal;
		const target = targetOf(url);
		const session = context?.session;

		if (!target) {
			return buildResource(url, await inventoryText(session, repo, await repo.mergeState(signal), signal));
		}
		const state = await repo.mergeState(signal);
		// The target is either a whole path or a stage suffix on one. Try the
		// exact path first: a file named `ours` lives at `merge://ours`, so only
		// a path that is not unresolved may be read as `<path>/<stage>`. A real
		// unresolved path (or its stage) also wins over the reserved `message`
		// and `preview/` forms below: only a target no unresolved path claims
		// may be read as one of those.
		const stageOf = (suffix: string) =>
			suffix === "base" ? 1 : suffix === "ours" ? 2 : suffix === "theirs" ? 3 : undefined;
		const exact = state.entries.find(candidate => candidate.path === target);
		const slash = target.lastIndexOf("/");
		const suffixStage = slash === -1 ? undefined : stageOf(target.slice(slash + 1));
		const entryPath = slash === -1 ? target : target.slice(0, slash);
		const staged =
			suffixStage === undefined ? undefined : state.entries.find(candidate => candidate.path === entryPath);
		const entry = exact ?? staged;
		if (!entry) {
			if (target === "preview") {
				throw new ToolError("expected merge://preview/<rev> or merge://preview/<ours>..<theirs>");
			}
			if (target.startsWith("preview/")) {
				const rev = target.slice("preview/".length);
				if (rev.startsWith("rebase/")) {
					return buildResource(url, await rebasePreviewText(repo, rev.slice("rebase/".length), signal));
				}
				return buildResource(url, await previewText(repo, rev, signal));
			}
			if (target === "message") {
				return messageResource(url, repo, signal);
			}
			throw new ToolError(`${target} is not unresolved`);
		}
		if (!exact && staged && suffixStage !== undefined) {
			const content = await repo.mergeStageContent(entryPath, suffixStage, signal);
			if (content.binary) return buildResource(url, `(binary: ${content.bytes.length} bytes)`, true);
			const text = new TextDecoder().decode(content.bytes).replace(/\n$/, "");
			return buildResource(url, content.truncated ? `${text}\n[stage content truncated at 8 MiB]` : text, true);
		}
		if (session && (entry.kind === "content" || entry.kind === "add-add")) {
			await registerUnmergedConflicts(session, repo.info().repoRoot, [entry], signal);
		}
		const blocks = session
			? getConflictHistory(session)
					.entries()
					.filter(block => block.absolutePath === path.join(repo.info().repoRoot, entry.path))
			: [];
		return buildResource(url, await pathDetailText(repo, entry, blocks, signal));
	}

	async write(_url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult> {
		if (_url.rawHost || _url.rawPathname?.replace(/^\/+|\/+$/g, "")) {
			const target = targetOf(_url);
			if (target === "message") {
				const { repo, cwd } = requireRepo(context);
				const state = await repo.mergeState(context?.signal);
				// A stray MERGE_MSG becomes the next commit's template, so only an
				// operation already in progress may write one.
				if (!state.operation || !MESSAGE_OPERATIONS[state.operation]) {
					throw new ToolError(
						"merge://message: no merge, rebase, cherry-pick, revert or git am is in progress in this checkout — refusing to write MERGE_MSG, which git would reuse as the next commit's template.",
					);
				}
				await withRepoLock(
					cwd,
					() => Bun.write(path.join(repo.info().gitDir, "MERGE_MSG"), content),
					context?.signal,
				);
				return {
					content: [{ type: "text", text: "Wrote the pending commit message (MERGE_MSG)." }],
					details: {},
				};
			}
			throw new ToolError(
				'merge:// writes address the whole inventory: use `write({ path: "merge://", content })` with one `<path or glob>: @choice` directive per line.',
			);
		}
		const { repo, cwd } = requireRepo(context);
		const signal = context?.signal;
		const session = context?.session;
		const state = await repo.mergeState(signal);
		if (state.entries.length === 0) {
			throw new ToolError(
				state.nonUtf8Paths > 0
					? `merge:// has no path it can resolve. ${nonUtf8Note(state.nonUtf8Paths)}`
					: "merge:// has nothing to resolve — no path is unresolved in this checkout.",
			);
		}
		const kinds = new Map(state.entries.map(entry => [entry.path, entry.kind as UnmergedKind]));
		const plan = parseMergeDirectives(content, kinds);
		if (plan.length === 0) throw new ToolError("merge:// write carried no directive.");

		const root = repo.info().repoRoot;
		const failures: Array<{ path: string; reason: string }> = [];
		const requests: Array<{ path: string; choice: ResolveChoice }> = [];
		await withRepoLock(
			cwd,
			async () => {
				for (const directive of plan) {
					if (directive.choice === "rerere") {
						const absolutePath = path.join(root, directive.path);
						try {
							await resolveWithRerere(repo, absolutePath, directive.path);
							requests.push({ path: directive.path, choice: "worktree" });
						} catch (error) {
							failures.push({
								path: directive.path,
								reason: error instanceof ToolError ? error.message : String(error),
							});
						}
						continue;
					}
					requests.push({ path: directive.path, choice: directive.choice });
				}
				if (requests.length > 0) {
					const report = await repo.mergeResolve(requests, signal);
					for (const outcome of report.outcomes) {
						if (outcome.status === "refused") {
							failures.push({ path: outcome.path, reason: outcome.reason ?? "refused" });
						} else if (outcome.status === "not-unmerged") {
							failures.push({ path: outcome.path, reason: "not unresolved" });
						}
					}
				}
			},
			signal,
		);
		const failedPaths = new Set(failures.map(failure => failure.path));
		// Whole-path resolutions retire the path's registered blocks; the
		// still-unresolved paths keep theirs.
		for (const directive of plan) {
			if (failedPaths.has(directive.path)) continue;
			const absolutePath = path.join(root, directive.path);
			session?.bumpFileMutationVersion?.(absolutePath);
			if (session) getConflictHistory(session).invalidatePath(absolutePath);
		}
		const counts = new Map<string, number>();
		for (const directive of plan) {
			if (failedPaths.has(directive.path)) continue;
			counts.set(directive.choice, (counts.get(directive.choice) ?? 0) + 1);
		}
		const remaining = await repo.mergeState(signal);
		const lines: string[] = [];
		for (const [choice, count] of counts) lines.push(`Resolved ${count} path(s): @${choice}`);
		if (failures.length > 0) {
			lines.push("Not resolved:");
			for (const failure of failures) lines.push(`  ${failure.path}: ${failure.reason}`);
		}
		const operation = describeOperation(state.operation);
		if (remaining.entries.length > 0) {
			lines.push(`${remaining.entries.length} unmerged path(s) left in this ${operation}.`);
		}
		if (remaining.nonUtf8Paths > 0) {
			lines.push(nonUtf8Note(remaining.nonUtf8Paths));
		} else if (remaining.entries.length === 0) {
			const command = continueCommand(state.operation);
			lines.push(
				command
					? `All paths of this ${operation} are resolved — continue with \`${command}\`.`
					: "All paths are resolved; no git operation is waiting.",
			);
		}
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: {},
			// A write that resolved nothing is a failed call, not a success with
			// prose: the write tool takes its status from `isError`.
			isError: counts.size === 0 ? true : undefined,
		};
	}

	async complete(query = "", context?: ResolveContext): Promise<UrlCompletion[]> {
		try {
			const { repo } = requireRepo(context);
			const state = await repo.mergeState(context?.signal);
			const candidates: UrlCompletion[] = [
				{ value: "preview/", label: "preview/", description: "conflicts a merge would produce" },
			];
			for (const entry of state.entries) {
				candidates.push({ value: entry.path, label: entry.path, description: entry.kind });
			}
			const normalized = query.trim().toLowerCase();
			return normalized
				? candidates.filter(candidate => candidate.value.toLowerCase().includes(normalized))
				: candidates;
		} catch {
			return [];
		}
	}
}
