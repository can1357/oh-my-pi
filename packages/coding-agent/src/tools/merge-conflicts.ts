/**
 * Pure helpers for the `merge://` handler: registering an unmerged checkout's
 * conflict blocks and parsing its write directives.
 */
import * as path from "node:path";
import type { VcsUnmergedEntry } from "@oh-my-pi/pi-natives";
import type { ToolSession } from "./index";
import { getConflictHistory, scanFileForConflicts } from "./conflict-detect";
import { type ResolveChoice, type UnmergedKind, describeKind, kindOptions } from "./conflict-region";
import { mapWithConcurrencyLimit } from "../task/parallel";
import { ToolError } from "./tool-errors";
import { formatPathRelativeToCwd } from "./path-utils";

/** Largest recorded marker region (ours + base + theirs line bytes) whose
 * blocks `merge://` still registers as `conflict://<N>`. */
const MAX_REGISTERED_REGION_BYTES = 1024 * 1024;
/** Files scanned concurrently while registering an unmerged checkout. */
const SCAN_CONCURRENCY = 8;

/** One unmerged path after `merge://` registered what it could. */
export interface RegisteredPath {
	/** Repo-relative path. */
	path: string;
	absolutePath: string;
	kind: UnmergedKind;
	/** Block count, or `null` when the blocks could not be registered. */
	blocks: number | null;
	firstId?: number;
	lastId?: number;
	/** The file has at least one `content` block with no base section. */
	noBase?: boolean;
	/** The scan hit its byte cap: none of the file's blocks are registered, and `blocks` is `null`. */
	overCap?: boolean;
}

/**
 * Scan every `content` and `add-add` unmerged path and register its conflict
 * blocks in the session's history, so `conflict://<N>` can resolve them.
 * Registration follows block-count-descending, path-ascending order, so ids
 * ascend in the order the inventory displays. Files whose scan hit its byte
 * cap (`overCap`) or whose blocks are larger than
 * [`MAX_REGISTERED_REGION_BYTES`]{@link MAX_REGISTERED_REGION_BYTES} register
 * none and report `blocks: null`; they still sort by the blocks counted.
 */
export async function registerUnmergedConflicts(
	session: ToolSession,
	repoRoot: string,
	entries: readonly VcsUnmergedEntry[],
	signal?: AbortSignal,
): Promise<RegisteredPath[]> {
	const candidates = entries.filter(entry => entry.kind === "content" || entry.kind === "add-add");
	const scanned = await mapWithConcurrencyLimit(
		candidates,
		SCAN_CONCURRENCY,
		async entry => {
			const absolutePath = path.join(repoRoot, entry.path);
			const scan = await scanFileForConflicts(absolutePath);
			return { entry, absolutePath, scan };
		},
		signal,
	);
	const prepared = scanned.results.flatMap(result => (result ? [result] : []));
	const regionBytes = (block: { oursLines: string[]; baseLines?: string[]; theirsLines: string[] }) =>
		[...block.oursLines, ...(block.baseLines ?? []), ...block.theirsLines].reduce(
			(total, line) => total + line.length,
			0,
		);
	const rows = prepared.map(({ entry, absolutePath, scan }) => {
		const overCap = scan.truncatedAtLine !== undefined;
		const unregistrable = overCap || scan.blocks.some(block => regionBytes(block) > MAX_REGISTERED_REGION_BYTES);
		return {
			path: entry.path,
			absolutePath,
			kind: entry.kind as UnmergedKind,
			blocks: scan.blocks.length,
			scan,
			unregistrable,
			overCap,
		};
	});
	rows.sort((a, b) => b.blocks - a.blocks || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const history = getConflictHistory(session);
	return rows.map(row => {
		const registered: RegisteredPath = {
			path: row.path,
			absolutePath: row.absolutePath,
			kind: row.kind,
			blocks: row.blocks,
		};
		if (row.unregistrable) {
			return { ...registered, blocks: null, ...(row.overCap ? { overCap: true } : {}) };
		}
		if (row.blocks === 0) return registered;
		const ids: number[] = [];
		for (const block of row.scan.blocks) {
			const entry = history.register({
				...block,
				absolutePath: row.absolutePath,
				displayPath: formatPathRelativeToCwd(row.absolutePath, session.cwd),
				unmerged: row.kind,
			});
			ids.push(entry.id);
		}
		if (row.kind === "content" && row.scan.blocks.some(block => block.baseLines === undefined)) {
			registered.noBase = true;
		}
		if (ids.length > 0) {
			registered.firstId = ids[0];
			registered.lastId = ids[ids.length - 1];
		}
		return registered;
	});
}

const MERGE_DIRECTIVE_RE = /^([^:]+):\s*@(ours|theirs|base|rerere|delete|worktree)$/;

/**
 * Parse `merge://` write content: one `<path or glob>: @<choice>` directive
 * per line, blank and `#` lines skipped. A target containing a glob character
 * matches every unresolved path; later lines override earlier ones for the
 * same path. Any problem — a malformed line, an unknown choice, a target that
 * is not unresolved or matches nothing, or a choice the path's kind does not
 * accept — throws one `ToolError` listing them all, before anything mutates.
 */
export function parseMergeDirectives(
	content: string,
	kinds: ReadonlyMap<string, UnmergedKind>,
): Array<{ path: string; choice: ResolveChoice }> {
	const byPath = new Map<string, ResolveChoice>();
	const problems: string[] = [];
	for (const rawLine of content.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const match = MERGE_DIRECTIVE_RE.exec(line);
		if (!match) {
			problems.push(`\`${line.length > 60 ? `${line.slice(0, 57)}…` : line}\` is not \`<path or glob>: @<choice>\``);
			continue;
		}
		const [, target, choiceText] = match;
		const choice = choiceText as ResolveChoice;
		// An exact unresolved path wins over glob interpretation: a file named
		// `routes/[id].ts` must be addressable as printed.
		const isGlob = !kinds.has(target) && /[*?[{]/.test(target);
		const matched = kinds.has(target)
			? [target]
			: isGlob
				? [...kinds.keys()].filter(unmerged => new Bun.Glob(target).match(unmerged))
				: [];
		if (matched.length === 0) {
			problems.push(isGlob ? `\`${target}\` matches no unresolved path` : `\`${target}\` is not unresolved`);
			continue;
		}
		for (const unmerged of matched) {
			const kind = kinds.get(unmerged)!;
			if (!kindOptions(kind).includes(choice)) {
				problems.push(
					`@${choice} cannot resolve \`${unmerged}\` (${describeKind(kind)}) — use ${kindOptions(kind)
						.map(option => `@${option}`)
						.join("|")}`,
				);
				continue;
			}
			byPath.set(unmerged, choice);
		}
	}
	if (problems.length > 0) {
		throw new ToolError(`Invalid merge:// directive(s):\n${problems.map(problem => `  - ${problem}`).join("\n")}`);
	}
	return [...byPath].map(([unmerged, choice]) => ({ path: unmerged, choice }));
}
