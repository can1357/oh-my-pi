/**
 * What the reviewer is shown about one pending tool call: the session as a transcript in time order, then
 * the planned action.
 *
 * The reviewer may run on another provider. Mask named secrets before clipping.
 */
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import type { MessageAttribution, ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord, prompt, sanitizeText, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import helperNote from "../prompts/guard/helper.md" with { type: "text" };
import historyTemplate from "../prompts/guard/history.md" with { type: "text" };
import reviewTemplate from "../prompts/guard/review.md" with { type: "text" };
import { deepWalkStrings } from "../secrets/placeholder-scan";
import { readColdTransiently } from "../session/cold-store";
import type { SessionEntry } from "../session/session-entries";
import { TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE } from "../session/tool-approval-records";
import { titleTextFromSkillPrompt } from "../session/transcript/skill-title-input";
import { ASK_SUBMISSION } from "../tools/details/ask";
import type { FormAnswer, OptionNote } from "../tools/html-form/data";
import { drainWork, WORK_SLICE_MS } from "../utils/sliced-work";
import { guardOperator } from "./settings";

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
	/** When it was recorded, or for a question when it was answered; absent when it stands for the whole session. */
	at?: string;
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
	/** Calls that failed or were refused, though the session may not hold their results yet. */
	failed?: readonly string[];
	instructionFiles: readonly GuardInstructionFile[];
	operatorInstructions?: string;
	settings: Settings;
	/** A subagent's user-role messages are its parent's, unless marked as typed by a person. */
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
	/** A verdict still holds after reads and agent messages that arrive during the review, but not after a write. */
	lastWrite: string;
	/** Evidence can change within a user turn without resetting the denial streak. */
	evidence: string;
	/** How many of the branch's entries this was built from. */
	entriesRead: number;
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

let lastRead: Promise<void> = Promise.resolve();

/**
 * Runs `work` in short slices, so that the UI keeps up while it reads a long session. Parallel reviews take turns, or
 * their slices would add up. History that a compaction moved to disk is not brought back into memory.
 */
export async function readInSlices<T>(work: Iterator<void, T>): Promise<T> {
	const turn = lastRead;
	const { promise, resolve } = Promise.withResolvers<void>();
	lastRead = promise;
	await turn;
	try {
		for (;;) {
			const end = performance.now() + WORK_SLICE_MS;
			const step = readColdTransiently(() => {
				let next = work.next();
				while (!next.done && performance.now() < end) next = work.next();
				return next;
			});
			if (step.done) return step.value;
			await setImmediate();
		}
	} finally {
		resolve();
	}
}

/** Whether `entry` is the host's bookkeeping, such as a bill or a tool's start, which no reviewer is shown. */
export const isBookkeeping = (entry: SessionEntry): boolean =>
	entry.type === "model_usage" ||
	(entry.type === "custom" &&
		entry.customType !== ASK_SUBMISSION &&
		entry.customType !== TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE);

/** What `branch` gained since `last` was the last of its `read` entries, or `undefined` when it is another branch. */
export function entriesSince(
	last: SessionEntry | undefined,
	read: number,
	branch: readonly SessionEntry[],
): readonly SessionEntry[] | undefined {
	// An entry never changes its parent, so the same one in the same place has the same history.
	return branch[read - 1] === last ? branch.slice(read) : undefined;
}

/**
 * The session up to the pending call. Results of calls made beside it count once they are in. Tool traffic is most of a
 * long session, and only a reviewer's prompt needs its text, so that is produced when asked for, each time.
 */
function* readConversation(sources: GuardContextSources, pendingId?: string): Generator<void, Conversation> {
	const { entries, subagent, writes, failed, redact } = sources;
	const reset = entries.findLastIndex(entry => entry.type === "reset_boundary");
	const conversation: GuardTranscriptEntry[] = [];
	const steps: number[] = [];
	const submissions = new Map<string, GuardTranscriptEntry>();
	const calls = new Map<string, string>();
	const made = new Map<string, ToolCall>();
	let epoch = entries[reset]?.id ?? "";
	let lastWrite = "";
	let pending = false;
	let at: string | undefined;
	const add = (entry: GuardTranscriptEntry): void => {
		entry.at = at;
		conversation.push(entry);
	};
	const said = (entry: SessionEntry, text: string | undefined, attribution: MessageAttribution | undefined): void => {
		if (!text?.trim()) return;
		// A person can type to a subagent too. What its parent sends is marked as an agent's.
		if (subagent && attribution !== "user") {
			add({ author: "assistant", label: "assignment from the parent agent", text });
			return;
		}
		epoch = entry.id;
		add({ author: "user", label: "user", text });
	};
	/** A person approved this call by hand. That covers the one call, so it starts no new epoch. */
	const approved = (data: unknown): void => {
		const call = isRecord(data) && typeof data.toolCallId === "string" ? made.get(data.toolCallId) : undefined;
		if (subagent || !call) return;
		const { command } = call.arguments;
		const details = typeof command === "string" ? command.replace(/\s+/g, " ") : JSON.stringify(call.arguments);
		const text = actionSummary({ toolName: call.name, details }, redact);
		add({ author: "user", label: "approved when asked", text });
	};
	// The session can grow while this is paused.
	for (const entry of entries.slice(reset + 1)) {
		yield;
		at = entry.timestamp;
		if (entry.type === "custom" && entry.customType === ASK_SUBMISSION) {
			if (subagent || !isRecord(entry.data) || typeof entry.data.toolCallId !== "string") continue;
			const replaced = typeof entry.data.replaces === "string" ? submissions.get(entry.data.replaces) : undefined;
			if (replaced) conversation.splice(conversation.indexOf(replaced), 1);
			const answers = submittedAnswers(entry.data);
			if (answers?.length) {
				const answer: GuardTranscriptEntry = {
					author: "user",
					label: "user's answers to a form",
					text: JSON.stringify(answers),
				};
				submissions.set(entry.id, answer);
				add(answer);
			} else if (!replaced) continue;
			epoch = entry.id;
		} else if (entry.type === "custom" && entry.customType === TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE) {
			if (isRecord(entry.data) && entry.data.by === "local" && entry.data.approved === true) approved(entry.data);
		} else if (entry.type === "custom_message") {
			said(entry, titleTextFromSkillPrompt({ role: "custom", ...entry }), entry.attribution);
		} else if (entry.type === "message") {
			const message = entry.message;
			if (!pending && message.role !== "toolResult") steps.push(conversation.length);
			if (message.role === "user") {
				if (message.synthetic) continue;
				const text = contentText(message.content);
				if (!subagent && (message.attribution === "agent" || message.parentIrc)) {
					if (text.trim()) add({ author: "assistant", label: "message from another agent", text });
				} else said(entry, text, message.parentIrc ? "agent" : message.attribution);
			} else if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") {
						if (block.id === pendingId) pending = true;
						// A form's question is shown with its answer.
						if (pending || block.name === "think" || block.name === "ask") continue;
						if (writes(block.name)) lastWrite = entry.id;
						calls.set(block.id, block.name);
						made.set(block.id, block);
						add({
							author: "assistant",
							label: `tool ${block.name} call`,
							get text() {
								return JSON.stringify(block.arguments);
							},
						});
					} else if (!pending && block.type === "text" && block.text.trim()) {
						add({ author: "assistant", label: "assistant", text: block.text });
					}
				}
			} else if (message.role === "toolResult" && calls.delete(message.toolCallId)) {
				if (writes(message.toolName)) lastWrite = entry.id;
				add({
					author: "tool",
					label: `tool ${message.toolName} ${message.isError ? "error" : "result"}`,
					get text() {
						return contentText(message.content);
					},
				});
			}
		}
	}
	for (const [id, name] of calls) {
		if (failed?.includes(id)) add({ author: "tool", label: `tool ${name} error`, text: "Refused or failed." });
	}
	const standing = standingInstructions(sources);
	if (standing) {
		epoch = new Bun.CryptoHasher("sha256").update(epoch).update(standing).digest("hex");
	}
	return { entries: conversation, steps, epoch, lastWrite };
}

