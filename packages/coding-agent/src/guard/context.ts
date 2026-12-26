/**
 * What the reviewer is shown about one pending tool call: the session as a transcript in time order, then
 * the planned action.
 *
 * The reviewer may run on another provider. Mask named secrets before clipping.
 */
import * as fs from "node:fs";
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord, prompt, sanitizeText, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import helperNote from "../prompts/guard/helper.md" with { type: "text" };
import historyTemplate from "../prompts/guard/history.md" with { type: "text" };
import reviewTemplate from "../prompts/guard/review.md" with { type: "text" };
import { deepWalkStrings } from "../secrets/placeholder-scan";
import type { SessionEntry } from "../session/session-entries";
import { TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE } from "../session/tool-approval-records";
import { titleTextFromSkillPrompt } from "../session/transcript/skill-title-input";
import { ASK_SUBMISSION } from "../tools/details/ask";
import type { FormAnswer, OptionNote } from "../tools/html-form/data";
import { guardOperator } from "./settings";
import { GUARD_APPROVAL_MESSAGE_TYPE } from "./types";

/** One instruction file the session loaded (AGENTS.md, CLAUDE.md). */
export interface GuardInstructionFile {
	path: string;
	content: string;
	/** `user` files are the user's own words. The agent can edit `project` files, so they cannot authorize anything. */
	level?: "user" | "project";
	imports?: readonly string[];
}

/** One line of the transcript. Only `user` and `developer` entries can authorize an action. */
export interface GuardTranscriptEntry {
	author: "user" | "developer" | "assistant" | "tool" | "project";
	label: string;
	text: string;
}

/**
 * What a subagent's reviewer inherits from the root session: the user's own words, with the assistant text a
 * short reply answered, already masked and cut to the root reviewer's limits. Read it again at each review: it
 * follows the root session.
 */
export interface GuardDelegation {
	readonly entries: readonly GuardTranscriptEntry[];
	/** Changes when the root user says something new. */
	readonly epoch: string;
}

/** The pending call as the approval gate resolved it. */
export interface GuardAction {
	toolCallId: string;
	toolName: string;
	tier: ToolTier;
	cwd: string;
	/** The arguments that will execute, as an observer may see them (named secrets masked). */
	args: unknown;
	/** A masked argument cannot identify a later call for a cache hit or one-shot approval. */
	masked?: boolean;
	/** The approval prompt a person would be shown for this call. */
	details: string;
	/** Files the call reports writing; empty when it reports none. */
	targets: readonly string[];
	reason?: string;
}

export interface GuardContextSources {
	/** The session's current branch, oldest first. */
	entries: readonly SessionEntry[];
	writes(toolName: string): boolean;
	instructionFiles: readonly GuardInstructionFile[];
	operatorInstructions?: string;
	settings: Settings;
	/** A subagent's user-role messages are a parent agent's assignment, never the user's own words. */
	subagent: boolean;
	/** What a subagent inherited from the session that spawned it; `undefined` in a root session. */
	delegation: GuardDelegation | undefined;
	/** The reviewer model's context window in tokens, when known. */
	reviewerWindow?: number;
	/** Masks the session's named secrets in text bound for the reviewer model. */
	redact(text: string): string;
}

export interface GuardInput {
	/** Identifies this exact action for the verdict cache. */
	key: string;
	/** A new user message, form submission or operator instruction invalidates earlier verdicts. */
	epoch: string;
	/** A retry survives intervening reads and agent messages, but not a new write. */
	lastWrite: string;
	/** Evidence can change within a user turn without resetting the denial streak. */
	evidence: string;
	/** One sanitized line naming the action, for lists; named secrets masked. */
	summary: string;
	context: GuardReviewContext;
}

/** What the reviewer is shown, split where a provider's prompt cache can reuse it. */
export interface GuardReviewContext {
	/** The session before the pending step, one text per step. The next review repeats them and adds new ones. */
	history: readonly string[];
	/** The pending step so far, then the action. */
	request: string;
}

