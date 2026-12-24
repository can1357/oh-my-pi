/**
 * The files a path argument can open, for rules that match a call by its files. The tools themselves decide with the
 * async splitters of `path-utils`, on the files that exist when they run.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { resolveEquivalentPath, splitPathAndSel } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import { splitTopLevelDelimitedPath } from "../utils/render-utils";
import type { ToolSession } from ".";
import { recoverConflictUriPrefix } from "./conflict-detect";
import { findsTargets, waitsForCalls } from "./earlier-calls";
import { expandPath, normalizePathLikeInput, probeLiteralPathExistsSync, resolveReadPathSync } from "./path-utils";

const URL_RE = /^@?[a-z][a-z0-9+.-]*:\/\//i;
const FILE_URL_RE = /^@?file:\/\//i;
/** The separators besides `;` that split a flattened path list. */
const LOCAL_LIST_SEPARATORS = ["comma", "whitespace", "mixed"] as const;
/** The most `:` of one path tried as the end of its file name; a selector past them is still peeled. */
const MAX_COLONS = 64;

/** Split `text` on `;` outside quotes and `()`/`[]`/`{}` nesting, where a jq filter keeps its own `;`. */
export function splitTopLevelSemicolons(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quoted = false;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (ch === '"') quoted = true;
		else if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
		else if (ch === ";" && depth === 0) {
			parts.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(text.slice(start).trim());
	return parts.filter(part => part.length > 0);
}

/** Whether `target` itself names an entry on disk, which the tools then open whatever its name looks like. */
function existsLiterally(target: string, cwd: string): boolean {
	try {
		return probeLiteralPathExistsSync(target, cwd) === "exists";
	} catch {
		// A path that only holds an internal URL names no file.
		return false;
	}
}

/**
 * The file `name` leads to, links followed, relative to the working directory when it is below it. A missing file and a
 * glob are followed as far as their directories exist. With `moved`, a link that `name` itself is stays as it is.
 */
function linkedFile(name: string, cwd: string, cache: Map<string, string>, moved: boolean): string | undefined {
	try {
		const file = path.resolve(resolveReadPathSync(name, cwd));
		const real =
			moved && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
				? path.join(resolveEquivalentPath(path.dirname(file), { throughMissing: true, cache }), path.basename(file))
				: resolveEquivalentPath(file, { throughMissing: true, cache });
		const below = path.relative(resolveEquivalentPath(cwd, { throughMissing: true, cache }), real);
		return below === ".." || below.startsWith(`..${path.sep}`) || path.isAbsolute(below) ? real : below || undefined;
	} catch {
		// A name no file can have.
		return undefined;
	}
}

/** The local file a `conflict://N` URL shows, when its handler can name it. */
function fileBehindUrl(url: string, session: ToolSession): string | undefined {
	try {
		return InternalUrlRouter.instance().rewrittenFile(url, session) ?? undefined;
	} catch {
		// The tool refuses the URL with this error.
		return undefined;
	}
}

/**
 * Every path a tool could open for the path arguments `entries`: each entry and each part of a flattened path list,
 * without its selector, `?q=` query, and archive member or database row, and the file a link among them leads to. An
 * existing file is never read as a list or a selector, as in the tools; otherwise all readings count, since which one
 * a tool takes depends on the files that exist when it runs. `undefined` when there are no entries.
 *
 * `moved` is for paths the tool moves instead of opening: only the links of their directories are followed, since moving
 * a link leaves the file it leads to alone.
 */
export function openedPaths(
	entries: readonly string[],
	session: ToolSession,
	{ moved = false }: { moved?: boolean } = {},
): string[] | undefined {
	const { cwd } = session;
	const router = InternalUrlRouter.instance();
	const names = new Set<string>();
	const local = new Set<string>();
	const seen = new Set<string>();
	const pending = [...entries];
	const addLocal = (name: string) => {
		names.add(name);
		local.add(name);
	};
	for (const entry of pending) {
		const spelled = recoverConflictUriPrefix(normalizePathLikeInput(entry)).path;
		const internal = router.canHandle(spelled);
		// `local:/x` is `local://x`.
		const target = internal ? router.normalize(spelled) : spelled;
		if (target.length === 0 || seen.has(target)) continue;
		seen.add(target);

		const spelledUrl = URL_RE.test(target);
		const isUrl = internal || (spelledUrl && !FILE_URL_RE.test(target));
		// `read` decodes the URL before it looks for a list or a selector, so an encoded `;` or `:` separates too.
		if (!isUrl && spelledUrl) pending.push(expandPath(target));
		if (!isUrl && existsLiterally(target, cwd)) {
			addLocal(target);
			continue;
		}
		const add = isUrl ? (name: string) => names.add(name) : addLocal;
		const file = internal ? router.split(target).path : splitPathAndSel(target).path;
		add(file);
		add(target);
		const behind = internal ? fileBehindUrl(file, session) : undefined;
		if (behind !== undefined) addLocal(behind);
		// An archive member, a database row and a view of a file follow its name after a `:`.
		const pathStart = spelledUrl ? target.indexOf("/", target.indexOf("://") + 3) : 0;
		if (pathStart >= 0) {
			let colon = target.indexOf(":", pathStart + 1);
			for (let count = 0; colon >= 0 && count < MAX_COLONS; count++) {
				add(target.slice(0, colon));
				colon = target.indexOf(":", colon + 1);
			}
		}

		if (!isUrl && file !== target && existsLiterally(file, cwd)) continue;
		const query = target.indexOf("?");
		const queried = query > 0 ? target.slice(0, query) : undefined;
		if (queried !== undefined) pending.push(queried);
		pending.push(...splitTopLevelDelimitedPath(target, "semicolon"), ...splitTopLevelSemicolons(target));
		// The rest of an internal URL or of an existing file's query is its own text, except after a `;`.
		if (internal || (queried !== undefined && existsLiterally(splitPathAndSel(queried).path, cwd))) continue;
		for (const separator of LOCAL_LIST_SEPARATORS) pending.push(...splitTopLevelDelimitedPath(target, separator));
	}
	const links = new Map<string, string>();
	for (const name of local) {
		const file = linkedFile(name, cwd, links, moved);
		if (file !== undefined) names.add(file);
	}
	return names.size > 0 ? Array.from(names) : undefined;
}

/**
 * The built-in tools without a file argument. A command, code or prompt can still name files in its text, which only
 * the calls it makes in turn are matched by; `path` of `github` and `gitlab` is a file of the remote repository, matched
 * as it is written.
 */
const TOOLS_WITHOUT_FILES: ReadonlySet<string> = new Set(
	`bash eval task github gitlab web_search ask todo wait checkpoint rewind context_notes new_context
	memory_edit retain recall reflect think yield goal video_read vibe_spawn vibe_send vibe_wait
	vibe_kill vibe_list resolve reject propose report_issue`.split(/\s+/),
);

/**
 * Refuses a built-in tool that does not say which files a call names (`openedPaths` or `matcherPaths`), or which earlier
 * calls it waits for when that answer depends on the disk: a gate rule on a file would silently miss its calls. Tools
 * from outside OMP are not checked; their files are read from arguments named like `path`.
 */
export function assertNamesFiles<T extends AgentTool>(tool: T): T {
	const { openedPaths: opened } = tool as { openedPaths?: unknown };
	if (typeof opened !== "function" && !tool.matcherPaths) {
		if (TOOLS_WITHOUT_FILES.has(tool.name)) return tool;
		throw new Error(`Built-in tool "${tool.name}" does not say which files its calls name: openedPaths is missing`);
	}
	if (waitsForCalls(tool) || findsTargets(tool)) return tool;
	throw new Error(`Built-in tool "${tool.name}" does not say which earlier calls it waits for: waitsFor is missing`);
}
