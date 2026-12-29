/**
 * How TTSR rules see assistant output: tool-call match contexts (candidate file
 * paths, stream keys), the tools' reconstructed source digests, and completed
 * outputs. Shared by the live {@link TtsrCoordinator} and `/omfg`, which
 * validates generated rules against conversation history the same way.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import {
	isRecord,
	logger,
	pathIsWithinLexical,
	relativePathWithinNormalizedRoot,
	stripWindowsExtendedLengthPathPrefix,
} from "@oh-my-pi/pi-utils";
import type { TtsrMatchContext, TtsrOutput } from "../export/ttsr";
import type { NameLookup } from "../export/ttsr-scope";
import { InternalUrlRouter } from "../internal-urls";
import type { ResolveContext } from "../internal-urls/types";
import { findsTargets, type FoundTarget } from "../tools/earlier-calls";
import { expandPath, type PathSpellings, resolveToCwd, spellingsOf } from "../tools/path-utils";

/** Tool surface TTSR reads: identity plus the optional matcher hooks. */
export type TtsrTool = Pick<
	AgentTool,
	"name" | "customWireName" | "matcherPaths" | "matcherDigest" | "matcherEntries" | "matcherSections"
> & {
	/** Every path the call could open, for gates only: it looks at the disk. An absolute one is where a file is. */
	openedPaths?(args: unknown): readonly string[] | undefined;
	/** The files the call opens in place of paths that do not exist, for gates only: none is looked for yet. */
	nameLookups?(args: unknown, signal: AbortSignal): NameLookup[];
};

type MatcherEntries = readonly { path: string; digest: string }[];

/** Hooks {@link TtsrToolInspector} calls on a tool; a throw from one is isolated, see {@link TtsrToolInspector}. */
export type TtsrMatcherHook = "openedPaths" | "matcherPaths" | "matcherDigest" | "matcherEntries" | "matcherSections";

/** Told once per tool and hook that threw, with what it threw. */
export type TtsrHookErrorHandler = (toolName: string, hook: TtsrMatcherHook, error: unknown) => void;

/** One output a gate judges: `output` is matched locally, `judged` is what may leave the process. */
export interface GateOutput {
	output: TtsrOutput;
	judged: TtsrOutput;
	/**
	 * Files the call writes for this output that its arguments do not name: a recovered path, a link's target, or the
	 * archive or database holding a member or row, never the member or row itself.
	 */
	written?: readonly string[];
}

/** The files an output names, as rules match them. */
type NamedPaths = Pick<TtsrMatchContext, "filePaths" | "languagePaths" | "unresolved">;

/** What each matcher hook answers. */
interface MatcherHookResults {
	openedPaths: readonly string[] | undefined;
	matcherPaths: readonly string[] | undefined;
	matcherDigest: string | undefined;
	matcherEntries: MatcherEntries | undefined;
	matcherSections: readonly { path: string; text: string; partial?: boolean; paths?: readonly string[] }[] | undefined;
}
type MatcherHookResult<H extends TtsrMatcherHook> = MatcherHookResults[H];

/** Hook results and context for one arguments object; each `{ value }` is set once computed. */
interface ArgumentsInspection {
	tool: TtsrTool | undefined;
	/**
	 * {@link argumentsLeaves} when inspected. Arguments objects are mutated in
	 * place (streams append, reused calls are rewritten), so reuse requires every
	 * key and value to be unchanged, not just the same object.
	 */
	leaves: readonly unknown[];
	digest?: { value: string | undefined };
	entries?: { value: MatcherEntries | undefined };
	context?: { id: string; name: string; contentIndex: number; cwd: string; value: TtsrMatchContext };
}

/** Past this depth the snapshot stops descending; parsed tool arguments are never this deep. */
const LEAVES_MAX_DEPTH = 32;
const OPEN_OBJECT = Symbol("{");
const OPEN_ARRAY = Symbol("[");
const CLOSE = Symbol("}");
const TRUNCATED = Symbol("…");

