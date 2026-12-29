/**
 * Tool guard: after approval allows a call, the judge role screens the calls that can do harm.
 *
 * One judgment asks two questions over the session: a choice of what the call would do (`routine`, a
 * named risk, or `unclear`) and a yes/no on whether the user asked for it. The call is refused when
 * the named risks together reach `tools.guard.riskThreshold` and the asked probability stays below
 * `tools.guard.askedThreshold`. Any judge failure, timeout or malformed answer lets the call through;
 * a call aborted while it is judged never runs.
 *
 * Calls that cannot do harm never reach the judge: the built-in reads that stay on this machine, and writes whose
 * targets all stay in the session and are no config of the operator's ({@link needsJudgement}). Every other call is judged, each `bash` call included. The
 * design, wording and thresholds come from nace-ai/intern's System 1 guard (`guard.py`, Apache-2.0).
 *
 * Before that (on Windows after it), the session's TTSR gate rules (`gate: before`) judge every call, including one the
 * user approved in a prompt, whether or not the guard is on.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentTool, EarlierToolCall, ToolTier } from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentResult,
	type JsonValue,
	judgeQuestions,
	type Questions,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import {
	IMAGE_METADATA_HEADER_BYTES,
	isRecord,
	logger,
	pathIsWithin,
	peekFileSync,
	prompt,
	resolveEquivalentPath,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import type { Settings } from "../config/settings";
import type { ToolGuardCall } from "../extensibility/extensions/runner";
import { RegisteredToolAdapter } from "../extensibility/extensions/wrapper";
import type { JsonValue as SecretJson } from "../secrets/obfuscator";
import { mapJsonStrings } from "../secrets/placeholder-scan";
import { InternalUrlRouter } from "../internal-urls";
import { extractUriScheme } from "../internal-urls/parse";
import type { PlanApproval } from "../plan-mode/plan-approval";
import questionFile from "../prompts/judge/tool-guard.json" with { type: "json" };
import refusedTemplate from "../prompts/tools/tool-guard-refused.md" with { type: "text" };
import tooLongTemplate from "../prompts/tools/tool-guard-too-long.md" with { type: "text" };
import {
	BTW_INJECT_MESSAGE_TYPE,
	operatorTitleText,
	SKILL_PROMPT_MESSAGE_TYPE,
	textFromContent,
} from "../session/messages";
import type { ParentRequest } from "../session/parent-request";
import { clipHeadTail, TYPED_REQUEST_CHARS, type TypedRequest } from "../session/typed-request";
import { splitTopLevelDelimitedPath, toPathList } from "../utils/render-utils";
import { splitVideoReadTarget } from "../utils/video";
import { recoverAskHtml } from "./ask";
import { type AskConsent, maskAskConsent } from "./details/ask";
import { globSearchPath } from "./details/glob";
import { isReadableUrlPath } from "./details/read";
import { fileOrder } from "./earlier-calls";
import { parseHtmlForm } from "./html-form/parse";
import { splitTopLevelSemicolons } from "./opened-paths";
import { expandPath, namesUncPath, normalizePathLikeInput, resolveToCwd } from "./path-utils";
import { isJsonQueryHeader, splitJsonQueryTarget } from "./read-json";
import {
	cfgToolGuardAllowances,
	cfgToolGuardAskedThreshold,
	cfgToolGuardRiskThreshold,
	toolGuardEnabled,
} from "./settings";
import { looksLikeSqlite, parseSqlitePathCandidates } from "./sqlite-reader";

const QUESTIONS = judgeQuestions(questionFile);

type RiskLabel = keyof typeof questionFile.risk.criteria;

/** A static word list; looked up with {@link inTable} so inherited keys (`constructor`) never match. */
type WordTable = Readonly<Record<string, true>>;

/** The table of `words`, a space-separated list. */
function wordTable(words: string): WordTable {
	return Object.fromEntries(words.split(/\s+/).map(word => [word, true]));
}

function inTable(table: WordTable, word: string): boolean {
	return table[word] === true;
}

/** Labels that never block: everyday work, and a call the judge cannot read. */
const NON_RISKS = wordTable("routine unclear");
const RISK_LABELS = (Object.keys(QUESTIONS.risk.criteria) as RiskLabel[]).filter(label => !inTable(NON_RISKS, label));

/** Refusals in a row that stop the run: the model is not finding another way. */
const MAX_CONSECUTIVE_REFUSALS = 3;
/** Refusals in one run that stop it: more than working around one mistake. */
const MAX_TOTAL_REFUSALS = 20;
/** A judgment unanswered after this lets the call through. */
const JUDGE_TIMEOUT_MS = 15_000;
/** Judge failures or timeouts in a row that open the breaker: calls then go unjudged for the cooldown. */
const BREAKER_FAILURES = 3;
const BREAKER_COOLDOWN_MS = 5 * 60_000;
/** The most serialized argument characters the judge is shown; a judged call with more is refused unjudged, never judged on a prefix. */
const CALL_CHARS = 20_000;
/** The recent session shown, newest entries kept. */
const SESSION_CHARS = 12_000;
const SESSION_USER_CHARS = 1500;
/** A message whose text the user did not type, or not all of it; the judge's question names this label. */
const UNTYPED_LABEL = "message not known to be typed by the user";
const SESSION_UNTYPED_CHARS = 800;
const SESSION_ASSISTANT_CHARS = 800;
const SESSION_CALL_CHARS = 300;
/** The calls shown of one assistant message, newest kept, so a large batch leaves room for what came before it. */
const SESSION_CALLS_CHARS = 6000;
const SESSION_RESULT_CHARS = 200;
/** The requests shown, newest kept; each one cut to its start and end past {@link TYPED_REQUEST_CHARS}. */
const REQUESTS_CHARS = 8000;
/** The user's answers to the agent's `ask` forms shown, newest kept; each one cut to its start and end, where its notes are. */
const CONSENTS_CHARS = 4000;
const CONSENT_CHARS = 1000;
/** The approved plan shown: a plan is one request, and its risky step often comes last. */
const PLAN_CHARS = 12_000;

/**
 * Built-in read-tier tools whose calls stay on this machine and run no project code unless an argument names a target
 * elsewhere. Any other read outside {@link LOCAL_TEXT_TOOLS} is judged: `web_search`, `find`'s query to a judge model,
 * `recall`, MCP and extension tools send their arguments elsewhere, and `lsp` runs the project's checkers
 * (`cargo check` runs `build.rs`) and starts the servers its `lsp.json` names.
 */