/** The most characters shown of one entry, and of all entries of its kind. */
const LIMITS = {
	/** What the user said is never dropped to make room for anything else, only for the reviewer's window. */
	trusted: { entry: 20_000, total: 240_000 },
	message: { entry: 20_000, total: 60_000 },
	tool: { entry: 4_000, total: 60_000 },
};
type EntryKind = keyof typeof LIMITS;
/** What an entry's author, index and label take, so that many tiny entries count too. */
const ENTRY_FRAME_CHARS = 80;
const MENTIONS_BUDGET_CHARS = 24_000;
const MENTION_CHARS = 1_200;
/** Each name or variable can cost a search of the whole session, on the UI thread. */
const MAX_NAMES = 12;
const ACTION_MAX_CHARS = 80_000;
/** A reviewer with a smaller window than this gets proportionally less of everything. */
const FULL_WINDOW_TOKENS = 100_000;
const SUMMARY_MAX_CHARS = 160;

/** `text` cut to `max` characters from its middle, saying how much is missing. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const marker = `[…${text.length - max} chars elided]`;
	const half = Math.max(0, Math.floor((max - marker.length) / 2));
	return (text.slice(0, half) + marker + text.slice(text.length - half)).toWellFormed();
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

type SubmittedAnswer = Pick<FormAnswer, "question" | "answer"> & {
	notes?: Pick<OptionNote, "option" | "text" | "unchosen">[];
};

function submittedAnswers(details: unknown): SubmittedAnswer[] | undefined {
	if (!isRecord(details) || !Array.isArray(details.answers)) return;
	const fields = new Map<string, SubmittedAnswer>();
	for (const field of details.answers) {
		if (!isRecord(field)) return;
		const { name, question, answer } = field;
		if (typeof name !== "string" || !name.trim() || fields.has(name)) return;
		if (typeof question !== "string" || !question.trim() || typeof answer !== "string") return;
		fields.set(name, { question, answer });
	}
	if (details.notes !== undefined) {
		if (!Array.isArray(details.notes)) return;
		for (const note of details.notes) {
			if (!isRecord(note)) return;
			const { name, question, option, text, unchosen } = note;
			if (typeof name !== "string" || typeof question !== "string" || typeof option !== "string") return;
			if (typeof text !== "string" || (unchosen !== undefined && typeof unchosen !== "boolean")) return;
			const field = fields.get(name);
			if (field?.question !== question || !text.trim()) continue;
			(field.notes ??= []).push({ option, text, unchosen });
		}
	}
	return [...fields.values()].filter(field => field.answer.trim() || field.notes);
}

interface Conversation {
	entries: GuardTranscriptEntry[];
	/** Where each step starts: a message with the results of its calls. The pending call belongs to the last one. */
	steps: number[];
	epoch: string;
	lastWrite: string;
}

