/**
 * The fleet's threads in the transcript (see `ui/fleet`):
 *
 * - **Unfold.** {@link FleetThreads.open} (the tray feed's `tray.thread`, and a mention's
 *   `fleet.open` when its item has no chat to open) unfolds an agent at the row of the task
 *   card that spawned it (`open`, `reveal` and the thread children), or a background job's own
 *   tool card with its Cancel / Re-run; false when this transcript has neither, so the tray falls
 *   back to an agent's peek or a job's sheet.
 * - **States.** What the tray feed knows of every agent it showed and every background job it
 *   followed, remembered once the feed lets go of it: prose references (`agent://<id>`,
 *   `proc://<id>`) become chips ({@link FleetThreads.mentions}), the composer's address shows the
 *   addressee's state.
 * - **Receipts.** A background job of the main agent (a background subagent's, or a command's)
 *   that settles leaves an `omp.fleet.receipt` row, drawn at once and recorded in the session
 *   as a display-only message (never in the model's context). The job runs whose receipt the
 *   shown transcript holds are read off its blocks, as its cards are ({@link FleetThreads.receipted}).
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type Accessor,
	batch,
	createRoot,
	effect,
	Owner,
	runWithOwner,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { TspSpan, TspTrayStatus } from "@oh-my-pi/pi-wire";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import type { TanResultDetails } from "../session/transcript/messages";
import { structuredReport, structuredSummary } from "../task/report-summary";
import type { ObservableSession } from "../task/session-observer-registry";
import { isTaskToolDetails } from "../task/task-details";
import { shellStep } from "../tools/shell-commands";
import { liveSource, nativeShellStreams, OWN_OUTPUT, outputSources } from "../tools/shell-steps";
import type { Addressee } from "../ui/composer/address";
import { isActive, type TrayAgentItem, type TrayItem, type TrayJob, trayDoingText } from "../ui/dock/tray";
import { jobThreadButtons, receiptLine, receiptText } from "../ui/fleet/thread";
import {
	type AgentThread,
	FLEET_RECEIPT_MESSAGE_TYPE,
	type FleetMentions,
	type FleetSentDetails,
	jobRunKey,
	type Receipt,
	type FleetView,
	type JobRun,
} from "../ui/fleet/types";
import type { ToolCall } from "../ui/transcript/tool-block";
import { plainLine, reportLine } from "../utils/render-utils";
import { trayAgentDetail } from "./tray";
import { splitNonProse } from "./view-model/prompt/markdown-prose";

/** Output lines an unfolded agent shows. */
const THREAD_OUT_LINES = 4;
/** How often a console following a running job's pipe or redirected file reads it again. */
const STREAMS_POLL_MS = 500;

/** A fleet item as last seen. */
interface Known {
	readonly kind: "agent" | "job";
	readonly status: TspTrayStatus;
}

/** A display-only message for the session transcript. */
export interface FleetRow {
	readonly customType: string;
	readonly content: string;
	readonly details: Receipt | FleetSentDetails | TanResultDetails;
}

/** What the fleet's threads need from the interactive mode. */
export interface FleetThreadsHost<Block> {
	/** The tray's cards (reactive). */
	readonly items: Accessor<readonly TrayItem[]>;
	/** The session's background jobs the tray feed follows (reactive): they have no card. */
	readonly fleetJobs: Accessor<readonly TrayJob[]>;
	/** The subagents' observer sessions. */
	readonly observers: {
		getSession(id: string): ObservableSession | undefined;
		onChange(listener: () => void): () => void;
	};
	/** The main session's job manager, when it has one. */
	jobs(): AsyncJobManagerApi | undefined;
	/** Changes whenever the shown transcript's blocks do (reactive): its cards are where threads unfold. */
	readonly transcript: Accessor<readonly Block[]>;
	/** The tool card registered on a block, if it has one. */
	toolCall(block: Block): ToolCall | undefined;
	/** The message a block shows, if it shows one: a receipt's names the job run it settled. */
	message(block: Block): AgentMessage | undefined;
	/** Receipts are drawn: a native host draws the tray. */
	receipts(): boolean;
	/** Draw `row` at the end of the main transcript now and record it in the session. */
	record(row: FleetRow): void;
	/**
	 * The refs among `refs` whose mention's click (`fleet.open`) opens something, as the tray routes
	 * the click; `canOpenThread` answers whether the transcript can unfold one ({@link FleetThreads.canOpen}).
	 */
	openableMentions(refs: Iterable<string>, canOpenThread: (ref: string) => boolean): ReadonlySet<string>;
	/** Run a tray act (`tray.thread`, `tray.stop`, `tray.kill`, …) on item `ref`, as the tray feed does. */
	act(act: string, ref: string): void;
	/** Whether agent `id` is a `/tan` tangent: its runs end in cards of their own, not receipts. */
	isTangent(id: string): boolean;
	/** Whether agent `id` runs outside this session: its turn cannot be stopped without ending it. */
	runsElsewhere(id: string): boolean;
	now(): number;
}