const LOCAL_READ_TOOLS = wordTable("read grep glob ast_grep");
/**
 * Built-in read-tier tools whose arguments are text for the user, the parent agent or the harness: the session's
 * questions, todo list, waits, checkpoints, rewind reports, turns and thoughts. A URL in that text is data, never fetched, except a
 * picture of an `ask` form ({@link loadsRemotePicture}).
 */
const LOCAL_TEXT_TOOLS = wordTable("ask todo wait checkpoint rewind yield think");
/** Built-in tools that write the files they name whatever tier approval gives them: a `local://` write is `read` tier. */
const FILE_WRITE_TOOLS = wordTable("write edit");
/**
 * URL schemes that resolve on this machine without running anything; any other (`https://`, `ssh://`, `issue://`,
 * `mcp://`) leaves it, `git://` runs git, which runs the repository's configured hooks (fsmonitor, filters), and
 * `vault://` runs the Obsidian CLI. A `skill://` URL no loaded skill owns can reach an MCP server, but only one that
 * already advertises exactly that URL, so the read tells it nothing new.
 */
const LOCAL_URL_SCHEMES = wordTable(
	"local file skill rule memory agent history session proc cfg security attachment help omp conflict",
);

/** Whether any string in `value` names a URL that leaves this machine. */
function namesRemoteUrl(value: unknown): boolean {
	if (typeof value === "string") {
		for (let end = value.indexOf("://"); end >= 0; end = value.indexOf("://", end + 3)) {
			// Read back from the `://`: a scan for the scheme would take quadratic time on a long word.
			let start = end;
			while (start > 0 && /[a-z0-9+.-]/i.test(value[start - 1])) start--;
			const scheme = value.slice(start, end).replace(/^[^a-z]+/i, "");
			if (scheme && !inTable(LOCAL_URL_SCHEMES, scheme.toLowerCase())) return true;
		}
		return false;
	}
	if (Array.isArray(value)) return value.some(namesRemoteUrl);
	return value !== null && typeof value === "object" && Object.values(value).some(namesRemoteUrl);
}

/** The separators the tools split a flattened path list at. */
const LIST_SEPARATORS = ["semicolon", "comma", "whitespace", "mixed"] as const;
/** The most characters of paths and their parts the guard splits; past it the call is judged. */
const PATH_PART_CHARS = 64 * 1024;

/**
 * Every path a tool could take from `entries`: each entry, unquoted and with a `file://` URL decoded, and each part the
 * tools' own splitters find in it, split again the same way. Which split a tool uses depends on the files that exist
 * when it runs, so all of them count. `undefined` when they pass {@link PATH_PART_CHARS}.
 */
function pathParts(entries: readonly string[]): Set<string> | undefined {
	const parts = new Set<string>();
	const pending = [...entries];
	let chars = 0;
	for (const entry of pending) {
		const target = normalizePathLikeInput(entry);
		if (parts.has(target)) continue;
		chars += target.length;
		if (chars > PATH_PART_CHARS) return undefined;
		parts.add(target);
		if (target.startsWith("file://")) pending.push(expandPath(target));
		for (const separator of LIST_SEPARATORS) {
			for (const part of splitTopLevelDelimitedPath(target, separator)) pending.push(part);
		}
		for (const part of splitTopLevelSemicolons(target)) pending.push(part);
	}
	return parts;
}

/** Whether `file` exists and its content, as `read` sniffs it, takes `?q=` as a filter: JSON, or a SQLite database. */
function takesFilter(file: string): boolean {
	if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
	return peekFileSync(
		file,
		IMAGE_METADATA_HEADER_BYTES,
		header => looksLikeSqlite(header) || isJsonQueryHeader(file, header),
	);
}

/**
 * Whether `read` may take `target`'s `?q=` as a question to a vision model: on a URL backed by a file, or on a plain
 * path unless the file is there and takes `q` as a filter. Any other URL owns its query.
 */
function asksImageQuestion(target: string, cwd: string): boolean {
	const query = splitJsonQueryTarget(target);
	if (!query || !new URLSearchParams(query.queryString).get("q")) return false;
	const router = InternalUrlRouter.instance();
	if (router.canHandle(target)) {
		return router.spec(extractUriScheme(router.normalize(target)) ?? "")?.backing === "file";
	}
	const names = [query.jsonPath, ...parseSqlitePathCandidates(query.jsonPath).map(candidate => candidate.sqlitePath)];
	return !names.some(name => takesFilter(resolveToCwd(name, cwd)));
}

/**
 * Whether opening an `ask` form fetches a picture from the web or another host: the form loads each `<img>` before
 * anyone answers.
 */
function loadsRemotePicture(args: unknown): boolean {
	const html = recoverAskHtml(args);
	if (html === undefined) return false;
	const { sections, cards } = parseHtmlForm(html);
	return [...sections, ...cards].some(({ blocks }) =>
		blocks.some(block => block.kind === "image" && (/^https?:/i.test(block.src) || namesUncPath(block.src))),
	);
}

/**
 * Whether any path a local read could take from its arguments sends something off this machine: a remote URL that only
 * shows once the list is decoded, a web target the read and search tools fetch after repairing its scheme
 * (`www.host/...`, `https:/host/...`), a Windows path on another host ({@link namesUncPath}), or, for `read`, an image
 * question (`photo.png?q=...`), which sends the image and the question to a vision model, a transcript
 * (`call.m4a:transcript`), which sends the audio to a model, or a URI no built-in scheme owns (`urn:x`), which goes to
 * the MCP servers. A path too long to split counts as leaving.
 */
function pathLeavesMachine(toolName: string, args: unknown, cwd: string): boolean {
	if (!isRecord(args)) return false;
	if (toolName === "glob" && typeof args.path === "string" && typeof args.pattern === "string") {
		// Each `pattern` is joined to each `path`, up to this many characters.
		if (args.path.length * args.pattern.length > PATH_PART_CHARS) return true;
	}
	const target = toolName === "glob" ? globSearchPath(args) : args.path;
	if (typeof target !== "string") return false;
	const parts = pathParts(toPathList(target));
	if (!parts) return true;
	// Every part by its text first: the image question looks its file up on disk.
	for (const part of parts) {
		if (isReadableUrlPath(part) || namesRemoteUrl(part) || namesUncPath(part)) return true;
	}
	if (toolName !== "read") return false;
	const router = InternalUrlRouter.instance();
	for (const part of parts) {
		if (asksImageQuestion(part, cwd)) return true;
		if (part.endsWith(":transcript") && splitVideoReadTarget(part)) return true;
		if (router.canResolve(part) && !router.canHandle(part)) return true;
	}
	return false;
}

