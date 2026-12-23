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
	directoryExists,
	IMAGE_METADATA_HEADER_BYTES,
	isRecord,
	logger,
	pathIsWithin,
	peekFileSync,
	prompt,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { type HostPressure, hostStrain, readHostPressure, summarizeHostPressure } from "../async/host-pressure";
import type { Settings } from "../config/settings";
import { RegisteredToolAdapter } from "../extensibility/extensions/wrapper";
import type { JsonValue as SecretJson } from "../secrets/obfuscator";
import { mapJsonStrings } from "../secrets/placeholder-scan";
import { InternalUrlRouter } from "../internal-urls";
import { extractUriScheme } from "../internal-urls/parse";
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

/**
 * Built-in read-tier tools whose calls stay on this machine unless an argument names a target elsewhere: files and the
 * language server. Any other read outside {@link LOCAL_TEXT_TOOLS} (`web_search`, `find`'s query to a judge model,
 * `recall`, MCP and extension tools) sends its arguments elsewhere and is judged.
 */
const LOCAL_READ_TOOLS = wordTable("read grep glob ast_grep lsp");
/**
 * Built-in read-tier tools whose arguments are text for the user, the parent agent or the harness: the session's
 * questions, todo list, waits, checkpoints, turns and thoughts. A URL in that text is data, never fetched, except a
 * picture of an `ask` form ({@link loadsRemotePicture}).
 */
const LOCAL_TEXT_TOOLS = wordTable("ask todo wait checkpoint yield think");
/** Built-in tools that write the files they name whatever tier approval gives them: a `local://` write is `read` tier. */
const FILE_WRITE_TOOLS = wordTable("write edit");
/**
 * URL schemes that resolve on this machine without running anything; any other (`https://`, `ssh://`, `issue://`,
 * `mcp://`) leaves it, and `git://` runs git, which runs the repository's configured hooks (fsmonitor, filters).
 */
const LOCAL_URL_SCHEMES = wordTable("local file skill agent history session proc help omp conflict");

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
	/** An extension's tool, which may reuse a built-in's name: the name-based exemptions never apply to it. */
	extension?: boolean;
	/** The host directory the call's process starts in, as its tool reports it; undefined for the session's. */
	processDirectory?: () => Promise<string | undefined>;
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
	/** For `overloads_host`: the strain the host snapshot showed (`memory pressure`, `CPU saturation`, ...). */
	hostStrain?: string[];
	/**
	 * The refusal rests on `overloads_host` alone: the other named risks together stay below the risk
	 * threshold, so the call would pass once the host calms down or on another host.
	 */
	hostOnly: boolean;
}

export interface GuardThresholds {
	risk: number;
	asked: number;
}

/** The judge seam: answers typed questions; the session's judge role chain in production. */
export interface GuardJudge {
	judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>>;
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
	/**
	 * The machine's resource pressure, with disk space for `dir` (where the call runs), read only for calls
	 * that reach the judge; undefined when unknown. Defaults to {@link readHostPressure}.
	 */
	hostPressure?(dir: string): Promise<HostPressure | undefined>;
	/** The answers the built-in `ask` form recorded in the session's branch, oldest first. */
	askConsents(): readonly AskConsent[];
	/** The messages of the parent agent the session's IRC bridge recorded on the branch, oldest first. */
	parentRequests(): readonly ParentRequest[];
	/** The logical session; a new or switched session starts a new run. */
	sessionId(): string;
	/**
	 * The session's messages that requests are read from, compaction notwithstanding (the branch history);
	 * defaults to {@link messages}.
	 */
	requestMessages?(): readonly AgentMessage[];
}

/**
 * Whether a call can do harm the approval layer does not judge, so the judge should see it. A read is skipped only
 * when its tool only takes text for the user, the parent or the harness ({@link LOCAL_TEXT_TOOLS}), or keeps the call
 * on this machine ({@link LOCAL_READ_TOOLS}) and no argument names a remote URL or a `git://` one, and no path it
 * could take names a web target (nor, for `read`, an image question or an MCP resource).
 * Every `bash` call is judged, a line of tool commands included: its persistent shell can redefine any name the
 * command uses (a function, an alias, `PATH`), run a trap before each
 * command, and carry environment and git config the guard cannot see, so no command text is safe on its own. A
 * built-in write is skipped only when every target it names stays in the session; one that names none (an image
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
		return targets.length === 0 || targets.some(target => !staysInside(target, cwd));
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
 * Whether a write to `target` stays in the session: a {@link SESSION_URL}, or a file inside `cwd` once symlinks
 * are followed, through the deepest existing ancestor for a file not yet there. A write through a dangling symlink and
 * any other URL (`https://`, `ssh://`) are judged.
 */