function sameKnown(a: ReadonlyMap<string, Known>, b: ReadonlyMap<string, Known>): boolean {
	if (a.size !== b.size) return false;
	for (const [ref, known] of a) {
		const other = b.get(ref);
		if (other?.kind !== known.kind || other.status !== known.status) return false;
	}
	return true;
}

/** How a settled job ended, as a receipt says it. */
function settledStatus(job: AsyncJob): Receipt["status"] {
	return job.status === "completed" ? "done" : job.status === "failed" ? "failed" : "stopped";
}

/** The job run ({@link jobRunKey}) an agent's receipt names, when `message` is one. */
function receiptRun(message: AgentMessage | undefined): string | undefined {
	if (message?.role !== "custom" || message.customType !== FLEET_RECEIPT_MESSAGE_TYPE) return undefined;
	const details = message.details as Receipt | undefined;
	return details?.kind === "agent" ? details.run : undefined;
}

/** Where a task result cut to its preview keeps the whole output (`<preview full-output="agent://…">`). */
const FULL_OUTPUT = /<preview\b[^>]*\bfull-output="([^"]+)"/;

/** What `task-summary.md` may put after a block's closing line: the next block or the envelope's end. */
const ENVELOPE_NEXT = String.raw`(?=<(?:output|preview|handed-off-jobs|merge-summary)\b|</task-result>|$)`;

/**
 * The block of `tags` that opens first in a task result's envelope (`<output>`,
 * `<preview>`, `<error>`: `task-summary.md`) and the lines inside it; no lines
 * when it is blank or `text` is no envelope. A later block of `tags` is one the
 * first quotes. A block ends at its last closing line the envelope continues
 * after, so a report quoting `</output>` keeps its rest.
 */
function envelope(text: string, tags: readonly string[]): { tag?: string; lines: string[] } {
	const block = new RegExp(String.raw`<(${tags.join("|")})\b[^>]*>([\s\S]*)\n?</\1>\s*${ENVELOPE_NEXT}`).exec(text);
	return block?.[2]?.trim() ? { tag: block[1], lines: block[2].split("\n") } : { lines: [] };
}

/** The background job a tool card's result started, if any (`details.async.jobId`). */
function cardJobId(details: unknown): string | undefined {
	if (typeof details !== "object" || details === null || !("async" in details)) return undefined;
	const async = details.async;
	if (typeof async !== "object" || async === null || !("jobId" in async)) return undefined;
	return typeof async.jobId === "string" ? async.jobId : undefined;
}

/** Matches in transcript order, even when an older card's result arrives after a newer one's. */
class CardListings {
	readonly #byId = new Map<string, Map<number, ToolCall>>();

	add(id: string, index: number, call: ToolCall): void {
		let cards = this.#byId.get(id);
		if (!cards) this.#byId.set(id, (cards = new Map()));
		cards.set(index, call);
	}

	remove(id: string, index: number): void {
		const cards = this.#byId.get(id)!;
		cards.delete(index);
		if (cards.size === 0) this.#byId.delete(id);
	}

