/**
 * Named topics of a chat: consecutive runs of the user's prompts, which a native host marks on its
 * scroll bar in place of one mark per prompt.
 *
 * A model groups the prompts in steps of {@link STEP}. Each step sends the new prompts and the last
 * {@link OPEN_TOPICS} topics, which it may still change; every older topic is final.
 *
 * Each step appends one `topics` entry ({@link TopicsEntry}) under the last prompt it covers, beside the
 * conversation: the session's leaf stays. It holds every topic the step sent, by entry id. A branch's
 * topics are read from all of the session's entries ({@link branchTopics}), so the prompts a rewind, a
 * resume or a fork keeps also keep their topics.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE, type CollabPromptDetails } from "@oh-my-pi/pi-wire";
import topicsUserPrompt from "../prompts/system/topics-user.md" with { type: "text" };
import { readColdTransiently } from "./cold-store";
import type { ChatTopic, CustomMessageEntry, SessionEntry, SessionMessageEntry, TopicsEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { textContent } from "./transcript/transcript-entry";

/** Ungrouped prompts that start a request. */
const STEP = 8;
/** Most new prompts in one request; a long chat without topics takes several, one after another. */
const MAX_NEW = 60;
/** Topics at the end that a request may still change. */
const OPEN_TOPICS = 2;
/** Most already grouped prompts sent again. A longer last topic keeps its start and name. */
const MAX_REGROUPED = 32;
/** Most earlier names offered for reuse. */
const MAX_EARLIER_NAMES = 30;
const PROMPT_CHARS = 500;
/** A prompt shorter than this is sent with the end of the reply before it. */
const SHORT_PROMPT_CHARS = 160;
const REPLY_TAIL_CHARS = 260;
const NAME_CHARS = 60;
/** Redacted text looked at before whitespace is collapsed. */
const SCAN_CHARS = 4000;
const REQUEST_TIMEOUT_MS = 60_000;

/** `N-M name`, or `N name` for a topic of one prompt. */
const SECTION_LINE = /^\W*(\d+)(?:\s*[-\u2013]\s*(\d+))?[\s.:|)\]]+(\S.*)$/;

/** A topic by the index of its first prompt on the branch. */
interface Topic {
	readonly start: number;
	readonly name: string;
}

interface Grouping {
	readonly topics: readonly Topic[];
	/** How many prompts, from the first, the topics cover. */
	readonly covered: number;
}

/** Grouped sections of a request, numbered from 1 as its messages are. */
interface Section {
	readonly first: number;
	readonly last: number;
	readonly name: string;
}

export interface SessionTopicsHost {
	sessionManager(): Pick<SessionManager, "getBranchView" | "getEntriesView" | "getEntry" | "appendTopics">;
	/** Whether no turn is running. The host calls {@link SessionTopics.update} when one settles. */
	settled(): boolean;
	/** The model's reply to `input`, whose first prompt is the entry `first`, or `undefined` when no model answers. */
	generate(input: string, signal: AbortSignal, first: string): Promise<string | undefined>;
	/** `text` with its secrets replaced: applied to what is sent before it is cut, and to the names that come back. */
	redact(text: string): string;
}

/** Topic names of the active branch's prompts. */
export interface TopicNames {
	/** The topic of the prompt drawn from `message`; `undefined` when it is in none (yet). */
	of(message: AgentMessage): string | undefined;
}

type PromptEntry = SessionMessageEntry | CustomMessageEntry;

/** The active branch's prompts with the grouping the session's entries record. */
interface BranchPrompts {
	readonly branch: readonly SessionEntry[];
	readonly prompts: readonly PromptEntry[];
	/** Branch index of each prompt. */
	readonly at: readonly number[];
	readonly grouping: Grouping;
}

/** A prompt as the transcript draws it: a message the user or a collab guest sent, not agent-attributed input. */
function isPrompt(entry: SessionEntry): entry is PromptEntry {
	if (entry.type === "custom_message") return entry.customType === COLLAB_PROMPT_MESSAGE_TYPE;
	return (
		entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic && !entry.message.parentIrc
	);
}

/**
 * Whether `message` is the prompt `entry` holds. A collab guest's prompt is drawn from a message of its own,
 * live and restored, so its sender and content tell.
 */