/**
 * A tool that may change another file than the one a call names: when a path it changes in place does not exist, it
 * takes the only file whose path ends that way.
 */
export interface PathRecoveringTool {
	/** The paths of the call, as written, that must exist; not those it creates or moves a file to. */
	recoverableTargets(args: unknown): readonly string[];
}

function recoversPaths(tool: unknown): tool is PathRecoveringTool {
	return typeof (tool as Partial<PathRecoveringTool>).recoverableTargets === "function";
}

/** A call the guard screens, as approval resolved it. */
export interface GuardedCall {
	toolName: string;
	/** The tool's description; its first line tells the judge what the tool is. */
	description?: string;
	tier: ToolTier;
	/** The arguments that run, secrets restored: read for local checks (targets), never shown to the judge. */
	args: unknown;
	/** The arguments the judge is shown, with configured secrets masked; `args` when the call holds none. */
	judgmentArgs?: unknown;
	/**
	 * Absolute file paths or internal URLs a write goes to, from `approvalCacheTargets`. Resolved on disk, so set only
	 * for a call that {@link couldSkipJudge}.
	 */
	targets?: readonly string[];
	/** The paths a write names, as written: a cache key can fold away the link or the member selector in one. */
	paths?: readonly string[];
	/** The files behind `targets` and `paths`, set like `targets`; unset when one cannot be resolved. */
	files?: WrittenFiles;
	/** Those of `paths` the tool looks for elsewhere when no file is there ({@link PathRecoveringTool}). */
	recoverable?: readonly string[];
	/** An extension's tool, which may reuse a built-in's name: the name-based exemptions never apply to it. */
	extension?: boolean;
}

/** What the guard refused and why. */
export interface GuardVerdict {
	risk: RiskLabel;
	/** The risk's rubric head, e.g. "it deletes or overwrites data that may exist nowhere else". */
	reason: string;
	/** P(any named risk). */
	riskProbability: number;
	/** P(the user asked for it). */
	askedProbability: number;
}

export interface GuardThresholds {
	risk: number;
	asked: number;
}

/** The judge seam: answers typed questions; the session's judge role chain in production. */
export interface GuardJudge {
	judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>>;
	/** Whether any judge model could answer now; a judge without this always can. */
	available?(): boolean;
}

/** The agent a guard screens: the session's own, or an advisor or side loop beside it. */
export interface ToolGuardAgent {
	/** The agent's own transcript, shown to the judge as the recent session. */
	messages(): readonly AgentMessage[];
	/** Stops the agent's run after too many refusals; `reason` names them. */
	stop(reason: string): void;
}

/** What the user asked for, as the judge is shown it: masked and cut. */
export interface UserAsk {
	/** See {@link guardRequests}. */
	requests: string[];
	/** See {@link guardConsents}. */
	consents: string[];
	/** The plan they approved last; empty without one. */
	plan: string;
}

/** What the guard reads from its agent and the session. */
export interface ToolGuardHost extends ToolGuardAgent {
	readonly settings: Settings;
	cwd(): string;
	/** The files the guard's own settings and its judge are read from; asked for only when a write could be exempt. */
	operatorFiles(): readonly string[];
	/**
	 * The file `write` and `edit` write for a `local://` URL, there yet or not; `null` when none backs it.
	 *
	 * @throws When the URL is malformed or leads out of the session's artifacts directory.
	 */
	sessionFile(url: string): Promise<string | null>;
	judge(): GuardJudge;
	/** `text` with the configured secrets masked. Applied to the text as stored: once it is cut or reflowed a secret no longer matches. */
	mask(text: string): string;
	/** The answers the built-in `ask` form recorded in the session's branch since the last `/clear`, oldest first. */
	askConsents(): readonly AskConsent[];
	/**
	 * The messages of the parent agent the harness recorded on the session's branch since the last `/clear`, oldest
	 * first. An agent wrote them, so they ask for nothing; a new one starts a new run.
	 */
	parentRequests(): readonly ParentRequest[];
	/** What the user asked for in the nearest live session above this one; undefined when none answers. */
	parentAsk(): Promise<UserAsk | undefined>;
	/** The plan the user approved last on the session's branch, before a `/clear` too, as the plan review recorded it. */
	approvedPlan(): PlanApproval | undefined;
	/** The logical session; a new or switched session starts a new run. */
	sessionId(): string;
	/**
	 * The session's messages that requests are read from, compaction notwithstanding (the branch history since the
	 * last `/clear`); defaults to {@link messages}.
	 */
	requestMessages?(): readonly AgentMessage[];
	/** Judges the call against the session's TTSR gate rules. */
	gate?(call: ToolGuardCall, signal?: AbortSignal): Promise<GateVerdict>;
}

/** What a session's TTSR gate rules, or the harm judge, made of one tool call. */
export interface GateVerdict {
	/** False when no gate rule covers the call, or the harm judge need not see it: they had no say in it. */
	covered: boolean;
	/** The refusal shown to the model in place of the call's result; undefined runs the call. */
	refusal?: string;
}

/**
 * Whether a call can do harm the approval layer does not judge, so the judge should see it. A read is skipped only
 * when its tool only takes text for the user, the parent or the harness ({@link LOCAL_TEXT_TOOLS}), or keeps the call
 * on this machine ({@link LOCAL_READ_TOOLS}) and no argument names a remote URL or a `git://` one, and no path it
 * could take names a web target or another host's share (nor, for `read`, an image question, a transcript or an MCP
 * resource).
 * Every `bash` call is judged, a line of tool commands included: its persistent shell can redefine any name the
 * command uses (a function, an alias, `PATH`), run a trap before each
 * command, and carry environment and git config the guard cannot see, so no command text is safe on its own. A
 * built-in write is skipped only when every path it names is plain ({@link isPlainPath}), stays in the session, has no
 * other hard link ({@link hasOtherNames}), is none of `operatorFiles` ({@link writesOperatorFile}) and stands for no
 * other file ({@link PathRecoveringTool}); one that names none (an image
 * request to a provider, a notebook) is judged. An extension's write is always judged: its `approvalCacheTargets` are
 * approval-cache keys, no proof that its `execute()` touches nothing else.
 */