/**
 * Every key and primitive value of the arguments tree in walk order, with
 * container markers. Comparing two snapshots value by value catches any change
 * a matcher hook could observe — nested, same-length, or appended — at a cost
 * per value, not per byte: strings compare in constant time unless they are
 * distinct strings of equal length, where a content change still shows up.
 */
function argumentsLeaves(value: unknown, out: unknown[] = [], depth = 0): unknown[] {
	if (value === null || typeof value !== "object") {
		out.push(value);
		return out;
	}
	if (depth >= LEAVES_MAX_DEPTH) {
		out.push(TRUNCATED);
		return out;
	}
	out.push(Array.isArray(value) ? OPEN_ARRAY : OPEN_OBJECT);
	for (const [key, child] of Object.entries(value)) {
		out.push(key);
		argumentsLeaves(child, out, depth + 1);
	}
	out.push(CLOSE);
	return out;
}

function sameLeaves(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) if (!Object.is(a[index], b[index])) return false;
	return true;
}

/**
 * Resolves tool calls against live tool definitions and the session cwd.
 *
 * Matcher hooks are optional precision: a hook that throws counts as absent, so its call is still matched and gated, on its serialized
 * arguments and the paths they name, instead of the throw escaping into the stream or the gate and
 * failing the tool call. That coarser view can miss a file-globbed rule, so each failure goes to
 * `onHookError` once per tool and hook, for the session to report loudly.
 */
export class TtsrToolInspector {
	readonly #tools: () => readonly TtsrTool[];
	readonly #cwd: () => string;
	readonly #onHookError: TtsrHookErrorHandler | undefined;
	#reportedHookErrors = new Set<string>();
	/** Set on an inspector for a gate, which also matches a call by the files it opens. */
	#gate: { context: ResolveContext | undefined; spellings: Map<string, PathSpellings> } | undefined;
	/**
	 * Streaming providers re-parse a call's arguments only as its JSON grows, so one
	 * arguments object spans many deltas; hooks are pure in their arguments, so
	 * per-delta lookups reuse the results computed for that object until it changes.
	 */
	readonly #inspections = new WeakMap<object, ArgumentsInspection>();
	/** Per-file contexts derived from one (immutable) base context. */
	readonly #perFileContexts = new WeakMap<TtsrMatchContext, { cwd: string; byPath: Map<string, TtsrMatchContext> }>();

	constructor(tools: () => readonly TtsrTool[], cwd: () => string, onHookError?: TtsrHookErrorHandler) {
		this.#tools = tools;
		this.#cwd = cwd;
		this.#onHookError = onHookError;
	}

