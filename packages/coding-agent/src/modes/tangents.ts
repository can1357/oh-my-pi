/**
 * Tangents (`/tan`) in Main's transcript (Tern). While a tangent runs, its card rides the
 * transcript's end (the dock's `tangents` slot, {@link TangentsModel}) with the call in flight or
 * the last lines it thinks or writes; once its job ends, its `tan-result` breadcrumb draws the card
 * with the report in full (`ui/transcript/messages/notices`). A `/tan` dispatch draws its card the
 * moment the user sends it ({@link TangentFeed.dispatch}): named by pulsing dots until the small
 * model names its agent, then the agent's own, under the same key so it does not arrive twice.
 *
 * A click on a card's head points the composer at the tangent, as a `/btw` note's does: plain
 * drafts go to it as the user's messages (it revives when parked) until Esc, a press outside the
 * card or another click on its head. When the run such a message started ends, its reply lands at
 * the end of Main's transcript as a card of its own (a display-only `tan-result` row).
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ImageContent } from "@oh-my-pi/pi-ai";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { stripInlineMarkdown } from "../plan-mode/plan-toc";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSessionEvent } from "../session/agent-session-events";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { TanResultDetails } from "../session/transcript/messages";
import type { ObservableSession } from "../task/session-observer-registry";
import { isWaitingOnOwnWork } from "../task/task-details";
import type { TangentsModel } from "../ui/dock/tangents";
import type { TanBody, TanCard, TangentView } from "../ui/fleet/tangent";
import { trayAgentDetail } from "./tray";
import { assistantText } from "./view-model/overlays/copy-targets";

/** Characters of what a tangent thinks or writes its card keeps: about three lines. */
const STREAM_TAIL_CHARS = 320;
/** Running cards shown open; older ones fold to their line until the user opens them. */
const OPEN_CARDS = 2;
/** How long stream deltas coalesce before the cards rebuild (ms). */
const STREAM_COALESCE_MS = 120;
/** A dispatch's card body while its agent is named. */
const STARTING: TanBody = { kind: "idle", text: "Starting…" };

/** What the tangents need from the interactive mode. */
export interface TangentHost {
	/** The main session's job manager, when it has one. */
	jobs(): AsyncJobManagerApi | undefined;
	readonly observers: { getSession(id: string): ObservableSession | undefined };
	/** Agent `id`'s live session, revived when it is parked. */
	revive(id: string): Promise<AgentSessionHandle>;
	/** Send `text` to agent `id` as the user's message. */
	send(id: string, text: string, images?: readonly ImageContent[], richText?: readonly RichTextPart[]): Promise<void>;
	/** Show agent `id`'s chat. */
	open(id: string): void;
	/** Cancel background job `id`. */
	cancelJob(id: string): void;
	/** Run a tray act on agent `id` (`tray.retry`, `tray.stop`). */
	trayAct(act: string, id: string): void;
	/** Draw a settled card at the end of Main's transcript and keep it in the session. */
	record(details: TanResultDetails): void;
	/** Copy a report to the clipboard. */
	copy(text: string): void;
}

/** A `/tan` dispatch's card while its agent is named ({@link TangentFeed.dispatch}). */
export interface TanDispatch extends Disposable {
	/** Hand the card to agent `id`, whose `/tan` job now runs. Disposed without it, the card goes. */
	start(id: string): void;
}

/** A watched tangent session: what it streams and its run. */
interface Live {
	readonly session: AgentSessionHandle;
	/** Its subscriptions' unsubscribers. */
	readonly offs: (() => void)[];
	running: boolean;
	/** When its current run started (epoch ms). */
	start: number;
	/** The agent message its current run was woken with; cleared when the run ends. */
	request?: string;
	/** The text block it is writing, as it streams; cleared when a call starts or the run ends. */
	stream?: { readonly phase: "thinking" | "writing"; readonly text: string };
}

/** A message the user sent a tangent from Main: its run's reply gets a card. */
interface Asked {
	readonly text: string;
	/** A run started after it was sent (or one was under way, which takes it as a steer). */
	ran: boolean;
}