function isPromptOf(entry: PromptEntry, message: AgentMessage): boolean {
	if (entry.type === "message") return entry.message === message;
	return (
		message.role === "custom" &&
		message.customType === entry.customType &&
		message.content === entry.content &&
		(message.details as CollabPromptDetails | undefined)?.from ===
			(entry.details as CollabPromptDetails | undefined)?.from
	);
}

/** Whether `entry` records topics. A session file can hold anything: a malformed entry records none. */
function isTopicsEntry(entry: SessionEntry): entry is TopicsEntry & { parentId: string } {
	return (
		entry.type === "topics" &&
		entry.parentId !== null &&
		Array.isArray(entry.topics) &&
		entry.topics.every(
			(topic: unknown) => isRecord(topic) && typeof topic.startId === "string" && typeof topic.name === "string",
		)
	);
}

/**
 * `grouping` with one entry applied, as far as its prompts are on the branch; unchanged when it covers no
 * further prompt. `position` maps the branch's prompts to their index.
 */
function applyEntry(
	grouping: Grouping,
	{ parentId, topics }: TopicsEntry & { parentId: string },
	position: ReadonlyMap<string, number>,
	getEntry: (id: string) => SessionEntry | undefined,
): Grouping {
	// An entry of another branch covers the prompts both share: walk back to the last of them.
	const elsewhere = new Set<string>();
	let through = position.get(parentId);
	for (let id: string | null | undefined = parentId; through === undefined; through = position.get(id)) {
		elsewhere.add(id);
		id = getEntry(id)?.parentId;
		if (!id || elsewhere.has(id)) return grouping;
	}
	if (through < grouping.covered) return grouping;
	const added: Topic[] = [];
	for (const { startId: id, name } of topics) {
		if (elsewhere.has(id)) break;
		// A collab guest's branch begins after the host's last `/clear`: a topic from before it starts there.
		const start = position.get(id) ?? 0;
		if (start > through) break;
		const previous = added.at(-1)?.start ?? 0;
		if (start < previous) return grouping;
		if (added.length > 0 && start === previous) added.pop();
		added.push({ start, name });
	}
	const first = added[0]?.start;
	// A topic runs to the next one's start, so the first must begin the chat or follow grouped prompts.
	if (first === undefined || first > grouping.covered) return grouping;
	return { topics: [...grouping.topics.filter(topic => topic.start < first), ...added], covered: through + 1 };
}

function readBranch(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	getEntry: (id: string) => SessionEntry | undefined,
): BranchPrompts {
	const prompts: PromptEntry[] = [];
	const at: number[] = [];
	const position = new Map<string, number>();
	for (let i = 0; i < branch.length; i++) {
		const entry = branch[i];
		if (!isPrompt(entry)) continue;
		position.set(entry.id, prompts.length);
		prompts.push(entry);
		at.push(i);
	}
	let grouping: Grouping = { topics: [], covered: 0 };
	for (const entry of entries) {
		if (isTopicsEntry(entry)) grouping = applyEntry(grouping, entry, position, getEntry);
	}
	return { branch, prompts, at, grouping };
}

/** The topics `entries` record for the prompts of `branch`, up to the prompt `through`; `undefined` when none. */
export function branchTopics(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	getEntry: (id: string) => SessionEntry | undefined,
): { topics: ChatTopic[]; through: string } | undefined {
	const { prompts, grouping } = readBranch(entries, branch, getEntry);
	if (grouping.covered === 0) return undefined;
	return {
		topics: grouping.topics.map(({ start, name }) => ({ startId: prompts[start].id, name })),
		through: prompts[grouping.covered - 1].id,
	};
}