	/**
	 * An inspector for one gated call, with nothing cached. Its contexts name the files the call opens, as the tools
	 * and URL handlers resolve them with `context`; other rules match a call by its paths as written.
	 */
	forGate(context: ResolveContext | undefined): TtsrToolInspector {
		const inspector = new TtsrToolInspector(this.#tools, this.#cwd, this.#onHookError);
		inspector.#reportedHookErrors = this.#reportedHookErrors;
		inspector.#gate = { context, spellings: new Map() };
		return inspector;
	}

	/** Match context for a (possibly still streaming) tool call. */
	matchContext(toolCall: ToolCall | undefined, contentIndex: number, tool?: TtsrTool): TtsrMatchContext {
		if (!toolCall) return { source: "tool" };
		const inspection = this.#inspect(toolCall, tool);
		const { id, name } = toolCall;
		const cwd = this.#cwd();
		const cached = inspection.context;
		if (cached?.id === id && cached.name === name && cached.contentIndex === contentIndex && cached.cwd === cwd) {
			return cached.value;
		}
		const context: TtsrMatchContext = {
			source: "tool",
			toolName: name,
			streamKey: id ? `toolcall:${id}` : `tool:${name}:${contentIndex}`,
			...this.#callPaths(toolCall, inspection.tool),
		};
		inspection.context = { id, name, contentIndex, cwd, value: context };
		return context;
	}

	/** Combined reconstructed source snapshot, for tools exposing `matcherDigest`. */
	digest(toolCall: ToolCall | undefined, tool?: TtsrTool): string | undefined {
		if (!toolCall) return undefined;
		const inspection = this.#inspect(toolCall, tool);
		inspection.digest ??= { value: this.#callHook(inspection.tool, "matcherDigest", toolCall.arguments ?? {}) };
		return inspection.digest.value;
	}

	/** Per-file source snapshots, for tools exposing `matcherEntries`. */
	entries(toolCall: ToolCall | undefined, tool?: TtsrTool): MatcherEntries | undefined {
		if (!toolCall) return undefined;
		const inspection = this.#inspect(toolCall, tool);
		if (!inspection.entries) {
			const entries = this.#callHook(inspection.tool, "matcherEntries", toolCall.arguments ?? {});
			inspection.entries = { value: entries && entries.length > 0 ? entries : undefined };
		}
		return inspection.entries.value;
	}

	/** Narrows a tool-call context to one touched file with its own stream key; `followed` as for {@link #openedNames}. */
	perFileContext(base: TtsrMatchContext, filePath: string, followed = false): TtsrMatchContext {
		const cwd = this.#cwd();
		let cache = this.#perFileContexts.get(base);
		if (cache?.cwd !== cwd) {
			cache = { cwd, byPath: new Map() };
			this.#perFileContexts.set(base, cache);
		}
		let context = cache.byPath.get(filePath);
		if (!context) {
			const filePaths = this.#normalizePathCandidates(filePath, followed);
			context = {
				...base,
				filePaths: filePaths.length > 0 ? filePaths : [filePath],
				languagePaths: this.#gate && this.#openedNames(filePath, followed),
				unresolved: this.#unresolved([filePath], followed),
				streamKey: base.streamKey ? `${base.streamKey}#${filePath}` : undefined,
			};
			cache.byPath.set(filePath, context);
		}
		return context;
	}

	/**
	 * Completed outputs of one assistant message: all text as one reply, all
	 * thinking as one reasoning output, and each tool call — split per file when
	 * the tool reports entries, else its digest or serialized arguments.
	 */
	outputs(message: AssistantMessage): TtsrOutput[] {
		const outputs: TtsrOutput[] = [];
		const text: string[] = [];
		const thinking: string[] = [];
		for (const [index, block] of message.content.entries()) {
			if (block.type === "text") text.push(block.text);
			else if (block.type === "thinking") thinking.push(block.thinking);
			else if (block.type === "toolCall") outputs.push(...this.#toolCallOutputs(block, index));
		}
		const reply = text.join("\n\n");
		if (/\S/.test(reply)) outputs.push({ content: reply, context: { source: "text" }, subject: "reply" });
		const reasoning = thinking.join("\n\n");
		if (/\S/.test(reasoning)) {
			outputs.push({ content: reasoning, context: { source: "thinking" }, subject: "reasoning" });
		}
		return outputs;
	}

	/**
	 * What a gate judges about one tool call before it runs. A tool reporting per-file sections
	 * (multi-file edits) is judged per file: each added-line digest and each file's section of the
	 * call, under that file alone, so a file-scoped gate sees what the call deletes, moves or removes
	 * there and nothing of the other files. Else its outputs as above and, when those are per-file
	 * digests, the whole call once more under every file it touches.
	 *
	 * `tool` is the instance that runs, which the live list can lack (a tool command) or hold in another
	 * mode (Cursor's `pi_edit`). The judge is shown the outputs of `judgmentArgs`, secrets masked.
	 */
	gateOutputs(toolCall: ToolCall, tool: TtsrTool, judgmentArgs: unknown = toolCall.arguments): GateOutput[] {
		const outputs = this.#gateOutputs(toolCall, tool);
		if (judgmentArgs === toolCall.arguments || !(isRecord(judgmentArgs) || typeof judgmentArgs === "string")) {
			return outputs.map(output => ({ output, judged: output }));
		}
		const masked = this.#gateOutputs({ ...toolCall, arguments: judgmentArgs as ToolCall["arguments"] }, tool);
		if (masked.length === outputs.length) {
			return outputs.map((output, index) => ({ output, judged: masked[index] }));
		}
		// Masking changed how the call splits into files: show the judge the whole masked call for each.
		const content = JSON.stringify(judgmentArgs);
		const subject = `\`${toolCall.name}\` call`;
		return outputs.map(output => ({ output, judged: { content, context: output.context, subject } }));
	}

	/** The lookups of the files a call of `tool` opens in place of missing ones, under every name globs match them by. */
	nameLookups(tool: TtsrTool, args: unknown, signal: AbortSignal): NameLookup[] {
		const lookups = tool.nameLookups?.(args, signal) ?? [];
		return lookups.map(lookup => ({
			...lookup,
			load: async () => (await lookup.load())?.flatMap(name => this.#normalizePathCandidates(name, true, true)),
		}));
	}

	/**
	 * `output` once the call's `targets` are known, once per file it changes: a path that is recovered to another file,
	 * or that is a link to one, also matches as that file, which the subject then names, masked by `sanitizeText`. Files
	 * are kept apart so each is matched in its own language.
	 */
	withTargets(
		gateOutput: GateOutput,
		targets: FoundTarget[],
		sanitizeText: ((text: string) => string) | undefined,
	): GateOutput[] {
		const { output, judged } = gateOutput;
		const filePaths = output.context.filePaths ?? [];
		/**
		 * By location, the names each changed file and its written members or rows have besides `filePaths`, and the
		 * paths that tell its language.
		 */
		const changed = new Map<
			string,
			{ names: Set<string>; members: Set<string>; spellings: string[]; languagePaths: string[] }
		>();
		for (const { path: named, file, location, canonical, member } of targets) {
			if (file === undefined || location === undefined || canonical === undefined) continue;
			if (!this.#normalizePathCandidates(named).some(candidate => filePaths.includes(candidate))) continue;
			let entry = changed.get(location);
			if (!entry) {
				// The content is in the language of the file written, not a link's; a member's or row's own name tells
				// its language, never the archive or database holding it.
				const paths = member === undefined ? [canonical, location, named] : [member];
				// A call that removes a link changes that link, not what it leads to.
				const followed = this.#gate && !spellingsOf(location, this.#gate.spellings).entries.includes(canonical);
				entry = {
					names: new Set(),
					members: new Set(),
					spellings: this.#normalizePathCandidates(location, followed, true),
					languagePaths: paths.flatMap(name => this.#normalizePathCandidates(name, false, true)),
				};
				changed.set(location, entry);
			}
			const { names, members } = entry;
			if (file !== named) names.add(file);
			const inner = `${file}:${member}`;
			if (member !== undefined && inner !== named) members.add(inner);
			const opened = path.normalize(location).replaceAll("\\", "/");
			// `file` only adds names to match by when the call names it otherwise.
			const added = file !== named && this.#foundNames(file).includes(opened);
			if (!added && !this.#normalizePathCandidates(named).includes(opened)) {
				// The tool reads the name as another path than `#openedNames`: `%2F` in a `file://` URL, or a download's
				// path, which is never expanded.
				const below = path.relative(this.#cwd(), location);
				names.add(below.startsWith("..") ? location : below);
			}
			if (canonical === location && !path.isAbsolute(file)) continue;
			// The working directory's own path may go through a link, which leads to no other file; an absolute path
			// may name a file below it by where that link leads.
			const cwd = this.#cwd();
			const inside = path.relative(fs.realpathSync(cwd), canonical);
			if (path.resolve(cwd, inside) === location) continue;
			if (!inside.startsWith("..")) names.add(inside);
			else if (canonical !== location) names.add(canonical);
		}
		const renamed = [...changed.values()].filter(({ names }) => names.size > 0);
		// The files that only have the names the call gives them share the output as it is.
		const plain = renamed.length === 0 || renamed.length < changed.size ? [gateOutput] : [];
		const resolved = renamed.map(({ names, members, spellings, languagePaths }) => {
			const written = [...names];
			const found = [...written, ...members];
			const shown = found.map(name => `\`${sanitizeText?.(name) ?? name}\``).join(", ");
			const foundPaths = found.flatMap(name => this.#foundNames(name));
			return {
				output: {
					...output,
					context: { ...output.context, filePaths: [...foundPaths, ...spellings, ...filePaths], languagePaths },
				},
				judged: { ...judged, subject: `${judged.subject} (writes ${shown})` },
				written,
			};
		});
		return [...plain, ...resolved];
	}

	#gateOutputs(toolCall: ToolCall, tool: TtsrTool): TtsrOutput[] {
		const entries = this.entries(toolCall, tool);
		const context = this.matchContext(toolCall, 0, tool);
		const sections = this.#callHook(tool, "matcherSections", toolCall.arguments ?? {});
		if (sections && sections.length > 0) {
			const outputs = entries ? this.#toolCallOutputs(toolCall, 0, tool) : [];
			for (const section of sections) {
				// A section that is only added lines was judged as its digest, unless the file gets more text.
				if (
					!section.partial &&
					entries?.some(entry => entry.path === section.path && entry.digest === section.text)
				) {
					continue;
				}
				outputs.push({
					content: section.text,
					context: {
						...this.perFileContext(context, section.path, !findsTargets(tool)),
						...(section.paths && this.#namedPaths(section.paths, false, true)),
						partial: section.partial,
					},
					subject: `\`${toolCall.name}\` call on \`${section.path}\``,
				});
			}
			return outputs;
		}
		const outputs = this.#toolCallOutputs(toolCall, 0, tool);
		if (!entries) return outputs;
		const args = toolCall.arguments;
		outputs.push({
			content: typeof args === "string" ? args : JSON.stringify(args ?? {}),
			context,
			subject: `\`${toolCall.name}\` call`,
		});
		return outputs;
	}

	#toolCallOutputs(toolCall: ToolCall, contentIndex: number, tool?: TtsrTool): TtsrOutput[] {
		const context = this.matchContext(toolCall, contentIndex, tool);
		const entries = this.entries(toolCall, tool);
		if (entries) {
			return entries.map(entry => ({
				content: entry.digest,
				context: this.perFileContext(context, entry.path, !findsTargets(tool)),
				subject: `\`${toolCall.name}\` call on \`${entry.path}\``,
			}));
		}
		const args = toolCall.arguments;
		const content = this.digest(toolCall, tool) ?? (typeof args === "string" ? args : JSON.stringify(args ?? {}));
		const filePath = context.filePaths?.[0];
		const subject = filePath ? `\`${toolCall.name}\` call on \`${filePath}\`` : `\`${toolCall.name}\` call`;
		return [{ content, context, subject }];
	}

	/** `running` is the tool instance that executes the call, when known; else the live list's tool of that name. */
	#inspect(toolCall: ToolCall, running?: TtsrTool): ArgumentsInspection {
		const tool = running ?? this.#findTool(toolCall.name);
		const args: unknown = toolCall.arguments;
		if (!isRecord(args)) return { tool, leaves: [] };
		const leaves = argumentsLeaves(args);
		const cached = this.#inspections.get(args);
		if (cached && cached.tool === tool && sameLeaves(cached.leaves, leaves)) return cached;
		const inspection: ArgumentsInspection = { tool, leaves };
		this.#inspections.set(args, inspection);
		return inspection;
	}

	#findTool(name: string): TtsrTool | undefined {
		const tools = this.#tools();
		return (
			tools.find(candidate => candidate.name === name) ??
			tools.find(candidate => candidate.customWireName !== undefined && candidate.customWireName === name)
		);
	}

	#callHook<H extends TtsrMatcherHook>(tool: TtsrTool | undefined, hook: H, args: unknown): MatcherHookResult<H> {
		const fn = tool?.[hook] as ((args: unknown) => MatcherHookResult<H>) | undefined;
		if (!tool || !fn) return undefined;
		try {
			return fn.call(tool, args);
		} catch (error) {
			const key = `${tool.name}\0${hook}`;
			if (!this.#reportedHookErrors.has(key)) {
				this.#reportedHookErrors.add(key);
				logger.warn("TTSR matcher hook threw; matching the call on its arguments instead", {
					tool: tool.name,
					hook,
					error: error instanceof Error ? error.message : String(error),
				});
				this.#onHookError?.(tool.name, hook, error);
			}
			return undefined;
		}
	}

	/** The files a call names, and the paths telling its text's language when they are not those. */
	#callPaths(toolCall: ToolCall, tool: TtsrTool | undefined): NamedPaths {
		const args = toolCall.arguments ?? {};
		// `openedPaths` names the file a link leads to itself, unless the call moves the link.
		const opened = this.#gate && this.#namedPaths(this.#callHook(tool, "openedPaths", args), false, true);
		// So does `findTargets`, unless the call removes the link; any other tool may open what a link leads to.
		const followed = !findsTargets(tool);
		return (
			opened ??
			this.#namedPaths(this.#callHook(tool, "matcherPaths", args), followed) ??
			this.#namedPaths(this.#pathsFromArgs(args), followed) ??
			{}
		);
	}

	/** `followed` and `resolved` as for {@link #openedNames}. */
	#namedPaths(named: readonly string[] = [], followed = false, resolved = false): NamedPaths | undefined {
		const filePaths = new Set(named.flatMap(filePath => this.#normalizePathCandidates(filePath, followed, resolved)));
		if (filePaths.size === 0) return undefined;
		return {
			filePaths: Array.from(filePaths),
			languagePaths: this.#gate && named.flatMap(filePath => this.#openedNames(filePath, followed, resolved)),
			unresolved: this.#unresolved(named, followed, resolved),
		};
	}

	#pathsFromArgs(args: unknown): string[] {
		if (!isRecord(args)) return [];
		const rawPaths: string[] = [];
		for (const key in args) {
			const value = args[key];
			const normalizedKey = key.toLowerCase();
			if (typeof value === "string" && (normalizedKey === "path" || normalizedKey.endsWith("path"))) {
				rawPaths.push(value);
				continue;
			}
			if (Array.isArray(value) && (normalizedKey === "paths" || normalizedKey.endsWith("paths"))) {
				for (const candidate of value) if (typeof candidate === "string") rawPaths.push(candidate);
			}
		}
		return rawPaths;
	}

	/**
	 * The names globs match `rawPath` by: as the call spells it, and as the file it names, for a gate the one its tool
	 * opens; `followed` and `resolved` as for {@link #openedNames}.
	 */
	#normalizePathCandidates(rawPath: string, followed = false, resolved = false): string[] {
		const candidates = new Set<string>();
		for (const reading of this.#readings(rawPath, resolved)) {
			const spelled = reading.replaceAll("\\", "/");
			candidates.add(spelled);
			if (spelled.startsWith("./")) candidates.add(spelled.slice(2));
		}
		for (const name of this.#openedNames(rawPath, followed, resolved)) candidates.add(name);
		return Array.from(candidates);
	}

	/** The names of `file`, absolute or from the working directory, that was found on disk. */
	#foundNames(file: string): string[] {
		const location = path.isAbsolute(file) ? file : `${this.#cwd()}/${file}`;
		return [file.replaceAll("\\", "/"), ...this.#openedNames(location, false, true)];
	}

	/**
	 * The file a tool opens for `rawPath`, by the tools' own path and URL resolution: its extension tells the language,
	 * which the spelling can hide. A gate also learns where the tool found a local file, see {@link withTargets}, and
	 * matches a file by each path the links of its directory and of the working directory give it. With `followed`, a
	 * link that `rawPath` itself is also counts as the file it leads to, which comes first and so tells the language.
	 *
	 * With `resolved`, an absolute `rawPath` is where a file is and stays as it is: expanded like typed text, it would
	 * name another file (a no-break space in a folder's name becomes a plain one).
	 */
	#openedNames(rawPath: string, followed = false, resolved = false): string[] {
		const urls = this.#urlNames(rawPath, resolved);
		if (urls) return urls;
		const cwd = this.#cwd();
		const files = this.#absolutePaths(rawPath, followed, resolved).flatMap(file => {
			const spellings = this.#gate && spellingsOf(file, this.#gate.spellings);
			return (followed ? spellings?.paths : spellings?.entries) ?? [file];
		});
		if (files.length === 0) return [];
		const roots = this.#gate ? spellingsOf(cwd, this.#gate.spellings).paths : [cwd];
		const names = new Set<string>();
		for (const file of files) {
			names.add(file.replaceAll("\\", "/"));
			for (const root of roots) {
				const below = relativePathWithinNormalizedRoot(root, file);
				if (!below) continue;
				names.add(below.replaceAll("\\", "/"));
				names.add(path.join(cwd, below).replaceAll("\\", "/"));
			}
		}
		return Array.from(names);
	}