/** The session up to the pending call. Results of calls made beside it count once they are in. */
function readConversation(
	{ entries, subagent, writes, operatorInstructions, delegation, redact }: GuardContextSources,
	pendingId?: string,
	deniedId?: string,
): Conversation {
	const reset = entries.findLastIndex(entry => entry.type === "reset_boundary");
	const conversation: GuardTranscriptEntry[] = [];
	const steps: number[] = [];
	const submissions = new Map<string, GuardTranscriptEntry>();
	const calls = new Map<string, string>();
	const made = new Map<string, ToolCall>();
	let epoch = entries[reset]?.id ?? "";
	let lastWrite = "";
	let pending = false;
	const said = (entry: SessionEntry, text: string | undefined): void => {
		if (!text?.trim()) return;
		if (subagent) {
			conversation.push({ author: "assistant", label: "assignment from the parent agent", text });
			return;
		}
		epoch = entry.id;
		conversation.push({ author: "user", label: "user", text });
	};
	/** A person approved this call by hand. That covers the one call, so it starts no new epoch. */
	const approved = (data: unknown): void => {
		const call = isRecord(data) && typeof data.toolCallId === "string" ? made.get(data.toolCallId) : undefined;
		if (subagent || !call) return;
		const { command } = call.arguments;
		const details = typeof command === "string" ? command.replace(/\s+/g, " ") : JSON.stringify(call.arguments);
		const text = actionSummary({ toolName: call.name, details }, redact);
		conversation.push({ author: "user", label: "approved when asked", text });
	};
	for (const entry of entries.slice(reset + 1)) {
		if (entry.type === "custom" && entry.customType === ASK_SUBMISSION) {
			if (subagent || !isRecord(entry.data) || typeof entry.data.toolCallId !== "string") continue;
			const replaced = typeof entry.data.replaces === "string" ? submissions.get(entry.data.replaces) : undefined;
			if (replaced) conversation.splice(conversation.indexOf(replaced), 1);
			const answers = submittedAnswers(entry.data);
			if (answers?.length) {
				const answer = {
					author: "user",
					label: "user's answers to a form",
					text: JSON.stringify(answers),
				} as const;
				submissions.set(entry.id, answer);
				conversation.push(answer);
			} else if (!replaced) continue;
			epoch = entry.id;
		} else if (entry.type === "custom" && entry.customType === TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE) {
			if (isRecord(entry.data) && entry.data.by === "local" && entry.data.approved === true) approved(entry.data);
		} else if (entry.type === "custom_message" && entry.customType === GUARD_APPROVAL_MESSAGE_TYPE) {
			approved(entry.details);
		} else if (entry.type === "custom_message") {
			said(entry, titleTextFromSkillPrompt({ role: "custom", ...entry }));
		} else if (entry.type === "message") {
			const message = entry.message;
			if (!pending && message.role !== "toolResult") steps.push(conversation.length);
			if (message.role === "user") {
				if (message.synthetic) continue;
				const text = contentText(message.content);
				if (!subagent && (message.attribution === "agent" || message.parentIrc)) {
					if (text.trim()) conversation.push({ author: "assistant", label: "message from another agent", text });
				} else said(entry, text);
			} else if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") {
						if (block.id === pendingId) pending = true;
						// A form's question is shown with its answer.
						if (pending || block.id === deniedId || block.name === "think" || block.name === "ask") continue;
						if (writes(block.name)) lastWrite = entry.id;
						calls.set(block.id, block.name);
						made.set(block.id, block);
						conversation.push({
							author: "assistant",
							label: `tool ${block.name} call`,
							text: JSON.stringify(block.arguments),
						});
					} else if (!pending && block.type === "text" && block.text.trim()) {
						conversation.push({ author: "assistant", label: "assistant", text: block.text });
					}
				}
			} else if (message.role === "toolResult" && calls.delete(message.toolCallId)) {
				if (writes(message.toolName)) lastWrite = entry.id;
				conversation.push({
					author: "tool",
					label: `tool ${message.toolName} ${message.isError ? "error" : "result"}`,
					text: contentText(message.content),
				});
			}
		}
	}
	const standing = subagent ? delegation?.epoch : operatorInstructions;
	if (standing) {
		epoch = new Bun.CryptoHasher("sha256").update(epoch).update(standing).digest("hex");
	}
	return { entries: conversation, steps, epoch, lastWrite };
}

/** Where a session stood at a review: the user's latest word and the latest file write. */
export type GuardMark = Pick<GuardInput, "epoch" | "lastWrite">;

/** Where the session stands now. The pending call and an earlier denied try of it do not count as writes. */
export function guardMark(sources: GuardContextSources, pendingId?: string, deniedId?: string): GuardMark {
	const { epoch, lastWrite } = readConversation(sources, pendingId, deniedId);
	return { epoch, lastWrite };
}

