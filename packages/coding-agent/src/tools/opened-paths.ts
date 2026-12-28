/**
 * The files a path argument can open, for rules that match a call by its files. The tools themselves decide with the
 * async splitters of `path-utils`, on the files that exist when they run.
 */
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { splitPathAndSel } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import { uriToFile } from "../lsp/uri";
import { splitTopLevelDelimitedPath } from "../utils/render-utils";
import type { ToolSession } from ".";
import { recoverConflictUriPrefix } from "./conflict-detect";
import { findsTargets, waitsForCalls } from "./earlier-calls";
import {
	expandPath,
	expandTilde,
	normalizePathLikeInput,
	type PathSpellings,
	probeLiteralPathExistsSync,
	resolveReadPathSync,
	spellingsOf,
} from "./path-utils";

const URL_RE = /^@?[a-z][a-z0-9+.-]*:\/\//i;
const FILE_URL_RE = /^@?file:\/\//i;
const FILE_SCHEME_RE = /^file:/i;
/** The separators besides `;` that split a flattened path list. */
const LOCAL_LIST_SEPARATORS = ["comma", "whitespace", "mixed"] as const;
/** The most `:` of one path tried as the end of its file name; a selector past them is still peeled. */
const MAX_COLONS = 64;
/** The longest text tried as a path, as long as Linux allows one. */
const MAX_PATH_CHARS = 4096;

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
 * The absolute paths that lead to the file `name` opens, links followed. A missing file and a glob are followed as far
 * as their directories exist, and a link to a missing file to that file. With `moved`, a link that `name` itself is
 * stays as it is.
 */
function linkedFiles(name: string, cwd: string, cache: Map<string, PathSpellings>, moved: boolean): readonly string[] {
	try {
		const { entries, paths } = spellingsOf(resolveReadPathSync(name, cwd), cache);
		return moved ? entries : paths;
	} catch {
		// A name no file can have.
		return [];
	}
}

/** What of a session tells the files its paths name. */
type NamingSession = Pick<ToolSession, "cwd" | "state">;

/** The files a call names. */
export interface NamedFiles {
	/** Path arguments as the call spells them. */
	entries: readonly string[];
	/** Absolute paths the tool resolved already, or that were found on disk: opened as they are, never expanded again. */
	resolved?: readonly string[];
}

/** The local file a `conflict://N` URL shows, when its handler can name it. */
function fileBehindUrl(url: string, session: NamingSession): string | undefined {
	try {
		return InternalUrlRouter.instance().rewrittenFile(url, session) ?? undefined;
	} catch {
		// The tool refuses the URL with this error.
		return undefined;
	}
}

/** The names of {@link openedPaths}, before links are followed. */
interface EntryNames {
	names: Set<string>;
	/** Those of local files. */
	local: Set<string>;
	/** Those of entries that no reading finds a local file for. */
	missing: Set<string>;
	/** The files behind internal URLs, see {@link NamedFiles.resolved}. */
	resolved: Set<string>;
}

function entryNames(entries: readonly string[], session: NamingSession): EntryNames {
	const { cwd } = session;
	const router = InternalUrlRouter.instance();
	const names = new Set<string>();
	const local = new Set<string>();
	const missing = new Set<string>();
	const resolved = new Set<string>();
	const seen = new Set<string>();
	const pending = new Set<string>();
	// Some tools open a name with white space or quotes around it without them, or take a `\` for a `/`; others open it
	// as it is.
	const queue = (texts: readonly string[]) => {
		for (const text of texts) {
			const bare = normalizePathLikeInput(text);
			pending.add(bare).add(text).add(bare.replaceAll("\\", "/"));
		}
	};
	queue(entries);
	const addLocal = (name: string) => {
		names.add(name);
		local.add(name);
	};
	for (const entry of pending) {
		const spelled = recoverConflictUriPrefix(entry).path;
		const internal = router.canHandle(spelled);
		// `local:/x` is `local://x`.
		const target = internal ? router.normalize(spelled) : spelled;
		if (target.length === 0 || seen.has(target)) continue;
		seen.add(target);

		const spelledUrl = URL_RE.test(target);
		const isUrl = internal || (spelledUrl && !FILE_URL_RE.test(target));
		// `read` decodes the URL before it looks for a list or a selector, so an encoded `;` or `:` separates too.
		if (!isUrl && spelledUrl) queue([expandPath(target)]);
		if (!isUrl && existsLiterally(target, cwd)) {
			addLocal(target);
			continue;
		}
		const add = isUrl ? (name: string) => names.add(name) : addLocal;
		const file = internal ? router.split(target).path : splitPathAndSel(target).path;
		const behind = internal ? fileBehindUrl(file, session) : undefined;
		if (behind !== undefined) resolved.add(behind);
		const readings = new Set([file, target]);
		// An archive member, a database row and a view of a file follow its name after a `:`.
		const pathStart = spelledUrl ? target.indexOf("/", target.indexOf("://") + 3) : 0;
		if (pathStart >= 0) {
			let colon = target.indexOf(":", pathStart + 1);
			for (let count = 0; colon >= 0 && count < MAX_COLONS; count++) {
				readings.add(target.slice(0, colon));
				colon = target.indexOf(":", colon + 1);
			}
		}

		for (const name of readings) add(name);

		if (!isUrl && file !== target && existsLiterally(file, cwd)) continue;
		const query = target.indexOf("?");
		const queried = query > 0 ? target.slice(0, query) : undefined;
		if (queried !== undefined) queue([queried]);
		// A `file://` URL has its turn as the path it holds.
		if (!isUrl && !spelledUrl && ![...readings, queried ?? target].some(name => existsLiterally(name, cwd))) {
			for (const name of readings) missing.add(name);
		}
		queue(splitTopLevelDelimitedPath(target, "semicolon"));
		queue(splitTopLevelSemicolons(target));
		// The rest of an internal URL or of an existing file's query is its own text, except after a `;`.
		if (internal || (queried !== undefined && existsLiterally(splitPathAndSel(queried).path, cwd))) continue;
		for (const separator of LOCAL_LIST_SEPARATORS) queue(splitTopLevelDelimitedPath(target, separator));
	}
	return { names, local, missing, resolved };
}