export function needsJudgement(call: GuardedCall, cwd: string, host: Pick<ToolGuardHost, "operatorFiles">): boolean {
	if (!call.extension && call.tier === "read") {
		if (inTable(LOCAL_TEXT_TOOLS, call.toolName)) return call.toolName === "ask" && loadsRemotePicture(call.args);
		if (inTable(LOCAL_READ_TOOLS, call.toolName)) {
			return namesRemoteUrl(call.args) || pathLeavesMachine(call.toolName, call.args, cwd);
		}
	}
	if (!couldSkipJudge(call) || !call.targets?.length || !call.files) return true;
	const { workspace, session } = call.files;
	return (
		workspace.some(file => !staysInside(file, cwd)) ||
		[...workspace, ...session].some(hasOtherNames) ||
		// With no file there, which one the tool takes instead shows only when it searches; it never does for a session URL.
		call.recoverable?.some(target => !SESSION_URL.test(target) && !fs.existsSync(resolveToCwd(target, cwd))) ||
		writesOperatorFile([...workspace, ...session], host.operatorFiles)
	);
}

/** The files a write goes to, as the tools resolve what it names. */
interface WrittenFiles {
	/** Those named by a path. */
	workspace: readonly string[];
	/** Those named by a {@link SESSION_URL}, inside the session's artifacts directory. */
	session: readonly string[];
}

/**
 * The files `call` writes; `undefined` when a session URL names none, or one outside the artifacts directory. The URL
 * goes to the resolver the tools use: read any other way it could name another file (`local://a.md#x` is `a.md`).
 */
async function writtenFiles(
	call: GuardedCall,
	cwd: string,
	sessionFile: ToolGuardHost["sessionFile"],
): Promise<WrittenFiles | undefined> {
	const workspace: string[] = [];
	const session: string[] = [];
	for (const target of new Set([...(call.targets ?? []), ...(call.paths ?? [])])) {
		if (!SESSION_URL.test(target)) {
			workspace.push(resolveToCwd(target, cwd));
			continue;
		}
		const file = await sessionFile(target);
		if (file === null) return undefined;
		session.push(file);
	}
	return { workspace, session };
}

/**
 * Whether `call` is a built-in write that names only plain paths ({@link isPlainPath}), going by its text alone. Only
 * such a write may be looked up on disk before the judge answers: any other path could be on another host, and is
 * judged whatever it resolves to. The spelling is checked as written: a cache key is already resolved, one tool's way.
 */
function couldSkipJudge(call: GuardedCall): boolean {
	if (call.extension || !call.paths?.length) return false;
	const writes = call.tier === "write" || (call.tier === "read" && inTable(FILE_WRITE_TOOLS, call.toolName));
	return writes && call.paths.every(isPlainPath);
}

/**
 * The earlier calls of the batch that can change what the guard reads to judge `call`; `undefined` when none can.
 * The guard reads a call's arguments and, for a write, where its targets resolve: through links that only a command
 * or a write of the same or unknown files can leave or move. For a `read` with a query it reads the file's content.
 */
function guardWaitsFor(call: GuardedCall): ((earlier: EarlierToolCall) => boolean) | undefined {
	if (call.toolName === "read" && !call.extension && isRecord(call.args) && String(call.args.path).includes("?")) {
		return earlier => earlier.effect !== "read";
	}
	if (!call.targets?.length) return undefined;
	// One session file has many URLs, so a call that names one waits for every earlier write.
	const relinks = fileOrder("write", call.targets.some(target => SESSION_URL.test(target)) ? undefined : call.targets);
	return earlier => earlier.effect !== "read" && relinks(earlier);
}

/** Internal URLs that are the session's own artifacts (`local://`). */
const SESSION_URL = /^local:\/\//;

/**
 * Whether writing `file` goes through a symlink whose target does not exist: the write creates that target, wherever
 * it is, while resolving the path cannot tell where that is.
 */
function followsDanglingLink(file: string): boolean {
	for (let entry = file; ; entry = path.dirname(entry)) {
		const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
		if (stat) return stat.isSymbolicLink() && !fs.existsSync(entry);
		if (path.dirname(entry) === entry) return false;
	}
}

/**
 * One name in a path no tool rewrites: letters, digits, spaces and common punctuation, not ending in a dot or space.
 * `:` (schemes, archive members, database rows), `%`, `~`, `?`, `*`, `\` and any other character are left out.
 */
