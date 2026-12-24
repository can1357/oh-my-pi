/**
 * Named topics of a chat: consecutive runs of the user's prompts, which a native host marks on its
 * scroll bar in place of one mark per prompt.
 *
 * A model groups the prompts in steps of {@link STEP}. Each step sends the new prompts and the last
 * {@link OPEN_TOPICS} topics, which it may still change; every older topic is final.
 *
 * Each step appends one `custom` entry ({@link TOPICS_CUSTOM_TYPE}) to the active branch, holding
 * only the topics that changed and naming prompts by entry id. Replaying a branch's entries gives
 * its topics, also after a resume or on a fork. A rewind can leave the newest entry off the branch:
 * the topics of the prompts that stay are then recorded again where the branch goes on.
 */
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import topicsUserPrompt from "../prompts/system/topics-user.md" with { type: "text" };
import { readColdTransiently } from "./cold-store";
import type { CustomEntry, SessionEntry, SessionMessageEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { textContent } from "./transcript/transcript-entry";

/** `customType` of the entries that record a branch's topics ({@link TopicsEntryData}). */
export const TOPICS_CUSTOM_TYPE = "topics";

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

/** What one {@link TOPICS_CUSTOM_TYPE} entry records. */
export interface TopicsEntryData {
	/** Topics replacing those from the first one's `start` on, in order. */
	topics: { start: string; name: string }[];
	/** Entry id of the last grouped prompt. */
	through: string;
}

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
	sessionManager(): Pick<SessionManager, "getBranchView" | "appendCustomEntry">;
	/** The model's reply to `input`, or `undefined` when no model answers. */
	generate(input: string, signal: AbortSignal): Promise<string | undefined>;
	/** `text` with its secrets replaced: applied to what is sent before it is cut, and to the names that come back. */
	redact(text: string): string;
}

/** The active branch's prompts with the grouping its entries record. */
interface BranchTopics {
	readonly branch: readonly SessionEntry[];
	/** Branch index of each prompt. */
	readonly at: readonly number[];
	/**
	 * The prompts that follow a `/clear`, each of which starts a topic: a collab guest's branch begins
	 * there, so the entries after it must name every later prompt on their own.
	 */
	readonly breaks: readonly number[];
	readonly saved: Grouping;
}

/** A prompt as the transcript draws it: a message the user sent, not agent-attributed input. */
function isPrompt(entry: SessionEntry): boolean {
	return (
		entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic && !entry.message.parentIrc
	);
}

/** A session entry, as far as telling background records apart reads it. */
interface RecordLike {
	readonly type: string;
	readonly customType?: string;
	readonly data?: unknown;
}

/**
 * Whether `entry` records topics. The data counts, not the name alone: an extension can save its own
 * state under any `customType`, and collab hosts send guests every entry this accepts. For the same
 * reason data with any other field is refused.
 */
export function isTopicsEntry(entry: RecordLike): entry is CustomEntry<TopicsEntryData> {
	return entry.type === "custom" && entry.customType === TOPICS_CUSTOM_TYPE && isTopicsEntryData(entry.data);
}

/**
 * Whether `entry` records background work: the usage of a side request or the chat's topics. These move
 * the leaf at any time, also while the user does nothing, but not the conversation.
 */
export function isBackgroundRecord(entry: RecordLike): boolean {
	return entry.type === "model_usage" || isTopicsEntry(entry);
}

/** Whether the conversation on `branch` still stands at `leafId`: only background records follow that entry. */
export function standsAtLeaf(branch: readonly SessionEntry[], leafId: string | null): boolean {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.id === leafId) return true;
		if (!isBackgroundRecord(entry)) return false;
	}
	return leafId === null;
}

function isTopicsEntryData(data: unknown): data is TopicsEntryData {
	return (
		isRecord(data) &&
		Object.keys(data).length === 2 &&
		typeof data.through === "string" &&
		Array.isArray(data.topics) &&
		data.topics.length > 0 &&
		data.topics.every(
			topic =>
				isRecord(topic) &&
				Object.keys(topic).length === 2 &&
				typeof topic.start === "string" &&
				typeof topic.name === "string",
		)
	);
}

/** `grouping` with one entry applied; unchanged when the entry does not fit the branch. */
function applyEntry(grouping: Grouping, data: TopicsEntryData, position: ReadonlyMap<string, number>): Grouping {
	const through = position.get(data.through);
	if (through === undefined) return grouping;
	const added: Topic[] = [];
	let previous = -1;
	for (const { start: id, name } of data.topics) {
		const start = position.get(id);
		// The branch of a collab guest begins after the host's last `/clear`; earlier topics are not on it.
		if (start === undefined && added.length === 0) continue;
		if (start === undefined || start <= previous || start > through) return grouping;
		added.push({ start, name });
		previous = start;
	}
	const first = added[0]?.start;
	// A topic runs to the next one's start, so the first must begin the chat or follow grouped prompts.
	if (first === undefined || first > grouping.covered) return grouping;
	return { topics: [...grouping.topics.filter(topic => topic.start < first), ...added], covered: through + 1 };
}