/** The body of a message another agent sent the session `message` is in; undefined for any other message. */
function agentRequest(message: AgentMessage): string | undefined {
	if (message.role !== "custom" || message.customType !== "irc:incoming" || !isRecord(message.details))
		return undefined;
	const body = message.details.message;
	return typeof body === "string" ? body : undefined;
}

/** `text` on one line. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The last {@link STREAM_TAIL_CHARS} of streamed `text` as plain prose, cut at a word. */
function streamTail(text: string): string {
	const flat = stripInlineMarkdown(oneLine(sanitizeText(text.slice(-2 * STREAM_TAIL_CHARS))));
	if (flat.length <= STREAM_TAIL_CHARS) return flat;
	const cut = flat.slice(-STREAM_TAIL_CHARS);
	const word = cut.indexOf(" ");
	return `…${word < 0 ? cut : cut.slice(word + 1)}`;
}

/** See the module docs. */
export class TangentFeed {
	readonly #host: TangentHost;
	readonly #model: TangentsModel;
	readonly #focus = signal<string | undefined>(undefined);
	/** Tangents this process knows: `/tan` jobs' agents and tangents the user clicked. */
	readonly #known = new Set<string>();
	readonly #live = new Map<string, Live>();
	readonly #asked = new Map<string, Asked>();
	/** Running cards the user folded, and auto-folded ones the user opened. */
	readonly #folded = new Set<string>();
	readonly #opened = new Set<string>();
	/** `/tan` dispatches naming their agent, by card key. */
	readonly #dispatches = new Map<string, { readonly work: string; readonly start: number }>();
	/** The card key of each agent a dispatch's card went to. */
	readonly #keys = new Map<string, string>();
	#dispatched = 0;
	#timer: NodeJS.Timeout | undefined;

	constructor(host: TangentHost, model: TangentsModel) {
		this.#host = host;
		this.#model = model;
		model.onAction = (act, id) => this.act(act, id);
	}

	/** The tangent the composer talks to (reactive). */
	readonly focused: Accessor<string | undefined> = () => this.#focus();

	/** What settled cards in the transcript read ({@link TangentView}). */
	readonly view: TangentView = {
		focused: this.focused,
		act: (act, id) => this.act(act, id),
		copy: text => this.#host.copy(text),
	};

	/** Whether agent `id` is a tangent: its replies get cards, not receipts. */
	knows(id: string): boolean {
		return this.#known.has(id);
	}

