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
 * targets all stay in the session ({@link needsJudgement}). Every other call is judged, each `bash` call included. The
 * design, wording and thresholds come from nace-ai/intern's System 1 guard (`guard.py`, Apache-2.0).
 *
 * Before that, the session's TTSR gate rules (`gate: before`) judge every call, including one the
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
	untilAborted,
} from "@oh-my-pi/pi-utils";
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
import { BTW_INJECT_MESSAGE_TYPE, operatorTitleText, textFromContent } from "../session/messages";
import type { ParentRequest } from "../session/parent-request";
import { splitTopLevelDelimitedPath, toPathList } from "../utils/render-utils";
import { recoverAskHtml } from "./ask";
import { type AskConsent, maskAskConsent } from "./details/ask";
import { globSearchPath } from "./details/glob";
import { isReadableUrlPath } from "./details/read";
import { fileOrder } from "./earlier-calls";
import { parseHtmlForm } from "./html-form/parse";
import { expandPath, normalizePathLikeInput, resolveToCwd } from "./path-utils";
import { splitTopLevelSemicolons } from "./read";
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
const SESSION_ASSISTANT_CHARS = 800;
const SESSION_CALL_CHARS = 300;
/** The calls shown of one assistant message, newest kept, so a large batch leaves room for what came before it. */
const SESSION_CALLS_CHARS = 6000;
const SESSION_RESULT_CHARS = 200;
/** The requests shown, newest kept; each one clipped. */
const REQUESTS_CHARS = 8000;
const REQUEST_CHARS = 2000;
/** The user's answers to the agent's `ask` forms shown, newest kept; each one clipped. */
const CONSENTS_CHARS = 4000;
const CONSENT_CHARS = 1000;
/** The approved plan shown: a plan is one request, and its risky step often comes last. */
const PLAN_CHARS = 12_000;

/**
 * Built-in read-tier tools whose calls stay on this machine unless an argument names a target elsewhere: files and the
 * language server. Any other read outside {@link LOCAL_TEXT_TOOLS} (`web_search`, `find`'s query to a judge model,
 * `recall`, MCP and extension tools) sends its arguments elsewhere and is judged.
 */
const LOCAL_READ_TOOLS = wordTable("read grep glob ast_grep lsp");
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
 * `vault://` runs the Obsidian CLI.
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

/** Whether opening an `ask` form fetches a picture from the web: the form loads each `<img>` before anyone answers. */
function loadsRemotePicture(args: unknown): boolean {
	const html = recoverAskHtml(args);
	if (html === undefined) return false;
	const { sections, cards } = parseHtmlForm(html);
	return [...sections, ...cards].some(({ blocks }) =>
		blocks.some(block => block.kind === "image" && /^https?:/i.test(block.src)),
	);
}

/**
 * Whether any path a local read could take from its arguments sends something off this machine: a remote URL that only
 * shows once the list is decoded, a web target the read and search tools fetch after repairing its scheme
 * (`www.host/...`, `https:/host/...`), or, for `read`, an image question (`photo.png?q=...`), which sends the image and
 * the question to a vision model, or a URI no built-in scheme owns (`urn:x`), which goes to the MCP servers. A path too
 * long to split counts as leaving.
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
	const router = InternalUrlRouter.instance();
	for (const part of parts) {
		if (isReadableUrlPath(part) || namesRemoteUrl(part)) return true;
		if (toolName !== "read") continue;
		if (asksImageQuestion(part, cwd) || (router.canResolve(part) && !router.canHandle(part))) return true;
	}
	return false;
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
	/** Absolute file paths or internal URLs the call writes or reads, from `approvalCacheTargets`. */
	targets?: readonly string[];
	/** The paths a write names, as written: a cache key can fold away the link or the member selector in one. */
	paths?: readonly string[];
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

/** What the guard reads from its agent and the session. */
export interface ToolGuardHost extends ToolGuardAgent {
	readonly settings: Settings;
	cwd(): string;
	judge(): GuardJudge;
	/** `text` with the configured secrets masked. Applied to the text as stored: once it is cut or reflowed a secret no longer matches. */
	mask(text: string): string;
	/** The answers the built-in `ask` form recorded in the session's branch, oldest first. */
	askConsents(): readonly AskConsent[];
	/** The messages of the parent agent the session's IRC bridge recorded on the branch, oldest first. */
	parentRequests(): readonly ParentRequest[];
	/** The plan the user approved last on the session's branch, as the plan review recorded it. */
	approvedPlan(): PlanApproval | undefined;
	/** The logical session; a new or switched session starts a new run. */
	sessionId(): string;
	/**
	 * The session's messages that requests are read from, compaction notwithstanding (the branch history);
	 * defaults to {@link messages}.
	 */
	requestMessages?(): readonly AgentMessage[];
	/** Judges the call against the session's TTSR gate rules. */
	gate?(call: ToolGuardCall, signal?: AbortSignal): Promise<GateVerdict>;
}