function readBranch(branch: readonly SessionEntry[]): BranchTopics {
	const at: number[] = [];
	const breaks: number[] = [];
	const position = new Map<string, number>();
	let saved: Grouping = { topics: [], covered: 0 };
	for (let i = 0; i < branch.length; i++) {
		const entry = branch[i];
		if (isPrompt(entry)) {
			position.set(entry.id, at.length);
			at.push(i);
		} else if (entry.type === "reset_boundary") {
			breaks.push(at.length);
		} else if (isTopicsEntry(entry) && entry.data) {
			saved = applyEntry(saved, entry.data, position);
		}
	}
	return { branch, at, breaks, saved };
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
	redact: SessionTopicsHost["redact"],
): { text: string; before?: string } {
	const entry = branch[index] as SessionMessageEntry;
	const message = entry.message;
	const full = message.role === "user" ? textContent(message.content, " ") : "";
	// Redacted whole: a cut through a secret would leave a part that no longer matches it.
	const text = oneLine(redact(full).trimStart().slice(0, SCAN_CHARS));
	const shown = text.slice(0, PROMPT_CHARS).toWellFormed() || "(attachment)";
	if (text.length >= SHORT_PROMPT_CHARS) return { text: shown };
	for (let i = index - 1; i >= 0; i--) {
		const earlier = branch[i];
		if (earlier.type !== "message") continue;
		if (isPrompt(earlier)) break;
		if (earlier.message.role !== "assistant") continue;
		const reply = oneLine(redact(textContent(earlier.message.content, " ")).trimEnd().slice(-SCAN_CHARS));
		if (reply) return { text: shown, before: reply.slice(-REPLY_TAIL_CHARS).toWellFormed() };
	}
	return { text: shown };
}

/** One request: which prompts it sends and what stays as it is. */
interface Step {
	/** Topics before the ones sent, final. */
	readonly kept: readonly Topic[];
	/** The sent topic whose beginning was left out, which keeps its start and name. */
	readonly cut: Topic | undefined;
	/** Prompt range sent: `[from, to)`. */
	readonly from: number;
	readonly to: number;
	readonly input: string;
}

