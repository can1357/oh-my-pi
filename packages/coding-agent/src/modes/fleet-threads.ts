/**
 * The fleet's threads in the transcript (see `ui/fleet`):
 *
 * - **Unfold.** {@link FleetThreads.open} (the tray feed's `tray.thread`, and a mention's
 *   `fleet.open` when its item has no chat to open) unfolds an agent at the row of the task
 *   card that spawned it (`open`, `reveal` and the thread children), or a background job's own
 *   tool card with its Cancel / Re-run; false when this transcript has neither, so the tray falls
 *   back to an agent's peek or a job's sheet.
 * - **States.** What the tray feed knows of every agent it showed and every background job it
 *   followed, remembered once the feed lets go of it: prose mentions become chips
 *   ({@link FleetThreads.marks}), the composer's address shows the addressee's state.
 * - **Receipts.** A background job of the main agent (a background subagent's, or a command's)
 *   that settles leaves an `omp.fleet.receipt` row, drawn at once and recorded in the session
 *   as a display-only message (never in the model's context).
 */
import { type Accessor, batch, createRoot, effect, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan, TspTrayStatus } from "@oh-my-pi/pi-wire";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { magicKeywordRanges } from "../session/magic-keywords";
import { structuredReport, structuredSummary } from "../task/report-summary";
import type { ObservableSession } from "../task/session-observer-registry";
import { isTaskToolDetails, type TaskToolDetails } from "../task/task-details";
import type { Addressee } from "../ui/composer/address";
import { isActive, type TrayAgentItem, type TrayItem, type TrayJob, trayDoingText } from "../ui/dock/tray";
import { jobThreadButtons, receiptLine, receiptText } from "../ui/fleet/thread";
import {
	type AgentThread,
	FLEET_RECEIPT_MESSAGE_TYPE,
	type FleetSentDetails,
	jobRunKey,
	type Receipt,
	type FleetView,
	type JobRun,
} from "../ui/fleet/types";
import type { ToolCall } from "../ui/transcript/tool-block";
import { plainLine, trayAgentDetail } from "./tray";

/** Output lines an unfolded agent shows. */
const THREAD_OUT_LINES = 4;
/** Shortest agent or job name prose mentions mark (shorter ones read as words). */
const MENTION_MIN_LENGTH = 3;

/** A fleet item as last seen. */
interface Known {
	readonly kind: "agent" | "job";
	readonly status: TspTrayStatus;
}

/** A display-only message for the session transcript. */
export interface FleetRow {
	readonly customType: string;
	readonly content: string;
	readonly details: Receipt | FleetSentDetails;
}

/** What the fleet's threads need from the interactive mode. */
export interface FleetThreadsHost {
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
	readonly transcript: Accessor<unknown>;
	/** The tool calls the shown transcript holds, in order. */
	toolCalls(): Iterable<ToolCall>;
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

/** A markdown heading (`## Files changed`): a section's name, not what was done. */
const HEADING_LINE = /^\s{0,3}#{1,6}\s/;

/** Where a task result cut to its preview keeps the whole output (`<preview full-output="agent://…">`). */
const FULL_OUTPUT = /<preview\b[^>]*\bfull-output="([^"]+)"/;

/**
 * The lines inside the first of `tags` that holds text in a task result's
 * envelope (`<output>`, `<preview>`, `<error>`: `task-summary.md`); none when
 * `text` is no envelope.
 */
function envelope(text: string, tags: readonly string[]): string[] {
	for (const tag of tags) {
		const body = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(text)?.[1];
		if (body?.trim()) return body.split("\n");
	}
	return [];
}

/** What a receipt says of `lines` (an agent's report): its first line that says something and is no heading, plainly. */
function summaryLine(lines: readonly string[]): string {
	return plainLine(lines.filter(line => !HEADING_LINE.test(line))) || plainLine(lines);
}

/** Whether `details` (a task call's result) spawned agent `id` at its top level. */
function spawnsAgent(details: TaskToolDetails, id: string): boolean {
	return details.results.some(result => result.id === id) || (details.progress ?? []).some(p => p.id === id);
}

/** The background job a tool card's result started, if any (`details.async.jobId`). */
function cardJobId(call: ToolCall): string | undefined {
	const details = untrack(() => call.facts.result())?.details;
	if (typeof details !== "object" || details === null || !("async" in details)) return undefined;
	const async = details.async;
	if (typeof async !== "object" || async === null || !("jobId" in async)) return undefined;
	return typeof async.jobId === "string" ? async.jobId : undefined;
}

/** A job id that cannot be a plain word: it holds a digit or a `-` (`test-1`, `bg_4`, `bun-test`). */
const JOB_ID_SHAPE = /[\d-]/;

/** A Markdown link or image, its text and destination together. */
const MARKDOWN_LINK = /!?\[[^\]\n]*\]\([^)\n]*\)/g;

/**
 * The fleet marks of Markdown `text`: one `agent://<id>` or `job://<id>` span with its state and
 * exact range per standalone prose mention of a known item's id (Main, ids under three characters
 * and job ids with no digit or `-`, which read as words, never), in text order; undefined when it
 * mentions none.
 * Mentions inside a word, a path or URL, code, HTML, a Markdown link or a `taken` mark's range
 * stay unmarked, and where ids overlap the longest earliest one wins. The range keeps the renderer
 * from re-finding the id inside a longer word (`run` in "running").
 */