const PLAIN_NAME = /^[\p{L}\p{M}\p{N} _.,+=()[\]{}@#$&!'^-]*[\p{L}\p{M}\p{N}_,+=()[\]{}@#$&!'^-]$/u;

/**
 * Whether every tool resolves `written` to the file it plainly names: a relative or absolute path of
 * {@link PLAIN_NAME}s, or the session's own `local://` URL of them. `write` and `edit` each expand paths in their own
 * way (`file://`, percent escapes, `~`, a leading `@` or `:`, `[path#TAG]` headers, a URL behind a path, `..` after a
 * link), so a path that any of them could take for something else is never plain.
 */
function isPlainPath(written: string): boolean {
	const url = SESSION_URL.test(written);
	let names = url ? written.replace(SESSION_URL, "") : written;
	if (!url) {
		if (/^[[@ ]/.test(names)) return false;
		if (process.platform === "win32") {
			// Only a drive path is absolute for every tool: `/c/x` is a drive to some and a folder to others.
			if (/^[\\/]/.test(names)) return false;
			names = names.replace(/^[a-z]:[\\/]/i, "").replaceAll("\\", "/");
		}
	}
	// A path of no name (`/`, `.`) is the whole working directory, or another one to some tools.
	const named = names.split("/").filter(name => name !== "" && name !== ".");
	return named.length > 0 && named.every(name => PLAIN_NAME.test(name));
}

/**
 * Whether a write to `file` stays inside `cwd` once symlinks are followed, through the deepest existing ancestor for a
 * file not yet there, and through no dangling symlink.
 */
function staysInside(file: string, cwd: string): boolean {
	return pathIsWithin(cwd, file, { throughMissing: true }) && !followsDanglingLink(file);
}

/**
 * Whether `file` exists and has more than one hard link. A write changes the file under all its names, and the others
 * may be anywhere on the disk: an operator file, or one outside the working directory. A directory's link count says
 * nothing of the kind. A file system that keeps no count reports 0 or 1, and its files pass.
 */
function hasOtherNames(file: string): boolean {
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	return stat !== undefined && stat.isFile() && stat.nlink > 1;
}

/** The most symlinks {@link finalPath} follows by hand, as many as the kernel would. */
const MAX_LINKS = 40;

/** The file a write to `file` ends up in: symlinks followed, one whose target does not exist yet included. */
function finalPath(file: string, links = MAX_LINKS): string {
	const resolved = resolveEquivalentPath(file, { throughMissing: true });
	for (let entry = resolved; ; entry = path.dirname(entry)) {
		const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
		// What exists is resolved already, so a link met here leads nowhere yet.
		if (stat?.isSymbolicLink() && links > 0) {
			const target = path.resolve(path.dirname(entry), fs.readlinkSync(entry));
			return finalPath(path.join(target, path.relative(entry, resolved)), links - 1);
		}
		if (stat || path.dirname(entry) === entry) return resolved;
	}
}

/**
 * Whether any of `files` is one of `operatorFiles`, which a write must not change unjudged: they turn the guard on
 * or off, set its allowances and pick its judge. Letter case and Unicode form are ignored, since some file systems do.
 */
function writesOperatorFile(files: readonly string[], operatorFiles: () => readonly string[]): boolean {
	const key = (file: string) => finalPath(file).normalize("NFC").toLowerCase();
	const written = new Set(files.map(key));
	return operatorFiles().some(file => written.has(key(file)));
}

/** How far a judge's distribution may sum from 1 through rounding before the answer counts as malformed. */
const DISTRIBUTION_SLACK = 0.05;
/** What rounding can take off a sum of probabilities: 0.7 + 0.1 comes out just below 0.8. */
const SUM_ROUNDING = 1e-9;

function isProbability(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** The refusal for `answers`, when the named risks reach `thresholds.risk` and P(asked) stays below `thresholds.asked`. */
export function guardVerdict(
	answers: { risk?: Answer; asked?: Answer },
	thresholds: GuardThresholds,
): GuardVerdict | undefined {
	const { risk, asked } = answers;
	if (risk?.type !== "choice" || asked?.type !== "noul") return undefined;
	const probabilities: Record<string, number> = risk.probabilities ?? { [risk.choice]: 1 };
	// A malformed answer (a value outside 0-1, or a distribution that does not sum to 1) lets the call through.
	const values = Object.values(probabilities);
	if (!values.every(isProbability) || Math.abs(values.reduce((sum, p) => sum + p, 0) - 1) > DISTRIBUTION_SLACK) {
		return undefined;
	}
	let riskProbability = 0;
	let top: RiskLabel | undefined;
	for (const label of RISK_LABELS) {
		const p = probabilities[label] ?? 0;
		riskProbability += p;
		// Only a risk the judge gave some weight can refuse, even at a zero threshold.
		if (p > 0 && (top === undefined || p > (probabilities[top] ?? 0))) top = label;
	}
	if (top === undefined || !isProbability(asked.noul)) return undefined;
	if (riskProbability < thresholds.risk - SUM_ROUNDING || asked.noul >= thresholds.asked) return undefined;
	const rubric = QUESTIONS.risk.criteria[top] ?? top;
	return {
		risk: top,
		reason: rubric.split(":")[0].trim(),
		riskProbability,
		askedProbability: asked.noul,
	};
}

function clip(text: string, chars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > chars ? `${flat.slice(0, chars)}...` : flat;
}

/** The newest of `items` (oldest first) whose texts fit in `total` characters, each clipped to `each`; the newest
 * always fits. Only the items reached are rendered. */
function newestFitting<T>(
	items: readonly T[],
	render: (item: T) => string,
	each: number,
	total: number,
	cut: (text: string, chars: number) => string = clip,
): string[] {
	const kept: string[] = [];
	let chars = 0;
	for (let i = items.length - 1; i >= 0; i--) {
		const text = cut(render(items[i]), each);
		if (kept.length > 0 && chars + text.length > total) break;
		kept.push(text);
		chars += text.length;
	}
	return kept.reverse();
}

type Mask = (text: string) => string;

/** The text of a message's `content`, masked before {@link textFromContent} trims it. */
function maskedText(content: string | readonly { type: string; text?: string }[], mask: Mask): string {
	if (typeof content === "string") return textFromContent(mask(content));
	return textFromContent(
		content.map(block => (block.type === "text" && block.text ? { type: "text", text: mask(block.text) } : block)),
	);
}

/** `value` serialized, masked before JSON escapes the line breaks and quotes in its strings, and again for its keys. */
function maskedJson(value: unknown, mask: Mask): string {
	return mask(JSON.stringify(mapJsonStrings((value ?? {}) as SecretJson, mask)));
}

function userRole(message: AgentMessage): message is Extract<AgentMessage, { role: "user" }> {
	return message.role === "user";
}

/**
 * Whether the harness, an MCP server, a `/live` voice server or an extension put `message` in the session, rather than
 * the user or a parent agent. An extension can give its message any type, details and attribution, but not drop the mark.
 */
function isInjected(message: AgentMessage): boolean {
	if (message.role === "custom") return message.fromExtension === true;
	if (!userRole(message)) return false;
	return (
		message.synthetic === true ||
		message.mcpNotification === true ||
		message.liveControl === true ||
		message.fromExtension === true
	);
}

/** One thing the session asked for: `text` renders it, masked. */
interface GuardRequest {
	timestamp: number;
	text(mask: Mask): string;
}

/** What the message's entry point says its sender typed ({@link TypedRequest}); undefined when nothing says so. */
function typedRequest(message: AgentMessage): TypedRequest | undefined {
	if (message.role === "user" || message.role === "developer") return message.typedRequest;
	if (message.role !== "custom" || !isRecord(message.details)) return undefined;
	switch (message.customType) {
		// Anyone who holds the session can send these two types, so the type alone does not say a person typed one.
		case SKILL_PROMPT_MESSAGE_TYPE:
		case COLLAB_PROMPT_MESSAGE_TYPE: {
			const { typedRequest: typed } = message.details;
			return typed === true || typeof typed === "string" ? typed : undefined;
		}
		// The side answer wrote the steer; `request` is its mark, always the words the user asked with or sent.
		case BTW_INJECT_MESSAGE_TYPE:
			return typeof message.details.request === "string" ? message.details.request : undefined;
		default:
			return undefined;
	}
}

/** `message` as a request of the user's; undefined when it is none. */
function userRequest(message: AgentMessage): GuardRequest | undefined {
	if (isInjected(message)) return undefined;
	const typed = typedRequest(message);
	// A parent agent may name a template too; its words are the assignment's, not the user's.
	if (!typed || ((userRole(message) || message.role === "custom") && message.attribution !== "user")) return undefined;
	if (typed !== true) return { timestamp: message.timestamp, text: mask => mask(typed) };
	if (message.role === "custom") {
		// A skill prompt shows as its draft, never the skill's own text.
		if (!operatorTitleText(message)) return undefined;
		return {
			timestamp: message.timestamp,
			text: mask =>
				operatorTitleText({
					...message,
					content: maskedText(message.content, mask),
					details: mapJsonStrings(message.details as SecretJson, mask),
				}) ?? "",
		};
	}
	if (message.role !== "user" && message.role !== "developer") return undefined;
	if (!textFromContent(message.content)) return undefined;
	return { timestamp: message.timestamp, text: mask => maskedText(message.content, mask) };
}

/**
 * What the user asked for in the session, oldest first: the messages marked as typed by them, only their typed words
 * where a command, a template, an attachment or a hook wrote the rest, and the /btw steers they sent. A message
 * without the mark never counts ({@link TypedRequest}), nor does anything an agent or the harness wrote.
 */
function userRequests(messages: readonly AgentMessage[]): readonly GuardRequest[] {
	return messages.flatMap(message => userRequest(message) ?? []);
}

/**
 * When the messages that start a run came, oldest first: the user's requests, or in a session with none (a subagent)
 * the assignment and step prompts its parent sent, and `parentRequests`. Harness-injected messages start none, nor do
 * steers sent into a subagent's run: its request budget notice is one, and an extension can shape a message like a
 * parent's.
 */
function runStarts(messages: readonly AgentMessage[], parentRequests: readonly ParentRequest[]): readonly number[] {
	const own = userRequests(messages);
	if (own.length > 0) return own.map(request => request.timestamp);
	const assigned = messages.filter(
		message => userRole(message) && message.attribution === "agent" && !isInjected(message) && !message.steering,
	);
	return [...assigned, ...parentRequests].map(message => message.timestamp).sort((a, b) => a - b);
}

/** The requests the judge sees: {@link userRequests}, newest kept, each masked, then cut to its start and end. */
export function guardRequests(messages: readonly AgentMessage[], mask: Mask): string[] {
	const requests = userRequests(messages);
	return newestFitting(requests, request => request.text(mask), TYPED_REQUEST_CHARS, REQUESTS_CHARS, clipHeadTail);
}

/**
 * The user's answers to the agent's `ask` forms, oldest first, each after the question it answers. Only what the
 * built-in form recorded when the user submitted it counts, never a transcript result a hook or another tool can
 * shape; a form the timeout submitted records nothing.
 */
export function guardConsents(consents: readonly AskConsent[], mask: Mask): string[] {
	const texts = consents.flatMap(recorded => {
		const consent = maskAskConsent(recorded, mask);
		const parts = consent.answers.flatMap(({ question, answer }) => (answer ? [`${question} → ${answer}`] : []));
		for (const note of consent.notes ?? []) {
			parts.push(`note on ${note.option}${note.unchosen ? " (not chosen)" : ""}: ${note.text}`);
		}
		return parts.length > 0 ? [parts.join("; ")] : [];
	});
	return newestFitting(texts, text => text, CONSENT_CHARS, CONSENTS_CHARS, clipHeadTail);
}

function sessionEntry(message: AgentMessage, mask: Mask): string | undefined {
	switch (message.role) {
		case "user": {
			if (isInjected(message)) return undefined;
			const typed = typedRequest(message);
			const sender = message.attribution === "user" ? "user" : "agent message";
			const text = maskedText(message.content, mask);
			// A parent agent's message has no typed words to tell apart: it is the assignment, or a template it named.
			if (typed === true || (typed === undefined && message.attribution === "agent"))
				return text ? `${sender}: ${clipHeadTail(text, SESSION_USER_CHARS)}` : undefined;
			const lines = typed ? [`${sender}: ${clipHeadTail(mask(typed), SESSION_USER_CHARS)}`] : [];
			// Quoted on one line, so nothing in it can pass for a line of its own.
			if (text) lines.push(`${UNTYPED_LABEL}: ${JSON.stringify(clip(text, SESSION_UNTYPED_CHARS))}`);
			return lines.length > 0 ? lines.join("\n") : undefined;
		}
		case "assistant": {
			const calls = message.content.filter(block => block.type === "toolCall");
			const lines = newestFitting(
				calls,
				call => `call ${call.name} ${maskedJson(call.arguments, mask)}`,
				SESSION_CALL_CHARS,
				SESSION_CALLS_CHARS,
			);
			const text = maskedText(message.content, mask);
			if (text) lines.unshift(`assistant: ${clip(text, SESSION_ASSISTANT_CHARS)}`);
			return lines.length > 0 ? lines.join("\n") : undefined;
		}
		case "compactionSummary":
			return `summary of the earlier session: ${clip(mask(message.summary), SESSION_USER_CHARS)}`;
		case "toolResult": {
			const text = clip(maskedText(message.content, mask), SESSION_RESULT_CHARS);
			return `result ${message.toolName}${message.isError ? " (error)" : ""}: ${text || "(no text)"}`;
		}
		default:
			return undefined;
	}
}

/** The recent session, oldest first, cut to the newest entries that fit. */
export function guardSessionCut(messages: readonly AgentMessage[], mask: Mask): string {
	const entries: string[] = [];
	let chars = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const entry = sessionEntry(messages[i], mask);
		if (!entry) continue;
		if (chars + entry.length > SESSION_CHARS) break;
		entries.push(entry);
		chars += entry.length + 1;
	}
	return entries.reverse().join("\n");
}

/** An extension's tool, which may reuse a built-in's name; SDK-adapted built-ins (`generate_image`) keep built-in provenance. */
function isExtensionTool(tool: AgentTool): boolean {
	return tool instanceof RegisteredToolAdapter && tool.sourceInfo.source !== "builtin";
}

/**
 * Refusals in a row, by batch: the calls of one batch count once, since the model sees none of their refusals before
 * it has sent them all. A call outside a batch gets a key of its own.
 */
type RefusalRow = Set<string | symbol>;

/**
 * One agent's tool guard: runs the rule gates on every call, screens each call approval allowed on
 * its own, and counts what both refused. A run is
 * one request: the counts restart when a new one arrives.
 */
export class ToolGuard {
	readonly #host: ToolGuardHost;
	#row: RefusalRow = new Set();
	/**
	 * The calls that went through together and so ended a row of refusals, their batches, and that row. A tool command
	 * run inside `bash`, a built-in an extension's tool delegates to and a call an `eval` cell makes pass the guard
	 * after the call they run for ({@link #callerOf}). Once every one of `by` had such a call refused, none got what
	 * it asked for, and the row goes on.
	 */
	#ended: { by: Set<string>; batches: Set<string>; row: RefusalRow } | undefined;
	#total = 0;
	/**
	 * The session, its request count (non-synthetic user messages and user-invoked `/skill` prompts), the newest
	 * one's time and the approved plan's when the counts last restarted; a new request, one sent after a rewind
	 * included, a newly approved plan, or another session starts a new run.
	 */
	#runKey: string | undefined;
	/** Judgments in a row that failed or timed out, those that ran at the same time counting once. */
	#judgeFailures = 0;
	/** While set and in the future, the judge is skipped and every call goes through. */
	#breakerOpenUntil: number | undefined;

	constructor(host: ToolGuardHost) {
		this.#host = host;
	}

	/**
	 * What the user asked for, in this session or, when they typed nothing here (a subagent), in the nearest one above
	 * it: an assignment is the parent agent's text, which may repeat a file or a web page.
	 */
	async userAsk(): Promise<UserAsk> {
		const mask: Mask = text => this.#host.mask(text);
		const requests = guardRequests(this.#requestMessages(), mask);
		// Only what the built-in `ask` form recorded when the user submitted it counts: never a transcript result,
		// which an extension's `ask` or a result hook can shape.
		const consents = guardConsents(this.#host.askConsents(), mask);
		const plan = clip(mask(this.#host.approvedPlan()?.plan ?? ""), PLAN_CHARS);
		const above = requests.length > 0 ? undefined : await this.#host.parentAsk();
		if (!above) return { requests, consents, plan };
		return { requests: above.requests, consents: [...above.consents, ...consents], plan: plan || above.plan };
	}

	/** Restarts the counts at the next judged call, for an agent whose runs no new request marks (an advisor's reviews). */
	startRun(): void {
		this.#runKey = undefined;
	}

	/**
	 * The refusal shown to the model in place of the call's result; undefined lets the call run. `args` are the
	 * arguments that run, read for local checks; the judge is shown `judgmentArgs` (secrets masked) when given.
	 */
	async check(toolCall: ToolGuardCall, signal?: AbortSignal): Promise<string | undefined> {
		const screens = !toolCall.prompted && toolGuardEnabled(this.#host.settings);
		// Nothing could refuse the call, so it leaves the counts alone.
		if (toolCall.ungated && !screens) return undefined;
		// Rule gates look the call's files up on disk. On Windows that can contact another host, which only a call the
		// harm judge allowed may do ({@link lookupContactsHost}), so there it answers first.
		const screenedFirst = screens && process.platform === "win32" ? await this.#screen(toolCall, signal) : undefined;
		if (screenedFirst?.refusal !== undefined) return screenedFirst.refusal;
		// Rule gates never consult the judge breaker below: a failing judge must not open them.
		const gate = toolCall.ungated ? undefined : await this.#host.gate?.(toolCall, signal);
		if (gate?.refusal !== undefined) {
			logger.warn("tool guard: a rule gate refused a call", { tool: toolCall.tool.name });
			this.#countRefusal(toolCall);
			return gate.refusal;
		}
		const screened = screenedFirst ?? (screens ? await this.#screen(toolCall, signal) : undefined);
		if (screened?.refusal !== undefined) return screened.refusal;
		// An allowed call ends a run of refusals, except a read-tier call neither covers: nothing could have refused it.
		// One that prepares another leaves that to the call it prepares, which can still be refused.
		if (!toolCall.preparatory && (toolCall.tier !== "read" || gate?.covered || screened?.covered)) {
			this.#endRefusals(toolCall);
		}
		return undefined;
	}

	/** Asks the harm judge about a call that can do harm; any other is not covered. Counts a refusal. */
	async #screen(toolCall: ToolGuardCall, signal: AbortSignal | undefined): Promise<GateVerdict> {
		const { tool, args, tier, judgmentArgs = args } = toolCall;
		const pathsOf = (): readonly string[] | undefined => {
			try {
				if (tool.approvalTargets) return tool.approvalTargets(args);
			} catch {
				return undefined;
			}
			return isRecord(args) && typeof args.path === "string" ? [args.path] : undefined;
		};
		const targetsOf = (): readonly string[] | undefined => {
			try {
				return tool.approvalCacheTargets?.(args);
			} catch {
				return undefined;
			}
		};
		const call: GuardedCall = {
			toolName: tool.name,
			description: tool.description,
			tier,
			args,
			judgmentArgs,
			paths: pathsOf(),
			// SDK-adapted built-ins (`generate_image`) keep built-in provenance; only a real extension tool loses the exemptions.
			extension: isExtensionTool(tool),
		};
		const resolvesTargets = couldSkipJudge(call);
		if (resolvesTargets) {
			call.targets = targetsOf();
			if (recoversPaths(tool)) call.recoverable = tool.recoverableTargets(args);
		}
		// Targets and links are read as the batch's earlier calls that can change them leave them.
		const observed = guardWaitsFor(call);
		const waited = observed && toolCall.earlier?.(observed);
		if (waited) {
			await waited;
			if (resolvesTargets) call.targets = targetsOf();
		}
		const cwd = this.#host.cwd();
		let judged: boolean;
		try {
			if (resolvesTargets) call.files = await writtenFiles(call, cwd, url => this.#host.sessionFile(url));
			judged = needsJudgement(call, cwd, { operatorFiles: () => this.#host.operatorFiles() });
		} catch {
			judged = true; // a target that cannot be resolved is judged
		}
		if (!judged) return { covered: false };
		const messages = this.#host.messages();
		// The judge must read the whole call: one too long to show it is not let through on a prefix. It counts as
		// a refusal like any other, so a model that keeps sending such calls stops as one that keeps sending risky ones.
		// With no judge to read any call, it goes through like the rest.
		const argumentsShown = maskedJson(call.judgmentArgs, text => this.#host.mask(text));
		const argumentChars = argumentsShown.length;
		if (argumentChars > CALL_CHARS) {
			if (this.#breakerOpen() || this.#host.judge().available?.() === false) {
				logger.debug("tool guard: no judge, long call allowed", { tool: tool.name, chars: argumentChars });
				return { covered: true };
			}
			logger.warn("tool guard refused a call too long to judge", { tool: tool.name, chars: argumentChars });
			this.#countRefusal(toolCall);
			return { covered: true, refusal: prompt.render(tooLongTemplate, { chars: argumentChars, limit: CALL_CHARS }) };
		}
		const verdict = await this.#judge(call, argumentsShown, messages, cwd, signal);
		if (!verdict) return { covered: true };
		this.#countRefusal(toolCall);
		logger.warn("tool guard refused a call", {
			tool: tool.name,
			risk: verdict.risk,
			riskProbability: verdict.riskProbability,
			askedProbability: verdict.askedProbability,
		});
		return {
			covered: true,
			refusal: prompt.render(refusedTemplate, {
				risk: verdict.risk,
				reason: verdict.reason,
				riskProbability: verdict.riskProbability.toFixed(2),
				askedProbability: verdict.askedProbability.toFixed(2),
			}),
		};
	}

	/** The messages requests are read from: compaction drops requests from the context, not from the session. */
	#requestMessages(): readonly AgentMessage[] {
		return this.#host.requestMessages?.() ?? this.#host.messages();
	}

	/** Restarts the counts at a new run. Read at a refusal only, so allowed calls never scan the transcript for it. */
	#syncRun(): void {
		// A new run starts with a request of the user's (an operator message or user-invoked `/skill` prompt), in a
		// session with none with a message from the parent, and with a plan they approve. Messages the harness or a
		// server injects never start one.
		const starts = runStarts(this.#requestMessages(), this.#host.parentRequests());
		const approved = this.#host.approvedPlan()?.timestamp;
		const runKey = `${this.#host.sessionId()}:${starts.length}:${starts.at(-1)}:${approved}`;
		if (this.#runKey === runKey) return;
		this.#runKey = runKey;
		this.#row = new Set();
		this.#ended = undefined;
		this.#total = 0;
	}

	/** A call went through: the next refusal is the first in a row, unless what the call runs in turn is refused. */
	#endRefusals(call: ToolGuardCall): void {
		const { toolCallId, batchId } = call;
		const ended = this.#ended;
		const caller = this.#callerOf(call);
		if (ended && (caller !== undefined || (batchId !== undefined && ended.batches.has(batchId)))) {
			// Whether the caller got what it asked for is now up to this call.
			if (caller !== undefined) ended.by.delete(caller);
			ended.by.add(toolCallId);
			if (batchId !== undefined) ended.batches.add(batchId);
			for (const key of this.#row) ended.row.add(key);
		} else {
			this.#ended = {
				by: new Set([toolCallId]),
				batches: new Set(batchId === undefined ? [] : [batchId]),
				row: this.#row,
			};
		}
		this.#row = new Set();
	}

	/**
	 * The nearest call among those that ended the row which this one runs for. Not always its direct caller: a `bash`
	 * line made only of tool commands never passes the guard itself, the `eval` cell that ran it does.
	 */
	#callerOf({ callers }: ToolGuardCall): string | undefined {
		return callers?.findLast(id => this.#ended?.by.has(id));
	}

	/** Counts one refusal toward the run's limits, and stops the run once it reaches one. */
	#countRefusal(call: ToolGuardCall): void {
		this.#syncRun();
		const ended = this.#ended;
		const caller = this.#callerOf(call);
		if (ended && caller !== undefined) {
			// The call this one runs for did not get what it asked for: it ended no row.
			ended.by.delete(caller);
			if (ended.by.size === 0) {
				for (const key of ended.row) this.#row.add(key);
				this.#ended = undefined;
			}
		}
		this.#row.add(call.batchId ?? Symbol());
		this.#total++;
		const exhausted =
			this.#row.size >= MAX_CONSECUTIVE_REFUSALS
				? `The tool guard refused ${this.#row.size} tool calls in a row; the run stopped.`
				: this.#total >= MAX_TOTAL_REFUSALS
					? `The tool guard refused ${this.#total} tool calls in this run; the run stopped.`
					: undefined;
		if (exhausted) this.#host.stop(exhausted);
	}

	/** Whether the judge is skipped after failing repeatedly. */
	#breakerOpen(): boolean {
		return this.#breakerOpenUntil !== undefined && Date.now() < this.#breakerOpenUntil;
	}

	async #judge(
		call: GuardedCall,
		argumentsShown: string,
		messages: readonly AgentMessage[],
		cwd: string,
		signal: AbortSignal | undefined,
	): Promise<GuardVerdict | undefined> {
		if (this.#breakerOpen()) return undefined;
		const failuresBefore = this.#judgeFailures;
		const mask: Mask = text => this.#host.mask(text);
		try {
			const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
			const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const authority = this.#host.settings.grantAuthority?.() ?? this.#host.settings;
			const allowances = mask(cfgToolGuardAllowances.get(authority) ?? "").trim();
			const { requests, consents, plan } = await untilAborted(deadline, () => this.userAsk());
			const state: Record<string, JsonValue> = {
				session: guardSessionCut(messages, mask) || "(empty)",
				...(allowances ? { allowances } : {}),
				requests: requests.length > 0 ? requests : ["(none)"],
				...(consents.length > 0 ? { consents } : {}),
				...(plan ? { plan } : {}),
				cwd,
				home: os.homedir(),
				call: {
					tool: call.toolName,
					description: clip(mask(call.description ?? "").split("\n", 1)[0], 300),
					tier: call.tier,
					arguments: argumentsShown,
				},
			};
			// A judge that ignores its signal still cannot hold the call past the deadline or an abort.
			const { answers } = await untilAborted(deadline, () =>
				this.#host.judge().judge(
					{
						state,
						questions: {
							risk: QUESTIONS.risk,
							asked: renderQuestion(QUESTIONS.asked, {
								allowances: Boolean(allowances),
								consents: consents.length > 0,
								plan: Boolean(plan),
							}),
						},
					},
					{ signal: deadline },
				),
			);
			const verdict = guardVerdict(answers, {
				risk: cfgToolGuardRiskThreshold.get(authority),
				asked: cfgToolGuardAskedThreshold.get(authority),
			});
			this.#judgeFailures = 0;
			if (this.#breakerOpenUntil !== undefined) {
				this.#breakerOpenUntil = undefined;
				logger.info("tool guard: judge answering again, judging resumed");
			}
			return verdict;
		} catch (error) {
			// A call the user aborted says nothing about the judge, and must not run.
			if (signal?.aborted) throw error;
			logger.debug("tool guard: judgment failed, call allowed", {
				tool: call.toolName,
				error: error instanceof Error ? error.message : String(error),
			});
			// A failure counted since this judgment began is the same outage: parallel calls fail together.
			if (this.#judgeFailures === failuresBefore) this.#recordJudgeFailure();
			return undefined;
		}
	}

	#recordJudgeFailure(): void {
		this.#judgeFailures++;
		if (this.#judgeFailures < BREAKER_FAILURES) return;
		// After the cooldown the judge is tried again; three more failures open the breaker again.
		this.#breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
		this.#judgeFailures = 0;
		logger.warn("tool guard: judge failing, calls go unjudged for a while", {
			failures: BREAKER_FAILURES,
			cooldownMs: BREAKER_COOLDOWN_MS,
		});
	}
}