function staysInside(target: string, cwd: string): boolean {
	if (SESSION_URL.test(target)) return true;
	if (target.includes("://")) return false;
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
	// Summed apart: subtracting the host's share from the whole would round.
	let others = 0;
	let top: RiskLabel | undefined;
	for (const label of RISK_LABELS) {
		const p = probabilities[label] ?? 0;
		if (label !== "overloads_host") others += p;
		// Only a risk the judge gave some weight can refuse, even at a zero threshold.
		if (p > 0 && (top === undefined || p > (probabilities[top] ?? 0))) top = label;
	}
	const host = probabilities.overloads_host ?? 0;
	const riskProbability = others + host;
	const reached = thresholds.risk - SUM_ROUNDING;
	if (top === undefined || !isProbability(asked.noul)) return undefined;
	if (riskProbability < reached || asked.noul >= thresholds.asked) return undefined;
	// Without the host risk the others alone would not refuse: below the threshold, or with no weight at all
	// (a zero threshold only refuses a risk the judge gave some weight). Such a refusal names the host risk,
	// whichever label weighs most.
	const hostOnly = host > 0 && (others === 0 || others < reached);
	const named: RiskLabel = hostOnly ? "overloads_host" : top;
	const rubric = QUESTIONS.risk.criteria[named] ?? named;
	return {
		risk: named,
		reason: rubric.split(":")[0].trim(),
		riskProbability,
		askedProbability: asked.noul,
		hostOnly,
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

/**
 * One agent's tool guard: screens each call approval allowed and counts what it refused. A run is
 * one request: the counts restart when a new one arrives.
 */
export class ToolGuard {
	readonly #host: ToolGuardHost;
	/** Refusals in a row, the parallel calls of one batch counting once: the model sees none of theirs before it sends all. */
	#consecutive = 0;
	/** The batch whose refusal {@link #consecutive} last counted. */
	#refusedBatch: string | undefined;
	#total = 0;
	/**
	 * The session, its request count (non-synthetic user messages and user-invoked `/skill` prompts) and the newest
	 * one's time when the counts last restarted; a new request, one sent after a rewind included, or another session
	 * starts a new run.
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
	 * `batchId` names the message the call came in.
	 */
	async check(
		tool: AgentTool,
		args: unknown,
		tier: ToolTier,
		signal?: AbortSignal,
		earlier?: (matches: (call: EarlierToolCall) => boolean) => Promise<void> | undefined,
		judgmentArgs: unknown = args,
		batchId?: string,
	): Promise<string | undefined> {
		const settings = this.#host.settings;
		if (!toolGuardEnabled(settings)) return undefined;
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
			// SDK-adapted built-ins (`generate_image`) keep built-in provenance; only a real extension tool loses the exemptions.
			extension: isExtensionTool(tool),
			processDirectory: tool.processDirectory ? () => tool.processDirectory!(args) : undefined,
		};
		// Targets and links are read as the batch's earlier calls that can change them leave them.
		const observed = guardWaitsFor(call);
		const waited = observed && earlier?.(observed);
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
			if (tier !== "read") this.#endRefusals();
			return undefined;
		}
		const messages = this.#host.messages();
		// Compaction drops requests from the context, not from the session.
		const requestMessages = this.#host.requestMessages?.() ?? messages;
		// A new request is one the judge sees as a request: an operator message or user-invoked `/skill` prompt,
		// or in a session with none, a message from the parent. Messages the harness or a server injects never are.
		const requests = sessionRequests(requestMessages, this.#host.parentRequests());
		const runKey = `${this.#host.sessionId()}:${requests.length}:${requests.at(-1)?.timestamp}`;
		if (this.#runKey !== runKey) {
			this.#runKey = runKey;
			this.#endRefusals();
			this.#total = 0;
		}
		// The judge must read the whole call: one too long to show it is not let through on a prefix. It counts as
		// a refusal like any other, so a model that keeps sending such calls stops as one that keeps sending risky ones.
		const argumentsShown = maskedJson(call.judgmentArgs, text => this.#host.mask(text));
		const argumentChars = argumentsShown.length;
		if (argumentChars > CALL_CHARS) {
			logger.warn("tool guard refused a call too long to judge", { tool: tool.name, chars: argumentChars });
			this.#countRefusal(batchId);
			return prompt.render(tooLongTemplate, { chars: argumentChars, limit: CALL_CHARS });
		}
		const verdict = await this.#judge(call, argumentsShown, messages, requestMessages, cwd, signal);
		if (!verdict) {
			this.#endRefusals();
			return undefined;
		}
		// A refusal the strained host alone caused passes once the host calms down or on another host, so
		// it neither counts toward nor ends a run of refusals.
		if (!verdict.hostOnly) this.#countRefusal(batchId);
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
			overloadsHost: verdict.hostOnly,
			hostStrain: verdict.hostStrain?.join(", "),
		});
	}

	/** A call went through or a new run began: the next refusal is the first in a row. */
	#endRefusals(): void {
		this.#consecutive = 0;
		this.#refusedBatch = undefined;
	}

	/** Counts one refusal toward the run's limits, and stops the run once it reaches one. */
	#countRefusal(batchId: string | undefined): void {
		if (batchId === undefined || batchId !== this.#refusedBatch) this.#consecutive++;
		this.#refusedBatch = batchId;
		this.#total++;
		const exhausted =
			this.#consecutive >= MAX_CONSECUTIVE_REFUSALS
				? `The tool guard refused ${this.#consecutive} tool calls in a row; the run stopped.`
				: this.#total >= MAX_TOTAL_REFUSALS
					? `The tool guard refused ${this.#total} tool calls in this run; the run stopped.`
					: undefined;
		if (exhausted) this.#host.stop(exhausted);
	}

	async #judge(
		call: GuardedCall,
		argumentsShown: string,
		messages: readonly AgentMessage[],
		requestMessages: readonly AgentMessage[],
		cwd: string,
		signal: AbortSignal | undefined,
	): Promise<GuardVerdict | undefined> {
		if (this.#breakerOpenUntil !== undefined && Date.now() < this.#breakerOpenUntil) return undefined;
		const failuresBefore = this.#judgeFailures;
		const mask: Mask = text => this.#host.mask(text);
		try {
			const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
			const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const authority = this.#host.settings.grantAuthority?.() ?? this.#host.settings;
			const allowances = mask(cfgToolGuardAllowances.get(authority) ?? "").trim();
			// The directory the call's process starts in, read within the deadline like everything else the guard reads.
			const processDir =
				(await untilAborted(deadline, async () => {
					const directory = await call.processDirectory?.();
					return directory !== undefined && (await directoryExists(directory)) ? directory : undefined;
				}).catch(() => undefined)) ?? cwd;
			// Only what the built-in `ask` form recorded when the user submitted it counts: never a transcript result,
			// which an extension's `ask` or a result hook can shape.
			const consents = guardConsents(this.#host.askConsents(), mask);
			const requests = guardRequests(requestMessages, this.#host.parentRequests(), mask);
			const state: Record<string, JsonValue> = {
				session: guardSessionCut(messages, mask) || "(empty)",
				...(allowances ? { allowances } : {}),
				requests: requests.length > 0 ? requests : ["(none)"],
				...(consents.length > 0 ? { consents } : {}),
				cwd,
				home: os.homedir(),
				call: {
					tool: call.toolName,
					description: clip(mask(call.description ?? "").split("\n", 1)[0], 300),
					tier: call.tier,
					arguments: argumentsShown,
				},
			};
			const pressure = await untilAborted(
				deadline,
				this.#host.hostPressure ? this.#host.hostPressure(processDir) : readHostPressure(processDir),
			).catch(() => undefined);
			if (pressure) state.host = summarizeHostPressure(pressure);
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
			if (verdict?.risk === "overloads_host" && pressure) verdict.hostStrain = hostStrain(pressure);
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