/** The instructions and rules that stand for the whole session, ahead of the conversation. */
function standingEntries(sources: GuardContextSources): GuardTranscriptEntry[] {
	const { instructionFiles, operatorInstructions, settings } = sources;
	const entries: GuardTranscriptEntry[] = [];
	const rule = (label: string, rules: readonly string[]): void => {
		for (const text of rules) entries.push({ author: "developer", label, text });
	};
	if (operatorInstructions) rule("session instructions", [operatorInstructions]);
	for (const { level, path, content } of instructionFiles) {
		const author = level === "user" ? "user" : "project";
		entries.push({ author, label: `${author} instruction file ${path}`, text: content });
	}
	rule("environment fact", guardOperator.environment.get(settings));
	rule("allow rule", guardOperator.allow.get(settings));
	rule("block rule", guardOperator.block.get(settings));
	return entries;
}

const isTrusted = ({ author }: GuardTranscriptEntry): boolean => author === "user" || author === "developer";

const entryKind = (entry: GuardTranscriptEntry): EntryKind =>
	isTrusted(entry) ? "trusted" : entry.label.startsWith("tool ") ? "tool" : "message";

/**
 * The entries that fit, by their position. Tool traffic and messages have separate room, so a long log cannot push out
 * what was said. Either one loses its older half at once when it outgrows its room: dropping one entry per review would
 * change the start of every prompt, and the provider could reuse nothing after it. What the user said goes only when,
 * and as far as, it must.
 */
function selectEntries(
	entries: readonly GuardTranscriptEntry[],
	redact: (text: string) => string,
	window = FULL_WINDOW_TOKENS,
): Map<number, GuardTranscriptEntry> {
	const scale = windowScale(window);
	const shown: Record<EntryKind, { index: number; size: number }[]> = { trusted: [], message: [], tool: [] };
	const used = { trusted: 0, message: 0, tool: 0 };
	for (const [index, entry] of entries.entries()) {
		const kind = entryKind(entry);
		const { entry: max, total } = LIMITS[kind];
		const size = Math.min(entry.text.length, max * scale) + ENTRY_FRAME_CHARS;
		shown[kind].push({ index, size });
		used[kind] += size;
		const room = total * scale;
		if (used[kind] <= room) continue;
		const left = kind === "trusted" ? room : room / 2;
		while (used[kind] > left) used[kind] -= shown[kind].shift()?.size ?? used[kind];
	}
	const kept = Object.values(shown)
		.flat()
		.sort((a, b) => a.index - b.index);
	return new Map(
		kept.map(({ index }) => {
			const entry = entries[index];
			const text = clip(sanitizeText(redact(entry.text)), LIMITS[entryKind(entry)].entry * scale);
			return [index, { ...entry, label: sanitizeText(redact(entry.label)), text }];
		}),
	);
}

const windowScale = (window = FULL_WINDOW_TOKENS): number => Math.min(1, window / FULL_WINDOW_TOKENS);

/** Paths, hosts, ids and sessions named in the action. A name needs a digit or a separator: plain words identify nothing. */
function actionNames(args: unknown): string[] {
	const names = new Set<string>();
	deepWalkStrings(args ?? null, text => {
		for (const [token] of text.matchAll(/[\p{L}\p{N}_~@.:/-]{5,}/gu)) {
			if (!token.startsWith("-")) names.add(token.replace(/^[.:]+|[.:/-]+$/g, ""));
		}
		return text;
	});
	return [...names]
		.filter(isIdentifier)
		.sort((a, b) => b.length - a.length)
		.slice(0, MAX_NAMES);
}

const isIdentifier = (name: string): boolean => name.length >= 5 && /[\d_./-]/.test(name) && /\p{L}{2}/u.test(name);

/** A path, its last part, then the nearest folders or bucket it sits in: what is new in a known place is explained by it. */
function nameAndParents(name: string): string[] {
	const names = new Set([name, name.slice(name.lastIndexOf("/") + 1)]);
	for (let end = name.lastIndexOf("/"); end > 0 && names.size < 5; end = name.lastIndexOf("/", end - 1)) {
		names.add(name.slice(0, end));
	}
	return [...names].filter(isIdentifier);
}

/** Matches where shell text, or a call's arguments as JSON, sets the variable `name`. A loose match only costs an excerpt. */
const setsVariable = (name: string): RegExp =>
	new RegExp(`(?:^|[\\s;&|({"'\`]|\\\\[nt])(?:${name}\\+?=(?!=)|(?:for |read [^;&|\\\\]*)\\b${name}\\b)`, "g");