/** The local names `entries` can have, see {@link openedPaths}, of the entries that no file exists for. */
export function missingNames(entries: readonly string[], session: ToolSession): string[] {
	return Array.from(entryNames(entries, session).missing);
}

/**
 * Every path a tool could open for the path arguments `entries`: each entry and each part of a flattened path list,
 * without its selector, `?q=` query, and archive member or database row, and the file a link among them leads to. An
 * existing file is never read as a list or a selector, as in the tools; otherwise all readings count, since which one
 * a tool takes depends on the files that exist when it runs. `undefined` when there are no entries.
 *
 * `moved` is for paths the tool moves instead of opening: only the links of their directories are followed, since moving
 * a link leaves the file it leads to alone. `resolved` as for {@link NamedFiles}.
 */
export function openedPaths(
	entries: readonly string[],
	session: NamingSession,
	{ moved = false, resolved = [] }: { moved?: boolean; resolved?: readonly string[] } = {},
): string[] | undefined {
	const { cwd } = session;
	const { names, local, resolved: found } = entryNames(entries, session);
	const links = new Map<string, PathSpellings>();
	for (const file of [...found, ...resolved]) {
		const spellings = spellingsOf(file, links);
		for (const name of [file, ...(moved ? spellings.entries : spellings.paths)]) names.add(name);
	}
	for (const name of local) {
		for (const file of linkedFiles(name, cwd, links, moved)) names.add(file);
	}
	return names.size > 0 ? Array.from(names) : undefined;
}

/**
 * The absolute `files` a tool opens exactly as they are, by every path that leads to each. One whose paths cannot all
 * be told stays as it is, for the gate to count as any file.
 */
export function literalPaths(files: Iterable<string>): string[] {
	const spellings = new Map<string, PathSpellings>();
	const names = new Set<string>();
	for (const file of files) {
		const { paths, unresolved } = spellingsOf(file, spellings);
		for (const name of unresolved ? [file] : paths) names.add(name);
	}
	return Array.from(names);
}

/** The path in `text`, a `file:` URI (also one without slashes) or a path itself. */
function payloadPath(text: string): string {
	return FILE_SCHEME_RE.test(text) ? uriToFile(text.replace(/^file:(?:\/\/)?/i, "file://")) : text;
}

/**
 * The files that the JSON value `payload`, which another program reads in its own way, can name: each key and string,
 * as a `file:` URI or as a path from `directories` or from a directory the payload itself names (`cwd`). Text that names
 * no file is taken for one too.
 */
export function payloadPaths(payload: unknown, directories: readonly string[]): string[] {
	const texts = new Set<string>();
	const bases = new Set(directories);
	const pending = [payload];
	for (const value of pending) {
		if (typeof value === "string") texts.add(value);
		if (value === null || typeof value !== "object") continue;
		for (const [key, child] of Object.entries(value)) {
			if (!Array.isArray(value)) texts.add(key);
			if (typeof child === "string" && /cwd|dir|root/i.test(key)) {
				for (const directory of directories) bases.add(path.resolve(directory, payloadPath(child)));
			}
			pending.push(child);
		}
	}
	const uris: string[] = [];
	const absolute = new Set<string>();
	const relative = new Set<string>();
	for (const text of texts) {
		if (FILE_SCHEME_RE.test(text)) uris.push(text);
		const name = payloadPath(text);
		if (name.length === 0 || name.length > MAX_PATH_CHARS) continue;
		if (path.isAbsolute(name)) {
			absolute.add(name);
			continue;
		}
		// Some programs expand `~` themselves.
		if (name.startsWith("~")) absolute.add(expandTilde(name));
		// A `..` after a link is kept: it leaves the directory the link leads to.
		for (const base of bases) {
			relative.add(process.platform === "win32" ? path.resolve(base, name) : `${base}/${name}`);
		}
	}
	// What is surely a path comes first: the first extension tells the language, and `a.b` can be a command's name.
	return [...uris, ...literalPaths([...absolute, ...relative])];
}

/**
 * The built-in tools without a file argument. A command, code or prompt can still name files in its text, which only
 * the calls it makes in turn are matched by.
 */
const TOOLS_WITHOUT_FILES: ReadonlySet<string> = new Set(
	`bash eval task web_search todo wait checkpoint rewind context_notes new_context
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