/** The sections of a reply, or `undefined` unless they cover prompts 1 to `count` exactly once, in order. */
function parseSections(reply: string, count: number): Section[] | undefined {
	const sections: Section[] = [];
	let next = 1;
	for (const line of reply.split("\n")) {
		const match = SECTION_LINE.exec(line);
		if (!match) continue;
		const first = Number(match[1]);
		const last = match[2] === undefined ? first : Number(match[2]);
		if (first !== next || last < first) return undefined;
		sections.push({ first, last, name: match[3] });
		next = last + 1;
	}
	return next === count + 1 ? sections : undefined;
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** What a request shows of the prompt at branch index `index`. */
function describePrompt(
	branch: readonly SessionEntry[],
	index: number,
	entry: PromptEntry,
	redact: SessionTopicsHost["redact"],
): { text: string; before?: string } {
	const content =
		entry.type === "custom_message" ? entry.content : entry.message.role === "user" ? entry.message.content : "";
	// Redacted whole: a cut through a secret would leave a part that no longer matches it.
	const text = oneLine(redact(textContent(content, " ")).trimStart().slice(0, SCAN_CHARS));
	const shown = text.slice(0, PROMPT_CHARS).toWellFormed() || "(attachment)";
	if (text.length >= SHORT_PROMPT_CHARS) return { text: shown };
	for (let i = index - 1; i >= 0; i--) {
		const earlier = branch[i];
		if (earlier.type === "message" && earlier.message.role === "assistant") {
			const reply = oneLine(redact(textContent(earlier.message.content, " ")).trimEnd().slice(-SCAN_CHARS));
			if (reply) return { text: shown, before: reply.slice(-REPLY_TAIL_CHARS).toWellFormed() };
		} else if (isPrompt(earlier)) break;
	}
	return { text: shown };
}

/** One request: which prompts it sends and what stays as it is. */
interface Step {
	/** Topics before the ones sent, final. */
	readonly kept: readonly Topic[];
	/** First prompt of the topics sent. */
	readonly start: number;
	/** The sent topic whose beginning was left out, which keeps its start and name. */
	readonly cut: Topic | undefined;
	/** Prompt range sent: `[from, to)`. */
	readonly from: number;
	readonly to: number;
	readonly input: string;
}

function planStep(
	{ branch, prompts, at, grouping: { topics, covered } }: BranchPrompts,
	redact: SessionTopicsHost["redact"],
): Step {
	let open = Math.max(0, topics.length - OPEN_TOPICS);
	while (open < topics.length - 1 && covered - topics[open].start > MAX_REGROUPED) open++;
	const start = topics[open]?.start ?? 0;
	const from = Math.max(start, covered - MAX_REGROUPED);
	const to = Math.min(prompts.length, covered + MAX_NEW);
	const kept = topics.slice(0, open);
	const current = topics.slice(open).map((topic, i, all) => ({
		first: Math.max(topic.start, from) - from + 1,
		last: (all[i + 1]?.start ?? covered) - from,
		name: topic.name,
	}));
	// Newest use of each name, oldest first.
	const earlier = [...new Set(kept.map(topic => topic.name).reverse())].slice(0, MAX_EARLIER_NAMES).reverse();
	// Compaction may have moved old text to disk: read it without keeping it in memory.
	const messages = readColdTransiently(() =>
		prompts
			.slice(from, to)
			.map((entry, i) => ({ number: i + 1, ...describePrompt(branch, at[from + i], entry, redact) })),
	);
	return {
		kept,
		start,
		cut: from > start ? topics[open] : undefined,
		from,
		to,
		input: prompt.render(topicsUserPrompt, { earlier, current, messages }),
	};
}

export class SessionTopics {
	readonly #host: SessionTopicsHost;
	readonly #abort = new AbortController();
	readonly #listeners = new Set<() => void>();
	#wanted = false;
	#running: Promise<void> | undefined;
	/** Newest prompt of a failed request: the next try waits for {@link STEP} more. */
	#failedAt: string | undefined;

	constructor(host: SessionTopicsHost) {
		this.#host = host;
	}

	/** Whether a host draws topics. Nothing is requested while none does. */
	setWanted(wanted: boolean): void {
		this.#wanted = wanted;
		void this.update();
	}

	/** Calls `listener` whenever the active branch's topics changed without a transcript rebuild. */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Tells listeners that the session gained a `topics` entry or moved to another branch. */
	changed(): void {
		for (const listener of this.#listeners) listener();
	}

	dispose(): void {
		this.#abort.abort();
		this.#listeners.clear();
	}

	/** Topic names of the prompts on the active branch. */
	names(): TopicNames {
		const { prompts, grouping } = this.#read();
		const byTime = new Map<number, { entry: PromptEntry; name: string | undefined }[]>();
		let topic = -1;
		for (let i = 0; i < prompts.length; i++) {
			if (grouping.topics[topic + 1]?.start === i) topic++;
			const name = i < grouping.covered ? grouping.topics[topic].name : undefined;
			const entry = prompts[i];
			const time = entry.type === "message" ? entry.message.timestamp : Date.parse(entry.timestamp);
			const sent = byTime.get(time);
			if (sent) sent.push({ entry, name });
			else byTime.set(time, [{ entry, name }]);
		}
		return {
			of: message => {
				const sent = byTime.get(message.timestamp);
				if (!sent) return undefined;
				// A collab guest draws its host's events, whose messages are not the entries' own: there the time
				// alone names a user's prompt, unless prompts of different topics share it.
				const own = sent.filter(({ entry }) => isPromptOf(entry, message));
				const [first, ...others] = own.length > 0 ? own : sent;
				return others.every(({ name }) => name === first.name) ? first.name : undefined;
			},
		};
	}

	/**
	 * Groups the prompts sent since the last request once there are enough and no turn is running. Requests run
	 * in the background, one at a time; the promise settles when none is left and never rejects.
	 */
	update(): Promise<void> {
		if (!this.#wanted || this.#abort.signal.aborted) return Promise.resolve();
		this.#running ??= this.#run()
			.catch((error: unknown) => {
				logger.debug("Failed to group the chat into topics", { error: String(error) });
			})
			.finally(() => {
				this.#running = undefined;
			});
		return this.#running;
	}

	#read(): BranchPrompts {
		const manager = this.#host.sessionManager();
		return readBranch(manager.getEntriesView(), manager.getBranchView(), id => manager.getEntry(id));
	}

	async #run(): Promise<void> {
		const { signal } = this.#abort;
		while (this.#wanted && !signal.aborted && this.#host.settled()) {
			const read = this.#read();
			const { prompts, grouping } = read;
			if (prompts.length - grouping.covered < STEP) return;
			const failed = prompts.findLastIndex(entry => entry.id === this.#failedAt);
			if (failed >= 0 && prompts.length - 1 - failed < STEP) return;

			const step = planStep(read, text => this.#host.redact(text));
			const newest = prompts[prompts.length - 1].id;
			const lastSent = prompts[step.to - 1].id;
			const reply = await this.#host.generate(
				step.input,
				AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
				prompts[step.from].id,
			);
			if (signal.aborted) return;
			// A rewind took prompts away meanwhile: the reply, also a failed one, says nothing about the new branch.
			// One path leads to an entry, so the prompts before the last one sent are the same too.
			if (this.#read().prompts[step.to - 1]?.id !== lastSent) continue;
			const topics = reply === undefined ? undefined : this.#merge(step, reply);
			if (!topics) {
				this.#failedAt = newest;
				return;
			}
			this.#host.sessionManager().appendTopics(
				topics.map(topic => ({ startId: prompts[topic.start].id, name: topic.name })),
				lastSent,
			);
			this.changed();
		}
	}

	/** The topics that take the place of those sent, or `undefined` when the reply does not divide what was sent. */
	#merge(step: Step, reply: string): Topic[] | undefined {
		const sections = parseSections(reply, step.to - step.from);
		if (!sections) return undefined;
		const topics: Topic[] = [];
		for (const section of sections) {
			const continued = section.first === 1 ? step.cut : undefined;
			const name = continued?.name ?? this.#name(section.name);
			if (!name) return undefined;
			if (topics.at(-1)?.name === name) continue;
			// The first section may go on with the last final topic.
			const last = topics.length === 0 ? step.kept.at(-1) : undefined;
			if (last?.name === name) topics.push(last);
			else topics.push({ start: section.first === 1 ? step.start : step.from + section.first - 1, name });
		}
		return topics;
	}

	#name(raw: string): string {
		const name = oneLine(raw.replace(/^["'`*\s]+|["'`*\s]+$/g, ""));
		return this.#host.redact(name).slice(0, NAME_CHARS).toWellFormed().trim();
	}
}