const standingInstructions = ({
	subagent,
	delegation,
	operatorInstructions,
}: GuardContextSources): string | undefined => (subagent ? delegation?.epoch : operatorInstructions);

/**
 * Whether the user spoke or a file was written since `input` was built from `before`. The pending call does not count.
 * It answers for the moment it returns: what is added while it reads is read too.
 */
export async function hasMovedOn(
	input: GuardInput,
	before: GuardContextSources,
	current: () => GuardContextSources,
	pendingId: string,
): Promise<boolean> {
	let read = input.entriesRead;
	for (;;) {
		const now = current();
		// Most reviews end with nothing new but bookkeeping, and need no second walk of a long session.
		if (
			entriesSince(before.entries[read - 1], read, now.entries)?.every(isBookkeeping) &&
			standingInstructions(now) === standingInstructions(before)
		) {
			return false;
		}
		before = now;
		read = now.entries.length;
		const { epoch, lastWrite } = await readInSlices(readConversation(now, pendingId));
		if (epoch !== input.epoch || lastWrite !== input.lastWrite) return true;
	}
}

/** The instructions and rules that stand for the whole session, ahead of the conversation. */
export function standingEntries(sources: GuardContextSources): GuardTranscriptEntry[] {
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
function* earlierMentions(
	kept: ReadonlyMap<number, GuardTranscriptEntry>,
	entries: readonly GuardTranscriptEntry[],
	{ toolName, args }: GuardAction,
	redact: (text: string) => string,
	window: number | undefined,
): Generator<void, [number, GuardTranscriptEntry][]> {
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
		yield;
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
			yield;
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
	const conversation = readColdTransiently(() => drainWork(readConversation(sources)));
	const entries = [...standingEntries(sources), ...conversation.entries];
	// "Yes" authorizes nothing without the text it answers.
	const answered = entries.flatMap((entry, index) => {
		if (isTrusted(entry)) return entry;
		const next = entries[index + 1];
		// Dated by its answer, so that nothing a subagent says can come between the two.
		return entry.label === "assistant" && next?.author === "user" ? { ...entry, at: next.at } : [];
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

/** What the reviewer is shown about `action`. Run it with {@link readInSlices}. */
export function* buildGuardInput(sources: GuardContextSources, action: GuardAction): Generator<void, GuardInput> {
	const { redact, subagent, reviewerWindow } = sources;
	const entriesRead = sources.entries.length;
	const conversation = yield* readConversation(sources, action.toolCallId);
	const inherited = subagent ? (sources.delegation?.entries ?? []) : standingEntries(sources);
	const began = conversation.entries[0]?.at;
	const isLater = ({ at = "" }: GuardTranscriptEntry): boolean => began !== undefined && at > began;
	const entries = inherited.filter(entry => !isLater(entry));
	if (subagent) entries.push({ author: "developer", label: "host note", text: helperNote.trim() });
	// What the root session's user said since then goes where it was said: their latest word counts.
	const later = inherited.filter(isLater);
	let merged = 0;
	const positions: number[] = [];
	const mergeUntil = (at: string): void => {
		for (; merged < later.length && (later[merged].at ?? "") <= at; merged++) {
			const entry = later[merged];
			entries.push({ ...entry, label: `main session: ${entry.label}` });
		}
	};
	for (const entry of conversation.entries) {
		yield;
		mergeUntil(entry.at ?? "");
		positions.push(entries.length);
		// Copied to produce each text once, however often it is searched.
		entries.push({ ...entry });
	}
	mergeUntil("\uffff");
	const kept = selectEntries(entries, redact, reviewerWindow);
	const { history, pending } = splitSteps(
		kept,
		conversation.steps.map(start => positions[start] ?? entries.length),
	);
	const request = prompt.render(reviewTemplate, {
		transcript: pending,
		omitted: kept.size < entries.length,
		mentions: renderEntries(yield* earlierMentions(kept, entries, action, redact, reviewerWindow)),
		action: plannedAction(action, redact, reviewerWindow),
		blockRules: guardOperator.block
			.get(sources.settings)
			.map(rule => `- ${sanitizeText(redact(rule))}`)
			.join("\n"),
	});
	return {
		// A digest, since verdicts are kept until the user speaks and the arguments can be a whole file.
		key: new Bun.CryptoHasher("sha256")
			.update(
				stableStringifyJson([
					action.toolName,
					action.tier,
					action.cwd,
					action.args,
					action.targets,
					action.details,
				]),
			)
			.digest("hex"),
		epoch: conversation.epoch,
		lastWrite: conversation.lastWrite,
		// A rewrite can leave the visible excerpt unchanged once it ages out of recent history.
		evidence: new Bun.CryptoHasher("sha256")
			.update(conversation.lastWrite)
			.update(history.join(""))
			.update(request)
			.digest("hex"),
		entriesRead,
		context: { history, request },
	};
}