	card(id: string, order: "first" | "last"): ToolCall | undefined {
		const cards = this.#byId.get(id);
		if (!cards) return undefined;
		let best = order === "first" ? Infinity : -Infinity;
		let match: ToolCall | undefined;
		for (const [index, call] of cards) {
			if (order === "first" ? index < best : index > best) {
				best = index;
				match = call;
			}
		}
		return match;
	}

	clear(): void {
		this.#byId.clear();
	}
}

/** A Markdown link or image, its text and destination together. */
const MARKDOWN_LINK = /!?\[[^\]\n]*\]\([^)\n]*\)/g;

/** `agent://<id>` or `proc://<id>`, the id captured. */
const FLEET_REFERENCE = String.raw`(?:agent|proc):\/\/([\w-]+(?:\.[\w-]+)*)`;

/**
 * A standalone reference in prose: not inside a word, path or longer URL, and not a resource under
 * the item (`agent://<id>/output`). A trailing `.` ends the sentence, not the id.
 */
const PROSE_REFERENCE = new RegExp(String.raw`(?<![\w./:-])${FLEET_REFERENCE}(?![\w/-]|\.[\w-])`, "g");

/** An inline code span holding just a reference. */
const CODE_REFERENCE = new RegExp(String.raw`^\`+ ?${FLEET_REFERENCE} ?\`+$`);

/**
 * The fleet mentions of Markdown `text`: each prose reference `agent://<id>` or `proc://<id>` to a
 * known item, shortened to its id under an `agent://<id>` or `job://<id>` mark with the item's
 * state; undefined when it references none. Either scheme finds the item by id; the mark names its
 * kind. A bare id is prose, so a word that happens to name an item never turns into its chip.
 * An inline code span holding just a reference is one too, backticks and all; references in other
 * code, HTML, a Markdown link or a `taken` mark's range stay as written. The `taken` marks come back
 * among the result's, shifted past the shortened references.
 */
export function fleetMentions(
	text: string,
	known: ReadonlyMap<string, { readonly kind: "agent" | "job"; readonly status: TspTrayStatus }>,
	taken: readonly TspSpan[] = [],
): FleetMentions | undefined {
	if (known.size === 0 || (!text.includes("agent://") && !text.includes("proc://"))) return undefined;
	const links = text.includes("](") ? [...text.matchAll(MARKDOWN_LINK)] : [];
	const marks: TspSpan[] = [];
	/** Each shortened reference's end in `text`, and how many characters were cut up to there. */
	const cuts: { readonly end: number; readonly cut: number }[] = [];
	const { prose, codeSpans } = splitNonProse(text);
	const refs: { readonly from: number; readonly to: number; readonly id: string }[] = [];
	for (const match of prose.matchAll(PROSE_REFERENCE)) {
		refs.push({ from: match.index, to: match.index + match[0].length, id: match[1]! });
	}
	for (const { from, to } of codeSpans) {
		const id = CODE_REFERENCE.exec(text.slice(from, to))?.[1];
		if (id) refs.push({ from, to, id });
	}
	let out = "";
	let at = 0;
	for (const { from, to, id } of refs.sort((a, b) => a.from - b.from)) {
		const item = known.get(id);
		if (!item || links.some(link => from < link.index + link[0].length && to > link.index)) continue;
		if (taken.some(mark => mark.from !== undefined && mark.to !== undefined && from < mark.to && to > mark.from))
			continue;
		out += text.slice(at, from);
		marks.push({
			t: id,
			from: out.length,
			to: out.length + id.length,
			href: `${item.kind}://${id}`,
			status: item.status,
		});
		out += id;
		at = to;
		cuts.push({ end: to, cut: to - out.length });
	}
	if (cuts.length === 0) return undefined;
	out += text.slice(at);
	for (const mark of taken) {
		const { from, to } = mark;
		if (from === undefined || to === undefined) {
			marks.push(mark);
			continue;
		}
		const cut = cuts.findLast(item => item.end <= from)?.cut ?? 0;
		marks.push({ ...mark, from: from - cut, to: to - cut });
	}
	return { text: out, marks: marks.sort((a, b) => (a.from ?? 0) - (b.from ?? 0)) };
}

/** An agent's edits so far: lines added and removed, counted once per finished call. */
interface EditTally {
	readonly seen: Set<string>;
	added: number;
	removed: number;
}