	/** Rebuild the cards soon (stream deltas coalesce). */
	schedule(): void {
		if (this.#timer) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.refresh();
		}, STREAM_COALESCE_MS);
		this.#timer.unref?.();
	}

	/**
	 * Draw the card of a `/tan` dispatch of `work` started at `start` (epoch ms) before its agent
	 * has a name; {@link TanDispatch.start} hands it to the agent.
	 */
	dispatch(work: string, start: number): TanDispatch {
		// No agent id holds a colon.
		const key = `tan:${++this.#dispatched}`;
		this.#dispatches.set(key, { work, start });
		this.refresh();
		const settle = (id?: string): void => {
			if (!this.#dispatches.delete(key)) return;
			if (id !== undefined) this.#keys.set(id, key);
			this.refresh();
		};
		return { start: settle, [Symbol.dispose]: () => settle() };
	}

	/** Rebuild the cards from the jobs, the observers and the watched sessions. */
	refresh(): void {
		const now = Date.now();
		const jobs = this.#jobs();
		this.#watchSessions();
		const runs: { key: string; id?: string; start: number; work: string }[] = [];
		for (const id of this.#known) {
			const job = jobs.get(id);
			const live = this.#live.get(id);
			const key = this.#keys.get(id) ?? id;
			if (job) runs.push({ key, id, start: job.startTime, work: job.request ?? "" });
			else if (live?.running) {
				runs.push({ key, id, start: live.start, work: this.#asked.get(id)?.text ?? live.request ?? "" });
			}
		}
		for (const [key, { work, start }] of this.#dispatches) runs.push({ key, start, work });
		runs.sort((a, b) => a.start - b.start);
		const focus = this.#focus.peek();
		this.#model.cards.set(
			runs.map(({ key, id, start, work }, index): TanCard => {
				const age = Math.max(0, now - start);
				if (id === undefined) {
					return {
						key,
						status: "running",
						work: oneLine(work),
						age,
						body: STARTING,
						folded: false,
						focused: false,
					};
				}
				return {
					key,
					id,
					status: "running",
					work: oneLine(work),
					age,
					body: this.#body(id, now),
					folded: this.#folded.has(id) || (index < runs.length - OPEN_CARDS && !this.#opened.has(id)),
					focused: focus === id,
				};
			}),
		);
	}

	/** Run a card's act (`tan.<verb>`) on tangent `id`. */
	act(act: string, id: string): void {
		if (!id) return;
		switch (act) {
			case "tan.focus":
				this.#known.add(id);
				this.#focus.set(this.#focus.peek() === id ? undefined : id);
				break;
			case "tan.blur":
				// Tern sends one per press outside the card: only the card still focused lets go.
				if (this.#focus.peek() !== id) return;
				this.#focus.set(undefined);
				break;
			case "tan.fold":
				this.#folded.add(id);
				this.#opened.delete(id);
				break;
			case "tan.expand":
				this.#folded.delete(id);
				this.#opened.add(id);
				break;
			case "tan.open":
				this.#host.open(id);
				return;
			case "tan.stop": {
				const job = this.#jobs().get(id);
				if (job) this.#host.cancelJob(job.id);
				else this.#host.trayAct("tray.stop", id);
				return;
			}
			case "tan.retry":
				this.#host.trayAct("tray.retry", id);
				return;
			default:
				return;
		}
		this.refresh();
	}

	/** Esc while the composer talks to a tangent: back to Main; false when it talks to none. */
	handleEscape(): boolean {
		if (this.#focus.peek() === undefined) return false;
		this.#focus.set(undefined);
		this.refresh();
		return true;
	}

	/**
	 * Send a draft to the tangent the composer talks to, as the user's message. It is watched
	 * before the message starts its run, so the run's reply gets a card; nothing is sent while the
	 * composer talks to no tangent.
	 */
	async submit(text: string, images?: readonly ImageContent[], richText?: readonly RichTextPart[]): Promise<void> {
		const id = this.#focus.peek();
		if (id === undefined) return;
		this.#asked.set(id, { text, ran: this.#live.get(id)?.running === true });
		try {
			this.#watch(id, await this.#host.revive(id));
			await this.#host.send(id, text, images, richText);
		} catch (error) {
			this.#asked.delete(id);
			throw error;
		}
	}

	dispose(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		for (const id of this.#live.keys()) this.#unwatch(id);
	}

	/** The running `/tan` jobs by agent; every `/tan` job's agent becomes known. */
	#jobs(): Map<string, AsyncJob> {
		const running = new Map<string, AsyncJob>();
		for (const job of this.#host.jobs()?.getAllJobs() ?? []) {
			if (job.request === undefined || job.agentId === undefined) continue;
			this.#known.add(job.agentId);
			if (job.status === "running") running.set(job.agentId, job);
		}
		return running;
	}

	/** Watch the live session of every known tangent, and let go of sessions that went. */
	#watchSessions(): void {
		const registry = AgentRegistry.global();
		for (const id of this.#known) {
			const session = registry.get(id)?.session ?? undefined;
			if (session) this.#watch(id, session);
			else this.#unwatch(id);
		}
	}

	#watch(id: string, session: AgentSessionHandle): void {
		if (this.#live.get(id)?.session === session) return;
		this.#unwatch(id);
		const running = session.runStartedAt !== undefined;
		// Under way already: what it was last asked, unless the user asked it in its own chat.
		const asked = running
			? session.messages.findLast(message => message.role === "user" || agentRequest(message) !== undefined)
			: undefined;
		const live: Live = {
			session,
			offs: [],
			running,
			start: session.runStartedAt ?? Date.now(),
			request: asked && agentRequest(asked),
		};
		this.#live.set(id, live);
		live.offs.push(
			session.subscribe(event => this.#onEvent(live, event)),
			session.subscribeRunState(state => this.#onRunState(id, live, state)),
		);
	}

	#unwatch(id: string): void {
		const live = this.#live.get(id);
		if (!live) return;
		for (const off of live.offs) off();
		this.#live.delete(id);
	}

	#onEvent(live: Live, event: AgentSessionEvent): void {
		if (event.type === "tool_execution_start") {
			live.stream = undefined;
			this.schedule();
			return;
		}
		if (event.type === "message_start") {
			// The run's first message woke it; later ones steer it.
			const request = live.request === undefined ? agentRequest(event.message) : undefined;
			if (request === undefined) return;
			live.request = request;
			this.schedule();
			return;
		}
		if (event.type !== "message_update" || event.message.role !== "assistant") return;
		// Optional at runtime: a replayed content update carries no stream event.
		const update: AssistantMessageEvent | undefined = event.assistantMessageEvent;
		if (!update) return;
		switch (update.type) {
			case "thinking_start":
			case "thinking_delta":
			case "text_start":
			case "text_delta": {
				const block = update.partial.content[update.contentIndex];
				if (block?.type === "thinking") live.stream = { phase: "thinking", text: block.thinking };
				else if (block?.type === "text") live.stream = { phase: "writing", text: block.text };
				else return;
				break;
			}
			case "toolcall_start":
				live.stream = undefined;
				break;
			default:
				return;
		}
		this.schedule();
	}

	#onRunState(id: string, live: Live, state: "running" | "idle"): void {
		const asked = this.#asked.get(id);
		if (state === "running") {
			if (!live.running) live.start = live.session.runStartedAt ?? Date.now();
			live.running = true;
			if (asked) asked.ran = true;
		} else {
			live.running = false;
			live.stream = undefined;
			live.request = undefined;
			if (asked?.ran) {
				this.#asked.delete(id);
				// A message to a tangent still on its `/tan` job steers it: the job's report answers.
				if (!this.#jobs().has(id)) this.#recordReply(id, live, asked);
			}
		}
		this.schedule();
	}

	/** The card of the reply a message from Main got: its last answer, and what its run took. */
	#recordReply(id: string, live: Live, asked: Asked): void {
		const now = Date.now();
		const reply = live.session.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		const failed = reply?.stopReason === "error";
		const text = (reply && assistantText(reply)) ?? "";
		const errorText = reply?.errorMessage;
		// The observer's numbers are this run's only when it reported during it.
		const session = this.#host.observers.getSession(id);
		const progress = (session?.progressAt ?? 0) >= live.start ? session?.progress : undefined;
		this.#host.record({
			agentId: id,
			work: asked.text,
			failed,
			durationMs: Math.max(0, now - live.start),
			report: failed ? (errorText ?? text) : text,
			...(progress?.cost ? { cost: progress.cost } : {}),
			...(progress?.tokens ? { tokens: progress.tokens } : {}),
		});
	}

	/** What a running card shows under its head: the call in flight, else what it streams. */
	#body(id: string, now: number): TanBody {
		const session = this.#host.observers.getSession(id);
		const active = session?.status === "active";
		if (active) {
			const call = trayAgentDetail(session, now).tail.at(-1);
			if (call?.state === "run") {
				return {
					kind: "call",
					tool: call.tool,
					text: call.text,
					...(call.age !== undefined ? { age: call.age } : {}),
				};
			}
		}
		const stream = this.#live.get(id)?.stream;
		if (stream) return { kind: "stream", phase: stream.phase, text: streamTail(stream.text) };
		if (active && isWaitingOnOwnWork(session.progress)) return { kind: "idle", text: "Waiting on its own work" };
		return { kind: "idle", text: "Working…" };
	}
}