export function fleetMarks(
	text: string,
	known: ReadonlyMap<string, { readonly kind: "agent" | "job"; readonly status: TspTrayStatus }>,
	taken: readonly TspSpan[] = [],
): TspSpan[] | undefined {
	if (known.size === 0 || text === "") return undefined;
	const refs: string[] = [];
	for (const [ref, item] of known) {
		if (ref === MAIN_AGENT_ID || ref.length < MENTION_MIN_LENGTH) continue;
		// A job id is a slug of its command or title: a bare word (`test`, `build`) is prose.
		if (item.kind === "job" && !JOB_ID_SHAPE.test(ref)) continue;
		refs.push(ref);
	}
	if (refs.length === 0) return undefined;
	// Standalone prose words, as magic keywords are found: never in code, HTML or a path.
	const ranges = magicKeywordRanges(text, refs);
	if (ranges.length === 0) return undefined;
	const links = text.includes("](") ? [...text.matchAll(MARKDOWN_LINK)] : [];
	let out: TspSpan[] | undefined;
	let end = 0;
	for (const { from, to, word } of ranges.sort((a, b) => a.from - b.from || b.to - a.to)) {
		if (from < end || links.some(link => from < link.index + link[0].length && to > link.index)) continue;
		if (taken.some(mark => mark.from !== undefined && mark.to !== undefined && from < mark.to && to > mark.from))
			continue;
		const item = known.get(word)!;
		(out ??= []).push({ t: word, from, to, href: `${item.kind}://${word}`, status: item.status });
		end = to;
	}
	return out;
}

/** An agent's edits so far: lines added and removed, counted once per finished call. */
interface EditTally {
	readonly seen: Set<string>;
	added: number;
	removed: number;
}

/** See the module docs. */
export class FleetThreads implements FleetView {
	readonly #host: FleetThreadsHost;
	/** Unfolded agents: their reveal counters. */
	readonly #open = signal<ReadonlyMap<string, number>>(new Map());
	/** Job cards unfolded as threads. */
	readonly #jobThreads = new Map<string, { readonly call: ToolCall; reveal: number }>();
	/** Bumped while anything is unfolded, on every observer change: the threads read live sessions. */
	readonly #tick = signal(0);
	/** Bumped on every job manager change: {@link FleetThreads.job} reads live jobs. */
	readonly #jobsTick = signal(0);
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
	/** Job runs ({@link jobRunKey}) whose receipt this transcript draws: noted as each is drawn, cleared before a replay. */
	readonly #receipted = new Set<string>();
	readonly #edits = new Map<string, EditTally>();
	readonly #disposers: (() => void)[] = [];

	constructor(host: FleetThreadsHost) {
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
			// A click's route follows the tray's cards, the shown transcript's cards and which jobs exist.
			effect(() => {
				this.#known();
				this.#items();
				this.#host.transcript();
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
		for (const dispose of this.#disposers.splice(0)) dispose();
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
			live: status !== undefined && isActive(status),
		};
	}

	marks(text: string, taken?: readonly TspSpan[]): readonly TspSpan[] | undefined {
		return fleetMarks(text, this.#reachable(), taken);
	}

	openMention(ref: string): void {
		this.#host.act("fleet.open", ref);
	}

	receipted(run: string): boolean {
		return this.#receipted.has(run);
	}

	noteReceipt(run: string): void {
		this.#receipted.add(run);
	}

	/** Forget every receipt noted: the transcript is about to be replayed, which notes the ones it draws again. */
	forgetReceipts(): void {
		this.#receipted.clear();
	}

	job(id: string): JobRun | undefined {
		this.#jobsTick();
		const job = this.#host.jobs()?.getJob(id);
		if (!job) return undefined;
		const output =
			job.status === "running" ? job.progressText : (job.resultText ?? job.errorText ?? job.progressText);
		const exitCode = job.latestDetails?.exitCode;
		return {
			status: job.status,
			output: output ?? "",
			...(typeof exitCode === "number" ? { exitCode } : {}),
			durationMs: Math.max(0, (job.endTime ?? this.#host.now()) - job.startTime),
		};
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
		const card = this.#jobThreads.get(ref)?.call ?? this.#jobCard(ref);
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

	/** The task card that spawned agent `id`: its observer's parent call, else the card listing it. */
	#taskCard(id: string): ToolCall | undefined {
		const parent = this.#host.observers.getSession(id)?.parentToolCallId;
		let listing: ToolCall | undefined;
		for (const call of this.#host.toolCalls()) {
			if (call.name !== "task") continue;
			if (parent !== undefined && call.id === parent) return call;
			const details = untrack(() => call.facts.result())?.details;
			if (isTaskToolDetails(details) && spawnsAgent(details, id)) listing = call;
		}
		return listing;
	}

	#jobCard(id: string): ToolCall | undefined {
		for (const call of this.#host.toolCalls()) if (cardJobId(call) === id) return call;
		return undefined;
	}

	#onObservers(): void {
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
		for (const call of progress.recentTools) {
			if (!call.added && !call.removed) continue;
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
			if (job.foreground || job.request !== undefined || agent === undefined) continue;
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
		const report = envelope(text, ["output", "preview"]);
		const error = envelope(text, ["error"]);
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
				? why || summaryLine(error) || summaryLine(report) || summaryLine(text.split("\n"))
				: checkNote ||
					(structured ? structuredSummary(structured) : summaryLine(report)) ||
					plainLine(session?.progress?.recentOutput ?? []) ||
					summaryLine(text.split("\n"));
		// A report cut to its preview points at the agent's full output.
		const fullOutput = FULL_OUTPUT.exec(text)?.[1];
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