/** See the module docs. */
export class FleetThreads<Block> implements FleetView {
	readonly #host: FleetThreadsHost<Block>;
	#indexed: readonly Block[] = [];
	readonly #cardScope = new Owner(null);
	readonly #parents = new Map<string, ToolCall>();
	readonly #agentCards = new CardListings();
	readonly #jobCards = new CardListings();
	readonly #cardRoutes = signal(0);
	readonly #observedParents = new Map<string, string | undefined>();
	/** Unfolded agents: their reveal counters. */
	readonly #open = signal<ReadonlyMap<string, number>>(new Map());
	/** Job cards unfolded as threads. */
	readonly #jobThreads = new Map<string, { readonly call: ToolCall; reveal: number }>();
	/** Bumped while anything is unfolded, on every observer change: the threads read live sessions. */
	readonly #tick = signal(0);
	/** Bumped on every job manager change: {@link FleetThreads.job} reads live jobs. */
	readonly #jobsTick = signal(0);
	/**
	 * Bumped every {@link STREAMS_POLL_MS} while {@link FleetThreads.job} reads a running job's pipes
	 * and redirected files: their writes raise no job event.
	 */
	readonly #streamsTick = signal(0);
	#streamsPoll: NodeJS.Timeout | undefined;
	/** {@link FleetThreads.job} read a running job's streams since the last poll: the poll goes on. */
	#streamsRead = false;
	/** Every agent the tray showed and every job its feed followed, as last seen. */
	readonly #known: Signal<ReadonlyMap<string, Known>>;
	/**
	 * The {@link #known} items whose mention a click still opens ({@link FleetThreadsHost.openableMentions}):
	 * only these mark prose, so a chip never outlives what it opens.
	 */
	readonly #reachable: Signal<ReadonlyMap<string, Known>>;
	/**
	 * The job manager's jobs as id, agent and status, one per line: what moves a mention's route (which
	 * jobs exist, and which settled ones a jobs sheet still lists); progress does not.
	 */
	readonly #jobIds = signal("");
	readonly #items: Accessor<readonly TrayItem[]>;
	/** Background jobs seen running, by id: they get a receipt once they settle. */
	readonly #running = new Set<string>();
	/** Job runs ({@link jobRunKey}) whose receipt the shown transcript holds: indexed with its cards. */
	readonly #receipted = new Set<string>();
	/** Bumped whenever {@link #receipted} changes: {@link FleetThreads.receipted} reads it. */
	readonly #receiptsTick = signal(0);
	readonly #edits = new Map<string, EditTally>();
	/** `recentTools` windows and calls already tallied: an idle agent's window keeps its identity across notifications. */
	readonly #tallied = new WeakSet<object>();
	readonly #disposers: (() => void)[] = [];