/** What a session's TTSR gate rules made of one tool call. */
export interface GateVerdict {
	/** False when no gate rule covers the call: the gates had no say in it. */
	covered: boolean;
	/** The refusal shown to the model in place of the call's result; undefined runs the call. */
	refusal?: string;
}

/**
 * Whether a call can do harm the approval layer does not judge, so the judge should see it. A read is skipped only
 * when its tool only takes text for the user, the parent or the harness ({@link LOCAL_TEXT_TOOLS}), or keeps the call
 * on this machine ({@link LOCAL_READ_TOOLS}) and no argument names a remote URL or a `git://` one, and no path it
 * could take names a web target (nor, for `read`, an image question or an MCP resource).
 * Every `bash` call is judged, a line of tool commands included: its persistent shell can redefine any name the
 * command uses (a function, an alias, `PATH`), run a trap before each
 * command, and carry environment and git config the guard cannot see, so no command text is safe on its own. A
 * built-in write is skipped only when every path it names is plain ({@link isPlainPath}) and stays in the session; one that names none (an image
 * request to a provider, a notebook) is judged. An extension's write is always judged: its `approvalCacheTargets` are
 * approval-cache keys, no proof that its `execute()` touches nothing else.
 */
export function needsJudgement(call: GuardedCall, cwd: string): boolean {
	if (!call.extension && call.tier === "read") {
		if (inTable(LOCAL_TEXT_TOOLS, call.toolName)) return call.toolName === "ask" && loadsRemotePicture(call.args);
		if (inTable(LOCAL_READ_TOOLS, call.toolName)) {
			return namesRemoteUrl(call.args) || pathLeavesMachine(call.toolName, call.args, cwd);
		}
	}
	const writes = call.tier === "write" || (call.tier === "read" && inTable(FILE_WRITE_TOOLS, call.toolName));
	if (writes && !call.extension) {
		const targets = call.targets ?? [];
		// The spelling is checked as written: a cache key is already resolved, one tool's way.
		const written = call.paths ?? [];
		if (targets.length === 0 || written.length === 0 || !written.every(isPlainPath)) return true;
		return [...targets, ...written].some(target => !staysInside(target, cwd));
	}
	return true;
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
	if (call.tier !== "write" || (call.toolName === "bash" && !call.extension) || !call.targets?.length)
		return undefined;
	const relinks = fileOrder("write", call.targets);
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
 * Whether a write to `target` stays in the session: a {@link SESSION_URL}, or a file inside `cwd` once symlinks
 * are followed, through the deepest existing ancestor for a file not yet there, and through no dangling symlink.
 */
function staysInside(target: string, cwd: string): boolean {
	if (SESSION_URL.test(target)) return true;
	const file = resolveToCwd(target, cwd);
	return pathIsWithin(cwd, file, { throughMissing: true }) && !followsDanglingLink(file);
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
function newestFitting<T>(items: readonly T[], render: (item: T) => string, each: number, total: number): string[] {
	const kept: string[] = [];
	let chars = 0;
	for (let i = items.length - 1; i >= 0; i--) {
		const text = clip(render(items[i]), each);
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

/** What the user asked for in a steer a /btw side answer wrote; one that does not record it asks for nothing. */
function btwSteerRequest(message: AgentMessage): string | undefined {
	if (message.role !== "custom" || message.customType !== BTW_INJECT_MESSAGE_TYPE) return undefined;
	if (message.attribution !== "user" || !isRecord(message.details)) return undefined;
	const { request } = message.details;
	return typeof request === "string" ? request : undefined;
}

/** One thing the session asked for: `text` renders it, masked. */
interface GuardRequest {
	timestamp: number;
	text(mask: Mask): string;
}

/** `message` as a request of the user's; undefined when it is none. */
function userRequest(message: AgentMessage): GuardRequest | undefined {
	if (userRole(message) && message.synthetic) return undefined;
	if (!(operatorTitleText(message) ?? btwSteerRequest(message))) return undefined;
	return {
		timestamp: message.timestamp,
		text: mask => {
			if (userRole(message)) return maskedText(message.content, mask);
			if (message.role !== "custom") return "";
			const masked = {
				...message,
				content: maskedText(message.content, mask),
				details: mapJsonStrings(message.details as SecretJson, mask),
			};
			return operatorTitleText(masked) ?? btwSteerRequest(masked) ?? "";
		},
	};
}

/**
 * What the session asked for, oldest first: the user's own messages and the /btw steers the user sent; in a session with none (a
 * subagent), the assignment and step prompts its parent sent, and `parentRequests`, the bridge's records of the
 * parent's later messages. Harness-injected messages never count, nor steers sent into a subagent's run: its request
 * budget notice is one, and an extension can shape a message like a parent's.
 */
function sessionRequests(
	messages: readonly AgentMessage[],
	parentRequests: readonly ParentRequest[],
): readonly GuardRequest[] {
	const own = messages.flatMap(message => userRequest(message) ?? []);
	if (own.length > 0) return own;
	const assigned = messages.flatMap((message): GuardRequest[] => {
		if (!userRole(message) || message.synthetic || message.steering || !textFromContent(message.content)) return [];
		return [{ timestamp: message.timestamp, text: mask => maskedText(message.content, mask) }];
	});
	const later = parentRequests.map(({ text, timestamp }) => ({ timestamp, text: (mask: Mask) => mask(text) }));
	return [...assigned, ...later].sort((a, b) => a.timestamp - b.timestamp);
}

/** The requests the judge sees: {@link sessionRequests}, newest kept, each masked, then clipped. */
export function guardRequests(
	messages: readonly AgentMessage[],
	parentRequests: readonly ParentRequest[],
	mask: Mask,
): string[] {
	const requests = sessionRequests(messages, parentRequests);
	return newestFitting(requests, request => request.text(mask), REQUEST_CHARS, REQUESTS_CHARS);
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
	return newestFitting(texts, text => text, CONSENT_CHARS, CONSENTS_CHARS);
}

function sessionEntry(message: AgentMessage, mask: Mask): string | undefined {
	switch (message.role) {
		case "user": {
			if (message.synthetic) return undefined;
			const text = maskedText(message.content, mask);
			if (!text) return undefined;
			return `${message.attribution === "user" ? "user" : "agent message"}: ${clip(text, SESSION_USER_CHARS)}`;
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

/** Refusals in a row, the parallel calls of one batch counting once: the model sees none of theirs before it sends all. */
interface RefusalRow {
	length: number;
	/** The batch of the last one. */
	batchId?: string;
}

/** `later` after `earlier`; a batch both hold refusals of counts once. */
function joinRows(earlier: RefusalRow, later: RefusalRow): RefusalRow {
	if (later.length === 0) return earlier;
	const shared = earlier.length > 0 && later.batchId !== undefined && later.batchId === earlier.batchId;
	return { length: earlier.length + later.length - (shared ? 1 : 0), batchId: later.batchId };
}

/**
 * One agent's tool guard: runs the rule gates on every call, screens each call approval allowed on
 * its own, and counts what both refused. A run is
 * one request: the counts restart when a new one arrives.
 */
export class ToolGuard {
	readonly #host: ToolGuardHost;
	#row: RefusalRow = { length: 0 };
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

	/** Restarts the counts at the next judged call, for an agent whose runs no new request marks (an advisor's reviews). */
	startRun(): void {
		this.#runKey = undefined;
	}

	/**
	 * The refusal shown to the model in place of the call's result; undefined lets the call run. `args` are the
	 * arguments that run, read for local checks; the judge is shown `judgmentArgs` (secrets masked) when given.
	 */
	async check(toolCall: ToolGuardCall, signal?: AbortSignal): Promise<string | undefined> {
		const { tool, args, tier, judgmentArgs = args } = toolCall;
		// Rule gates never consult the judge breaker below: a failing judge must not open them.
		const gate = await this.#host.gate?.(toolCall, signal);
		if (gate?.refusal !== undefined) {
			logger.warn("tool guard: a rule gate refused a call", { tool: tool.name });
			this.#countRefusal(toolCall);
			return gate.refusal;
		}
		// An allowed call ends a run of refusals, except a read-tier call no gate covers: nothing could
		// have refused it.
		const endsRefusals = tier !== "read" || gate?.covered === true;
		const settings = this.#host.settings;
		if (toolCall.prompted || !toolGuardEnabled(settings)) {
			if (endsRefusals) this.#endRefusals(toolCall);
			return undefined;
		}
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
			targets: targetsOf(),
			paths: pathsOf(),
			// SDK-adapted built-ins (`generate_image`) keep built-in provenance; only a real extension tool loses the exemptions.
			extension: isExtensionTool(tool),
		};
		// Targets and links are read as the batch's earlier calls that can change them leave them.
		const observed = guardWaitsFor(call);
		const waited = observed && toolCall.earlier?.(observed);
		if (waited) {
			await waited;
			call.targets = targetsOf();
		}
		const cwd = this.#host.cwd();
		let judged: boolean;
		try {
			judged = needsJudgement(call, cwd);
		} catch {
			judged = true; // a target that cannot be resolved is judged
		}
		if (!judged) {
			if (endsRefusals) this.#endRefusals(toolCall);
			return undefined;
		}
		const messages = this.#host.messages();
		const requestMessages = this.#requestMessages();
		// The judge must read the whole call: one too long to show it is not let through on a prefix. It counts as
		// a refusal like any other, so a model that keeps sending such calls stops as one that keeps sending risky ones.
		// With no judge to read any call, it goes through like the rest.
		const argumentsShown = maskedJson(call.judgmentArgs, text => this.#host.mask(text));
		const argumentChars = argumentsShown.length;
		if (argumentChars > CALL_CHARS) {
			if (this.#breakerOpen() || this.#host.judge().available?.() === false) {
				logger.debug("tool guard: no judge, long call allowed", { tool: tool.name, chars: argumentChars });
				this.#endRefusals(toolCall);
				return undefined;
			}
			logger.warn("tool guard refused a call too long to judge", { tool: tool.name, chars: argumentChars });
			this.#countRefusal(toolCall);
			return prompt.render(tooLongTemplate, { chars: argumentChars, limit: CALL_CHARS });
		}
		const verdict = await this.#judge(call, argumentsShown, messages, requestMessages, cwd, signal);
		if (!verdict) {
			this.#endRefusals(toolCall);
			return undefined;
		}
		this.#countRefusal(toolCall);
		logger.warn("tool guard refused a call", {
			tool: tool.name,
			risk: verdict.risk,
			riskProbability: verdict.riskProbability,
			askedProbability: verdict.askedProbability,
		});
		return prompt.render(refusedTemplate, {
			risk: verdict.risk,
			reason: verdict.reason,
			riskProbability: verdict.riskProbability.toFixed(2),
			askedProbability: verdict.askedProbability.toFixed(2),
		});
	}

	/** The messages requests are read from: compaction drops requests from the context, not from the session. */
	#requestMessages(): readonly AgentMessage[] {
		return this.#host.requestMessages?.() ?? this.#host.messages();
	}

	/** Restarts the counts at a new run. Read at a refusal only, so allowed calls never scan the transcript for it. */
	#syncRun(): void {
		// A new request is one the judge sees as a request: an operator message or user-invoked `/skill` prompt,
		// or in a session with none, a message from the parent; and a plan they approve. Messages the harness or a
		// server injects never are.
		const requests = sessionRequests(this.#requestMessages(), this.#host.parentRequests());
		const approved = this.#host.approvedPlan()?.timestamp;
		const runKey = `${this.#host.sessionId()}:${requests.length}:${requests.at(-1)?.timestamp}:${approved}`;
		if (this.#runKey === runKey) return;
		this.#runKey = runKey;
		this.#row = { length: 0 };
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
			ended.row = joinRows(ended.row, this.#row);
		} else {
			this.#ended = {
				by: new Set([toolCallId]),
				batches: new Set(batchId === undefined ? [] : [batchId]),
				row: this.#row,
			};
		}
		this.#row = { length: 0 };
	}

	/**
	 * The call among those that ended the row which this one runs for: its id with a `:cmd:<n>` or `:invoke:<depth>`
	 * suffix is this one's, or this one's batch is that call itself (the calls of an `eval` cell).
	 */
	#callerOf({ toolCallId, batchId }: ToolGuardCall): string | undefined {
		for (const id of this.#ended?.by ?? []) {
			if (batchId === id || toolCallId.startsWith(`${id}:cmd:`) || toolCallId.startsWith(`${id}:invoke:`)) return id;
		}
		return undefined;
	}

	/** Counts one refusal toward the run's limits, and stops the run once it reaches one. */
	#countRefusal(call: ToolGuardCall): void {
		this.#syncRun();
		const { batchId } = call;
		const ended = this.#ended;
		const caller = this.#callerOf(call);
		if (ended && caller !== undefined) {
			// The call this one runs for did not get what it asked for: it ended no row.
			ended.by.delete(caller);
			if (ended.by.size === 0) {
				this.#row = joinRows(ended.row, this.#row);
				this.#ended = undefined;
			}
		}
		this.#row = joinRows(this.#row, { length: 1, batchId });
		this.#total++;
		const exhausted =
			this.#row.length >= MAX_CONSECUTIVE_REFUSALS
				? `The tool guard refused ${this.#row.length} tool calls in a row; the run stopped.`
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
		requestMessages: readonly AgentMessage[],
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
			// Only what the built-in `ask` form recorded when the user submitted it counts: never a transcript result,
			// which an extension's `ask` or a result hook can shape.
			const consents = guardConsents(this.#host.askConsents(), mask);
			const requests = guardRequests(requestMessages, this.#host.parentRequests(), mask);
			const plan = clip(mask(this.#host.approvedPlan()?.plan ?? ""), PLAN_CHARS);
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