	/**
	 * Whether a gate cannot tell where one of `named` leads: a link loop, a directory that may not be searched, or on
	 * Windows a path outside the working directory when either is on a network share, since a share can be a local
	 * directory under another name. `followed` and `resolved` as for {@link #openedNames}.
	 */
	#unresolved(named: readonly string[], followed = false, resolved = false): boolean | undefined {
		if (!this.#gate) return undefined;
		const { spellings } = this.#gate;
		const files = named.flatMap(name =>
			this.#urlNames(name, resolved) ? [] : this.#absolutePaths(name, followed, resolved),
		);
		return files.some(file => {
			const { paths, unresolved } = spellingsOf(file, spellings);
			if (unresolved || process.platform !== "win32") return unresolved;
			const roots = spellingsOf(this.#cwd(), spellings).paths;
			if (![...paths, ...roots].some(name => name.startsWith("\\\\"))) return false;
			return !paths.some(name => roots.some(root => pathIsWithinLexical(root, name)));
		});
	}

	/** The names of the internal URL `rawPath`, for a gate; undefined when it is none. */
	#urlNames(rawPath: string, resolved: boolean): string[] | undefined {
		if (!this.#gate || (resolved && path.isAbsolute(rawPath))) return undefined;
		return InternalUrlRouter.instance().openedNames(rawPath, this.#gate.context);
	}

	/**
	 * The local files `rawPath` can name; `resolved` as for {@link #openedNames}. A tool from outside OMP, whose names a
	 * gate has `followed`, may open the text as it is instead of expanding it as OMP's tools do, so both count.
	 */
	#absolutePaths(rawPath: string, followed: boolean, resolved: boolean): string[] {
		if (resolved && path.isAbsolute(rawPath)) {
			return [
				process.platform === "win32" ? path.normalize(stripWindowsExtendedLengthPathPrefix(rawPath)) : rawPath,
			];
		}
		const files = new Set<string>();
		for (const reading of this.#readings(rawPath, resolved)) {
			const expanded = this.#absolutePath(reading);
			if (expanded === undefined) continue;
			files.add(expanded);
			if (!this.#gate || !followed) continue;
			const typed = path.isAbsolute(reading) ? reading : `${this.#cwd()}/${reading}`;
			files.add(process.platform === "win32" ? path.normalize(typed) : typed);
		}
		return Array.from(files);
	}

	/**
	 * What a tool can take `rawPath` for: some trim it and some open a name with white space around it, or of nothing
	 * else, as it is, so for a gate both count. `resolved` as for {@link #openedNames}.
	 */
	#readings(rawPath: string, resolved: boolean): string[] {
		if (this.#gate && resolved) return rawPath.length > 0 ? [rawPath] : [];
		const trimmed = rawPath.trim();
		const readings = this.#gate && trimmed !== rawPath ? [trimmed, rawPath] : [trimmed];
		return readings.filter(reading => reading.length > 0);
	}

	/**
	 * The local file a tool opens for `rawPath`; undefined when it names none. For a gate a `..` in it is kept, since a
	 * tool may open the path as it is, see {@link spellingsOf}.
	 */
	#absolutePath(rawPath: string): string | undefined {
		const cwd = this.#cwd();
		try {
			if (!this.#gate) return path.normalize(path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath));
			// `file://` and `~` expanded, so globs see the path that is written.
			const resolved = resolveToCwd(rawPath, cwd);
			if (process.platform === "win32") return path.normalize(resolved);
			const expanded = expandPath(rawPath);
			return path.isAbsolute(expanded) ? resolved : `${cwd}/${expanded}`;
		} catch {
			// A path that only holds an internal URL (`file:///a/local://b`) names no file.
			return undefined;
		}
	}
}