	constructor(host: FleetThreadsHost<Block>) {
		this.#host = host;
		this.#known = signal<ReadonlyMap<string, Known>>(new Map(), { equals: sameKnown });
		this.#reachable = signal<ReadonlyMap<string, Known>>(new Map(), { equals: sameKnown });
		this.#items = host.items;
		createRoot(dispose => {
			this.#disposers.push(dispose);
			effect(() => {
				const items = this.#items();
				const jobs = host.fleetJobs();
				untrack(() => this.#remember(items, jobs));
			});
			effect(() => {
				const blocks = host.transcript();
				untrack(() => this.#indexCards(blocks));
			});
			// A click's route follows the tray's cards, the shown transcript's cards and which jobs exist.
			effect(() => {
				this.#known();
				this.#items();
				this.#cardRoutes();
				this.#jobIds();
				untrack(() => this.#syncReachable());
			});
		});
		this.#disposers.push(host.observers.onChange(() => this.#onObservers()));
		const jobs = host.jobs();
		if (jobs) {
			this.#syncJobs(jobs);
			this.#disposers.push(
				jobs.onJobsChanged(() => {
					this.#jobsTick.update(n => n + 1);
					this.#syncJobs(jobs);
				}),
			);
		}
	}

	dispose(): void {
		clearInterval(this.#streamsPoll);
		this.#streamsPoll = undefined;
		for (const dispose of this.#disposers.splice(0)) dispose();
		this.#cardScope.dispose();
	}

	// ─── FleetView ──────────────────────────────────────────────────────────

	status(id: string): TspTrayStatus | undefined {
		return this.#known().get(id)?.status;
	}

	thread(id: string): AgentThread | undefined {
		const reveal = this.#open().get(id);
		if (reveal === undefined) return undefined;
		this.#tick();
		const item = this.#agentItem(id);
		const session = this.#host.observers.getSession(id);
		const detail = trayAgentDetail(session, this.#host.now());
		const out = (session?.progress?.recentOutput ?? [])
			.flatMap(chunk => sanitizeText(chunk).split("\n"))
			.map(line => line.trimEnd())
			.filter(line => line.trim() !== "")
			.slice(-THREAD_OUT_LINES);
		const status = item?.status ?? this.status(id);
		return {
			reveal,
			tail: detail.tail,
			out,
			stoppable: status !== undefined && isActive(status) && !this.#host.runsElsewhere(id),
		};
	}

	mentions(text: string, taken?: readonly TspSpan[]): FleetMentions | undefined {
		return fleetMentions(text, this.#reachable(), taken);
	}

	openMention(ref: string): void {
		this.#host.act("fleet.open", ref);
	}

	receipted(run: string): boolean {
		this.#receiptsTick();
		return this.#receipted.has(run);
	}

	job(id: string): JobRun | undefined {
		this.#jobsTick();
		const job = this.#host.jobs()?.getJob(id);
		if (!job) return undefined;
		const output =
			(job.status === "running" ? job.progressText : (job.resultText ?? job.errorText ?? job.progressText)) ?? "";
		const exitCode = job.latestDetails?.exitCode;
		return {
			status: job.status,
			step: shellStep(job.process?.trace?.()),
			...this.#followed(job, output),
			...(typeof exitCode === "number" ? { exitCode } : {}),
			durationMs: Math.max(0, (job.endTime ?? this.#host.now()) - job.startTime),
		};
	}

	/**
	 * What job `job`'s console shows: its own `output`, unless it writes a pipe or redirected file the
	 * jobs sheet would follow instead ({@link liveSource}); a binary stream leaves the own output.
	 */
	#followed(job: AsyncJob, output: string): Pick<JobRun, "output" | "source"> {
		const process = job.process;
		if (!process?.streams) return { output };
		const open = job.status === "running";
		if (open) this.#pollStreams();
		const own = { text: output, modified: process.outputModified?.(), open };
		const source = liveSource(outputSources(own, nativeShellStreams(process.streams)), this.#host.now());
		const tail = source.id === OWN_OUTPUT ? undefined : source.tail();
		return tail === undefined ? { output } : { output: tail, source: source.label };
	}

	/** Read the streams again on the next poll; the poll stops once a poll passes without a read. */
	#pollStreams(): void {
		this.#streamsTick();
		this.#streamsRead = true;
		this.#streamsPoll ??= setInterval(() => {
			if (this.#streamsRead) {
				this.#streamsRead = false;
				this.#streamsTick.update(n => n + 1);
				return;
			}
			clearInterval(this.#streamsPoll);
			this.#streamsPoll = undefined;
		}, STREAMS_POLL_MS);
	}

	/**
	 * Unfold item `ref` in the shown transcript: an agent at its task card's row, a job at its
	 * tool card (a background subagent's job unfolds the agent). False when neither is there.
	 */
	open(ref: string): boolean {
		const thread = this.#threadAt(ref);
		if (!thread) return false;
		if (thread.agent !== undefined) {
			const agent = thread.agent;
			thread.card.toggle(false);
			this.#open.update(open => new Map(open).set(agent, (open.get(agent) ?? 0) + 1));
			return true;
		}
		const reveal = (this.#jobThreads.get(ref)?.reveal ?? 0) + 1;
		this.#jobThreads.set(ref, { call: thread.card, reveal });
		thread.card.setThread({ reveal, buttons: jobThreadButtons(ref, thread.job.status === "running") });
		return true;
	}

	/** Whether {@link open} has a card in the shown transcript to unfold item `ref` at. */
	canOpen(ref: string): boolean {
		return this.#threadAt(ref) !== undefined;
	}

	/** The card item `ref` unfolds at: its agent's task card, else its own job card; undefined when neither is shown. */
	#threadAt(
		ref: string,
	):
		| { readonly agent: string; readonly card: ToolCall }
		| { readonly agent?: undefined; readonly card: ToolCall; readonly job: AsyncJob }
		| undefined {
		const job = this.#host.jobs()?.getJob(ref);
		const agent = job?.agentId ?? (job ? undefined : ref);
		if (agent !== undefined) {
			const card = this.#taskCard(agent);
			return card && { agent, card };
		}
		const card = this.#jobThreads.get(ref)?.call ?? this.#jobCards.card(ref, "first");
		return card && job ? { card, job } : undefined;
	}

	/** What the composer shows of agent `id` when a draft addresses it: its state and what it is doing. */
	addressee(id: string): Addressee {
		const item = this.#agentItem(id);
		const status = item?.status ?? this.status(id);
		const doing = [status ?? "", item ? trayDoingText(item) : ""].filter(Boolean).join(" · ");
		return status ? { status, doing } : { doing };
	}

	/** Fold item `ref`'s thread (`agent.fold`). */
	fold(ref: string): void {
		const thread = this.#jobThreads.get(ref);
		if (thread) {
			this.#jobThreads.delete(ref);
			thread.call.setThread(undefined);
			return;
		}
		if (!this.#open.peek().has(ref)) return;
		this.#open.update(open => {
			const next = new Map(open);
			next.delete(ref);
			return next;
		});
	}

	// ─── Internals ──────────────────────────────────────────────────────────

	/** Fold the tray's cards and the jobs its feed follows into what is known: one that goes keeps its last state. */
	#remember(items: readonly TrayItem[], jobs: readonly TrayJob[]): void {
		const next = new Map<string, Known>();
		for (const item of items) {
			if (item.item === "done") {
				for (const entry of item.entries) next.set(entry.id, { kind: "agent", status: entry.status });
			} else next.set(item.ref, { kind: "agent", status: item.status });
		}
		for (const job of jobs) next.set(job.ref, { kind: "job", status: job.status });
		// One that went while under way (its result reached the parent) ended as its run says.
		for (const [ref, known] of this.#known.peek()) {
			if (next.has(ref)) continue;
			next.set(ref, isActive(known.status) ? { kind: known.kind, status: this.#ended(ref, known) } : known);
		}
		this.#known.set(next);
	}

	#syncReachable(): void {
		const known = this.#known.peek();
		if (!known.size) return;
		const openable = this.#host.openableMentions(known.keys(), ref => this.canOpen(ref));
		const next = new Map<string, Known>();
		for (const [ref, item] of known) if (openable.has(ref)) next.set(ref, item);
		this.#reachable.set(next);
	}

	/** How item `ref`, last seen under way, ended. */
	#ended(ref: string, known: Known): TspTrayStatus {
		if (known.kind === "job") {
			const job = this.#host.jobs()?.getJob(ref);
			return job && job.status !== "running" ? settledStatus(job) : known.status;
		}
		switch (this.#host.observers.getSession(ref)?.status) {
			case "completed":
				return "done";
			case "failed":
				return "failed";
			case "aborted":
				return "stopped";
			default:
				return known.status;
		}
	}

	#agentItem(id: string): TrayAgentItem | undefined {
		for (const item of this.#items()) if (item.item === "agent" && item.ref === id) return item;
		return undefined;
	}

	/** Index only the appended suffix. An insertion, removal, reorder or view switch rebuilds it. */
	#indexCards(blocks: readonly Block[]): void {
		const previous = this.#indexed;
		if (blocks === previous) return;
		this.#indexed = blocks;
		let start = previous.length;
		if (blocks.length < start || !previous.every((block, i) => block === blocks[i])) {
			this.#cardScope.reset();
			this.#parents.clear();
			this.#agentCards.clear();
			this.#jobCards.clear();
			this.#cardRoutes.update(n => n + 1);
			start = 0;
		}
		let receipts = start === 0 && this.#receipted.size > 0;
		if (start === 0) this.#receipted.clear();
		runWithOwner(this.#cardScope, () => {
			for (let i = start; i < blocks.length; i++) {
				const block = blocks[i]!;
				const call = this.#host.toolCall(block);
				if (call) this.#indexCard(call, i);
				const run = receiptRun(this.#host.message(block));
				if (run !== undefined && !this.#receipted.has(run)) {
					this.#receipted.add(run);
					receipts = true;
				}
			}
		});
		if (receipts) this.#receiptsTick.update(n => n + 1);
	}

	#indexCard(call: ToolCall, index: number): void {
		const task = call.name === "task";
		if (task && !this.#parents.has(call.id)) {
			this.#parents.set(call.id, call);
			this.#cardRoutes.update(n => n + 1);
		}
		const result = call.facts.result;
		let previousJob: string | undefined;
		let previousAgents: Set<string> | undefined;
		// A partial or final result can add, replace or retract the agents/job this same card lists.
		effect(() => {
			const details = result()?.details;
			const job = cardJobId(details);
			let changed = false;
			if (job !== previousJob) {
				if (previousJob !== undefined) this.#jobCards.remove(previousJob, index);
				if (job !== undefined) this.#jobCards.add(job, index, call);
				previousJob = job;
				changed = true;
			}
			let agents: Set<string> | undefined;
			if (task && isTaskToolDetails(details)) {
				agents = new Set();
				for (const agent of details.results) agents.add(agent.id);
				if (details.progress) for (const agent of details.progress) agents.add(agent.id);
			}
			if (previousAgents) {
				for (const id of previousAgents) {
					if (agents?.has(id)) continue;
					this.#agentCards.remove(id, index);
					changed = true;
				}
			}
			if (agents) {
				for (const id of agents) {
					if (previousAgents?.has(id)) continue;
					this.#agentCards.add(id, index, call);
					changed = true;
				}
			}
			previousAgents = agents;
			if (changed) this.#cardRoutes.update(n => n + 1);
		});
	}

	/** The first task card with the observer's parent id, else the last card listing this agent. */
	#taskCard(id: string): ToolCall | undefined {
		const parent = this.#host.observers.getSession(id)?.parentToolCallId;
		this.#observedParents.set(id, parent);
		return (parent === undefined ? undefined : this.#parents.get(parent)) ?? this.#agentCards.card(id, "last");
	}

	#onObservers(): void {
		for (const [id, previous] of this.#observedParents) {
			const parent = this.#host.observers.getSession(id)?.parentToolCallId;
			if (parent !== previous) {
				this.#observedParents.set(id, parent);
				this.#cardRoutes.update(n => n + 1);
			}
		}
		// Tally edits on every change: a receipt counts the agent's whole run.
		for (const id of this.#knownAgents()) this.#tallyEdits(id);
		if (this.#open.peek().size > 0) this.#tick.update(n => n + 1);
	}

	*#knownAgents(): Iterable<string> {
		for (const [ref, known] of this.#known.peek()) if (known.kind === "agent") yield ref;
	}

	#tallyEdits(id: string): EditTally | undefined {
		const progress = this.#host.observers.getSession(id)?.progress;
		let tally = this.#edits.get(id);
		if (!progress) return tally;
		const recent = progress.recentTools;
		if (this.#tallied.has(recent)) return tally;
		this.#tallied.add(recent);
		for (const call of recent) {
			if (!call.added && !call.removed) continue;
			// Snapshots copy the window but share its calls; a cloned call still dedupes by key.
			if (this.#tallied.has(call)) continue;
			this.#tallied.add(call);
			const key = `${call.endMs}\u0000${call.tool}\u0000${call.argsKey ?? call.args}`;
			tally ??= { seen: new Set(), added: 0, removed: 0 };
			if (tally.seen.has(key)) continue;
			tally.seen.add(key);
			tally.added += call.added ?? 0;
			tally.removed += call.removed ?? 0;
		}
		if (tally) this.#edits.set(id, tally);
		return tally;
	}

	/** Follow the main agent's background agents: one that settles after it was seen running gets a receipt. */
	#syncJobs(jobs: AsyncJobManagerApi): void {
		const settled: [AsyncJob, string][] = [];
		let ids = "";
		for (const job of jobs.getAllJobs()) {
			const agent = job.agentId;
			ids += `${job.id} ${agent ?? ""} ${job.status}\n`;
			if (job.foreground || job.request !== undefined || agent === undefined || this.#host.isTangent(agent))
				continue;
			if (job.ownerId !== undefined && job.ownerId !== MAIN_AGENT_ID) continue;
			if (job.status === "running") this.#running.add(job.id);
			else if (this.#running.delete(job.id)) settled.push([job, agent]);
		}
		this.#jobIds.set(ids);
		batch(() => {
			for (const [id, thread] of this.#jobThreads) {
				const live = jobs.getJob(id)?.status === "running";
				thread.call.setThread({ reveal: thread.reveal, buttons: jobThreadButtons(id, live) });
			}
		});
		if (settled.length === 0 || !this.#host.receipts()) return;
		for (const [job, agent] of settled) this.#receipt(job, agent);
	}

	#receipt(job: AsyncJob, agent: string): void {
		const session = this.#host.observers.getSession(agent);
		let status = settledStatus(job);
		if (session?.status === "failed") status = "failed";
		else if (session?.status === "aborted") status = "stopped";
		const tally = this.#tallyEdits(agent);
		const why = this.#agentItem(agent)?.why ?? "";
		// Its report leads with what it did; the newest output lines (newest first) stand in without one.
		const text = sanitizeText(job.resultText ?? job.errorText ?? "");
		const { tag: reportTag, lines: report } = envelope(text, ["output", "preview"]);
		const error = envelope(text, ["error"]).lines;
		// Structured output reads as JSON: the summary names its fields, the card pretty-prints it.
		const data = job.structured?.data;
		const structured = typeof data === "object" && data !== null ? data : structuredReport(report.join("\n"));
		// A permissive yield accepted against its schema leads with what the check found.
		const check = job.structured;
		const checkError = check?.error && check.status !== "valid" ? sanitizeText(check.error) : "";
		const checkNote =
			checkError && check?.status === "invalid" ? `Output does not match its schema: ${checkError}` : checkError;
		const summary =
			status === "failed"
				? why || reportLine(error) || reportLine(report) || reportLine(text.split("\n"))
				: checkNote ||
					(structured ? structuredSummary(structured) : reportLine(report)) ||
					plainLine(session?.progress?.recentOutput ?? []) ||
					reportLine(text.split("\n"));
		// A report cut to its preview points at the agent's full output; a whole `<output>` may quote a
		// preview of its own, which names no output of this run.
		const fullOutput = reportTag !== "output" ? FULL_OUTPUT.exec(text)?.[1] : undefined;
		const textBody = (status === "failed" && error.length > 0 ? error : report).join("\n").trim() || text.trim();
		const body = structured
			? JSON.stringify(structured, null, 2)
			: fullOutput
				? `${textBody}\n\n…\n\nFull output: \`${fullOutput}\``
				: textBody;
		const model = session?.progress?.resolvedModelIdentity ?? session?.progress?.resolvedModel;
		const details: Receipt = {
			ref: agent,
			kind: "agent",
			name: agent,
			status,
			...(tally && (tally.added || tally.removed) ? { added: tally.added, removed: tally.removed } : {}),
			...(job.endTime !== undefined ? { durationMs: Math.max(0, job.endTime - job.startTime) } : {}),
			...(session?.progress?.cost ? { cost: session.progress.cost } : {}),
			summary: receiptLine(summary),
			...(model ? { model } : {}),
			...(body ? { report: body } : {}),
			...(job.endTime !== undefined ? { run: jobRunKey(job.id, job.endTime) } : {}),
		};
		// The next run's receipt counts its own edits.
		if (tally) {
			tally.added = 0;
			tally.removed = 0;
		}
		this.#host.record({ customType: FLEET_RECEIPT_MESSAGE_TYPE, content: receiptText(details), details });
	}
}