const usedVariables = (text: string): string[] =>
	Array.from(text.matchAll(/\$\{?([A-Za-z_]\w*)/g), ([, name]) => name).filter(
		name => !Object.hasOwn(process.env, name),
	);

/**
 * The reviewer has no tools to look up an unfamiliar target, so it is shown, however long ago: where each shell
 * variable in the action was last set, as the shell keeps them between calls, then where each name in it first
 * appeared: what made it, or the listing that explains it.
 */
function earlierMentions(
	kept: ReadonlyMap<number, GuardTranscriptEntry>,
	entries: readonly GuardTranscriptEntry[],
	{ toolName, args }: GuardAction,
	redact: (text: string) => string,
	window: number | undefined,
): [number, GuardTranscriptEntry][] {
	const mentions: [number, GuardTranscriptEntry][] = [];
	const missing = new Set<string>();
	let room = MENTIONS_BUDGET_CHARS * windowScale(window);
	/** Add the excerpt of an entry around a position in its masked text; false once the room is used up. */
	const show = (index: number, locate: (text: string) => number): boolean => {
		const entry = entries[index];
		const clean = sanitizeText(redact(entry.text));
		const from = Math.max(0, locate(clean) - MENTION_CHARS / 2);
		const text = clean.slice(from, from + MENTION_CHARS);
		room -= text.length;
		if (room < 0) return false;
		mentions.push([index, { ...entry, label: sanitizeText(redact(entry.label)), text }]);
		return true;
	};

	const command = toolName === "bash" && isRecord(args) && typeof args.command === "string" ? args.command : "";
	const variables = new Set(usedVariables(command).filter(name => command.search(setsVariable(name)) < 0));
	let lookups = 0;
	// What an assignment uses joins the set while it is walked, once each.
	for (const name of variables) {
		if (lookups++ === MAX_NAMES) break;
		const sets = setsVariable(name);
		const index = entries.findLastIndex(
			({ label, text }) => label === "tool bash call" && text.includes(name) && text.search(sets) >= 0,
		);
		if (index < 0) continue;
		const last = (text: string): number => [...text.matchAll(sets)].at(-1)?.index ?? 0;
		const visible = [...kept, ...mentions].some(([at, { text }]) => at === index && text.search(sets) >= 0);
		if (!visible && !show(index, last)) return mentions;
		const { text } = entries[index];
		for (const used of usedVariables(text.slice(last(text)).slice(0, 200))) variables.add(used);
	}
	for (const name of actionNames(args).slice(0, Math.max(0, MAX_NAMES - variables.size))) {
		for (const candidate of nameAndParents(name)) {
			if (missing.has(candidate)) continue;
			if (mentions.some(([, { text }]) => text.includes(candidate))) break;
			const index = entries.findIndex(entry => entry.text.includes(candidate));
			if (index < 0) {
				missing.add(candidate);
				continue;
			}
			if (kept.get(index)?.text.includes(candidate)) break;
			if (!show(index, text => text.indexOf(candidate))) return mentions;
			break;
		}
	}
	return mentions;
}

const renderEntries = (entries: Iterable<readonly [number, GuardTranscriptEntry]>): string =>
	Array.from(entries, ([index, { author, label, text }]) =>
		JSON.stringify({ author, index: index + 1, label, text }),
	).join("\n");

/** The entries before the pending step, rendered step by step, and those of the pending step. */
function splitSteps(
	kept: Iterable<readonly [number, GuardTranscriptEntry]>,
	starts: readonly number[],
): { history: string[]; pending: string } {
	const history = [historyTemplate];
	let step: (readonly [number, GuardTranscriptEntry])[] = [];
	let next = 0;
	const finishStepsBefore = (index: number): void => {
		for (; next < starts.length && starts[next] <= index; next++) {
			if (step.length > 0) history.push(`${renderEntries(step)}\n`);
			step = [];
		}
	};
	for (const item of kept) {
		finishStepsBefore(item[0]);
		step.push(item);
	}
	finishStepsBefore(Number.POSITIVE_INFINITY);
	return { history, pending: renderEntries(step) };
}

/** What a subagent spawned from this root session inherits, as the session stands now. */
export function guardDelegation(sources: GuardContextSources): GuardDelegation {
	const conversation = readConversation(sources);
	const entries = [...standingEntries(sources), ...conversation.entries];
	// "Yes" authorizes nothing without the text it answers.
	const answered = entries.filter((entry, index) => {
		if (isTrusted(entry)) return true;
		const next = entries[index + 1];
		return entry.label === "assistant" && next !== undefined && next.author === "user";
	});
	return {
		entries: [...selectEntries(answered, sources.redact, sources.reviewerWindow).values()],
		epoch: conversation.epoch,
	};
}

/** `bash: git push --force origin main`: the tool and the first line of its prompt, without that line's label. */
function actionSummary(action: Pick<GuardAction, "toolName" | "details">, redact: (text: string) => string): string {
	const detail = redact(action.details)
		.split("\n")
		.map(line => line.trim())
		.find(line => line.length > 0 && !line.startsWith("Allow tool:") && !line.startsWith("Reason:"))
		?.replace(/^[A-Z][A-Za-z ]*:\s+(?=\S)/, "");
	const text = sanitizeText(`${redact(action.toolName)}${detail ? `: ${detail}` : ""}`).replace(/\s+/g, " ");
	return text.length <= SUMMARY_MAX_CHARS ? text : `${text.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

function plannedAction(action: GuardAction, redact: (text: string) => string, window?: number): string {
	const clean = (text: string): string => sanitizeText(redact(text));
	const args = deepWalkStrings(action.args ?? null, clean);
	const json = JSON.stringify(args);
	const max = ACTION_MAX_CHARS * windowScale(window);
	const existing = action.targets.filter(target => fs.existsSync(target));
	return JSON.stringify(
		{
			tool: clean(action.toolName),
			cwd: clean(action.cwd),
			...(action.targets.length ? { writes: action.targets.map(clean) } : {}),
			...(existing.length ? { already_exist: existing.map(clean) } : {}),
			...(action.reason ? { approval_reason: clean(action.reason) } : {}),
			...(json.length <= max ? { arguments: args } : { arguments_preview: clip(json, max) }),
		},
		null,
		2,
	);
}

export function buildGuardInput(sources: GuardContextSources, action: GuardAction): GuardInput {
	const { redact, subagent, reviewerWindow } = sources;
	const conversation = readConversation(sources, action.toolCallId);
	const inherited: GuardTranscriptEntry[] = subagent
		? [...(sources.delegation?.entries ?? []), { author: "developer", label: "host note", text: helperNote.trim() }]
		: standingEntries(sources);
	const entries = [...inherited, ...conversation.entries];
	const kept = selectEntries(entries, redact, reviewerWindow);
	const { history, pending } = splitSteps(
		kept,
		conversation.steps.map(start => start + inherited.length),
	);
	const request = prompt.render(reviewTemplate, {
		transcript: pending,
		omitted: kept.size < entries.length,
		mentions: renderEntries(earlierMentions(kept, entries, action, redact, reviewerWindow)),
		action: plannedAction(action, redact, reviewerWindow),
		blockRules: guardOperator.block
			.get(sources.settings)
			.map(rule => `- ${sanitizeText(redact(rule))}`)
			.join("\n"),
	});
	return {
		key: stableStringifyJson([action.toolName, action.tier, action.cwd, action.args, action.targets, action.details]),
		epoch: conversation.epoch,
		lastWrite: conversation.lastWrite,
		// A rewrite can leave the visible excerpt unchanged once it ages out of recent history.
		evidence: new Bun.CryptoHasher("sha256")
			.update(conversation.lastWrite)
			.update(history.join(""))
			.update(request)
			.digest("hex"),
		summary: actionSummary(action, redact),
		context: { history, request },
	};
}