function planStep(
	{ branch, at }: BranchTopics,
	{ topics, covered }: Grouping,
	redact: SessionTopicsHost["redact"],
): Step {
	let open = Math.max(0, topics.length - OPEN_TOPICS);
	while (open < topics.length - 1 && covered - topics[open].start > MAX_REGROUPED) open++;
	const start = topics[open]?.start ?? 0;
	const from = Math.max(start, covered - MAX_REGROUPED);
	const to = Math.min(at.length, covered + MAX_NEW);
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
		at.slice(from, to).map((index, i) => ({ number: i + 1, ...describePrompt(branch, index, redact) })),
	);
	return {
		kept,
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
	/**
	 * The last grouping made here or read from the session, with the ids of the prompts it covers: what
	 * {@link #keep} records again for the prompts a rewind left without the entry that named them.
	 */
	#latest: { ids: readonly string[]; topics: readonly Topic[] } = { ids: [], topics: [] };

	constructor(host: SessionTopicsHost) {
		this.#host = host;
	}

	/** Whether a host draws topics. Nothing is requested while none does. */
	setWanted(wanted: boolean): void {
		this.#wanted = wanted;
		void this.update();
	}

	/** Calls `listener` whenever the recorded topics changed without a transcript rebuild. */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Tells listeners the branch gained a {@link TOPICS_CUSTOM_TYPE} entry. */
	changed(): void {
		for (const listener of this.#listeners) listener();
	}

	dispose(): void {
		this.#abort.abort();
		this.#listeners.clear();
	}

	/** Topic name of each grouped prompt on the active branch, by the prompt's `timestamp`. */
	names(): Map<number, string> {
		const read = readBranch(this.#host.sessionManager().getBranchView());
		const { topics, covered } = this.#grouping(read);
		const names = new Map<number, string>();
		let topic = -1;
		for (let i = 0; i < covered; i++) {
			if (topics[topic + 1]?.start === i) topic++;
			names.set((read.branch[read.at[i]] as SessionMessageEntry).message.timestamp, topics[topic].name);
		}
		return names;
	}

	/**
	 * Records the topics a rewind left without an entry, then groups the prompts sent since the last
	 * request once there are enough. Requests run in the background, one at a time; the promise settles
	 * when none is left and never rejects.
	 */
	update(): Promise<void> {
		if (!this.#wanted || this.#abort.signal.aborted) return Promise.resolve();
		// Not part of the run: a rewind during a request must not wait for its reply.
		this.#keep();
		this.#running ??= this.#run()
			.catch((error: unknown) => {
				logger.debug("Failed to group the chat into topics", { error: String(error) });
			})
			.finally(() => {
				this.#running = undefined;
			});
		return this.#running;
	}

	async #run(): Promise<void> {
		const { signal } = this.#abort;
		while (this.#wanted && !signal.aborted) {
			const read = readBranch(this.#host.sessionManager().getBranchView());
			const { branch, at } = read;
			const grouping = this.#grouping(read);
			if (at.length - grouping.covered < STEP) return;
			const failed = at.findLastIndex(index => branch[index].id === this.#failedAt);
			if (failed >= 0 && at.length - 1 - failed < STEP) return;

			const step = planStep(read, grouping, text => this.#host.redact(text));
			const newest = branch[at[at.length - 1]].id;
			const lastSent = branch[at[step.to - 1]].id;
			const reply = await this.#host.generate(
				step.input,
				AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
			);
			if (signal.aborted) return;
			const topics = reply === undefined ? undefined : this.#merge(step, reply, read.breaks);
			if (!topics) {
				this.#failedAt = newest;
				return;
			}
			const now = readBranch(this.#host.sessionManager().getBranchView());
			// One path leads to an entry, so the prompts before the last one sent are the same too.
			if (now.branch[now.at[step.to - 1]]?.id !== lastSent) continue;
			this.#save(now, { topics, covered: step.to });
		}
	}

	/** The topics after `step`, or `undefined` when the reply does not divide what was sent. */
	#merge(step: Step, reply: string, breaks: readonly number[]): Topic[] | undefined {
		const sections = parseSections(reply, step.to - step.from);
		if (!sections) return undefined;
		const topics = [...step.kept];
		for (const section of sections) {
			const continued = section.first === 1 ? step.cut : undefined;
			const name = continued?.name ?? this.#name(section.name);
			if (!name) return undefined;
			const start = continued?.start ?? step.from + section.first - 1;
			if (topics.at(-1)?.name !== name || breaks.includes(start)) topics.push({ start, name });
			const end = step.from + section.last;
			for (const next of breaks) {
				if (next > start && next < end && topics.at(-1)?.start !== next) topics.push({ start: next, name });
			}
		}
		return topics;
	}

	#name(raw: string): string {
		const name = oneLine(raw.replace(/^["'`*\s]+|["'`*\s]+$/g, ""));
		return this.#host.redact(name).slice(0, NAME_CHARS).toWellFormed().trim();
	}

	/** The branch's recorded grouping, or the last one made here where that covers more of the branch. */
	#grouping(read: BranchTopics): Grouping {
		const covered = this.#matched(read);
		if (covered <= read.saved.covered) return read.saved;
		return { topics: this.#latest.topics.filter(topic => topic.start < covered), covered };
	}

	/** How many prompts, from the first, the branch shares with {@link #latest}. */
	#matched({ branch, at }: BranchTopics): number {
		const { ids } = this.#latest;
		let count = 0;
		while (count < ids.length && count < at.length && branch[at[count]].id === ids[count]) count++;
		return count;
	}

	#remember({ branch, at }: BranchTopics, { topics, covered }: Grouping): void {
		this.#latest = { ids: at.slice(0, covered).map(index => branch[index].id), topics };
	}

	/**
	 * Records the topics known only from {@link #latest}, so a resume and collab guests, which read the
	 * entries, name the same prompts. `#latest` stays: the user may yet move to a later prompt it covers.
	 * Where the entries name more prompts of this branch, as after a resume, they become `#latest`.
	 */
	#keep(): void {
		try {
			const read = readBranch(this.#host.sessionManager().getBranchView());
			const grouping = this.#grouping(read);
			if (grouping !== read.saved) this.#record(read, grouping);
			else if (grouping.covered > this.#matched(read)) this.#remember(read, grouping);
		} catch (error) {
			// The session takes no entries while its project moves; the next update tries again.
			logger.debug("Failed to record the topics a rewind kept", { error: String(error) });
		}
	}

	/** Records the grouping a reply made. */
	#save(read: BranchTopics, grouping: Grouping): void {
		this.#remember(read, grouping);
		this.#record(read, grouping);
	}

	/** Appends one entry holding the topics that differ from the branch's recorded ones. */
	#record({ branch, at, saved }: BranchTopics, { topics, covered }: Grouping): void {
		let from = 0;
		while (
			from < topics.length - 1 &&
			topics[from].start === saved.topics[from]?.start &&
			topics[from].name === saved.topics[from].name
		) {
			from++;
		}
		// The entry replaces topics from its first start on, so that must lie neither behind the topic it
		// replaces nor past the prompts the branch has recorded topics for.
		while (from > 0 && topics[from].start > Math.min(saved.topics[from]?.start ?? saved.covered, saved.covered)) {
			from--;
		}
		const data: TopicsEntryData = {
			topics: topics.slice(from).map(topic => ({ start: branch[at[topic.start]].id, name: topic.name })),
			through: branch[at[covered - 1]].id,
		};
		this.#host.sessionManager().appendCustomEntry(TOPICS_CUSTOM_TYPE, data);
		this.changed();
	}
}
