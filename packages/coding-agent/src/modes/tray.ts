/**
 * The tray: on a native host whose `hello` advertises `tray`, a row of live
 * cards over the composer, one per running subagent, in place of the HUD
 * pill (background jobs are the job lines', `ui/dock/jobs`; here they only
 * have lanes in the Tape). The status row above it is its header (its caption
 * while the main agent is idle). Tern owns selection, paging and motion; this module owns the
 * data, the words, the cards' order (which Tern's cards, scrubber and dots all follow), and which
 * card is looked at closer.
 *
 * {@link buildTrayItems} turns plain inputs into flat item faces; the
 * describers turn faces into nodes; {@link Tray} keeps what the faces need to
 * remember (when an agent last acted, dismissed cards, the peek, the focus
 * counter) and memoises each card's node by its face, so an unchanged card is
 * the same node reference and the reconciler skips it.
 */
import * as path from "node:path";
import {
	type TspFleetTarget,
	type TspTapeCommand,
	type TspTapeState,
	type TspTrayMain,
	type TspTrayStatus,
	toolIntentLabel,
} from "@oh-my-pi/pi-wire";
import { hubModel } from "../ui/overlays/pickers/agent-hub-model";
import {
	isActive,
	type TapeLane,
	type TapeSpan,
	type TapeView,
	type TrayAgentDetail,
	type TrayAgentItem,
	type TrayDoing,
	type TrayDoneEntry,
	type TrayDoneItem,
	type TrayEvent,
	type TrayItem,
	type TrayJob,
	type TrayModel,
	trayDoingText,
} from "../ui/dock";
import { formatCost } from "./view-model/overlays/agent-hub-renderer";
import { type AgentRecordLike, MAIN_AGENT_ID } from "../registry/agent-hub-types";
import type { ObservableSession } from "../task/session-observer-registry";
import {
	cardLine,
	HomeTextMemo,
	plainLine,
	previewLine,
	shortenEmbeddedPaths,
	shortenToolArgumentPaths,
	TRUNCATE_LENGTHS,
} from "../utils/render-utils";
import { replaceTabs } from "../utils/text-width";
import { tapeHighlight, traceCommands } from "../tools/shell-commands";
import { jobDisplayLabel } from "../async/job-label";
import { type AgentProgress, isWaitingOnOwnWork } from "../task/task-details";
import { formatCount, formatDuration, formatNumber, sanitizeText, tryParseJson } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async";
import { agentRunOf } from "../async/job-control";
import type { IrcBusApi } from "../irc/bus";
import type { AsyncJobSnapshot } from "../session/agent-session-types";

/** A running call earns an elapsed marker in the closer look once it outlasts this (as the ANSI live preview's). */
const TRAY_CALL_ELAPSED_MIN_MS = 5000;

/** Operations the closer look lists, ending with the call the agent is inside. */
const TRAY_TAIL_LIMIT = 5;

/** Finished agents the done card names before `+N`. */
const TRAY_DONE_NAMES = 3;

/** Finished agents the done card's closer look lists before `+N earlier`. */
const TRAY_DONE_LIST_LIMIT = 50;

/** Finished agents a quiet tray shows as cards of their own; the done card stands for the rest. */
const TRAY_QUIET_CARD_LIMIT = 48;

/** Spans the Tape keeps per item; the oldest go first. */
const TAPE_SPAN_LIMIT = 400;

/** How often the open Tape's live edge moves. */
const TAPE_TICK_MS = 1000;

/** What the tray is built from; plain data and lookups, so it builds without a live session. */
export interface TrayInput {
	/** The observer registry's sessions, in its order. */
	readonly sessions: readonly ObservableSession[];
	/** The agent registry's refs, in its order. */
	readonly refs: readonly AgentRecordLike[];
	/** Messages waiting for agent `id`. */
	unread(id: string): number;
	/** The newest background job running agent `id`. */
	agentJob(id: string): AsyncJob | undefined;
	/** The session's background jobs that run no agent: the Tape's job lanes, and what a job act is routed by. */
	readonly jobs: readonly AsyncJob[];
	/** Whether a settled job's result reached its owner. */
	consumed(jobId: string): boolean;
	/** False under `display.pinnedAgents: off`: no agent cards, no done card. */
	readonly showAgents: boolean;
	/** Whether focusing agent `ref` can show its transcript (a live session, or one on disk to revive). */
	canOpen(ref: AgentRecordLike): boolean;
	/** Whether the agent has a live session whose model can be changed without opening it. */
	canSwitchModel(id: string): boolean;
	/**
	 * Whether agent `id` is being opened for viewing: reviving it to show its
	 * transcript passes its registry status through `running` without it doing
	 * any work, which the tray must not read as running.
	 */
	reviving(id: string): boolean;
	readonly now: number;
}

/** Where {@link collectTrayInput} reads the tray's data. */
export interface TraySources {
	readonly observers: { getSessions(): ObservableSession[] };
	readonly refs: readonly AgentRecordLike[];
	/** The root job manager. */
	readonly manager: AsyncJobManagerApi | undefined;
	/** The main session's job snapshot (its own jobs). */
	snapshot(): AsyncJobSnapshot | null;
	readonly irc: IrcBusApi | undefined;
	readonly showAgents: boolean;
	/** False where agent transcripts cannot be focused at all (a collab guest). */
	readonly canFocus: boolean;
	/** Live model-switch eligibility, checked by the owner of the actual session handles. */
	canSwitchModel(id: string): boolean;
	/** Agents being opened for viewing (see {@link TrayInput.reviving}). */
	readonly reviving: ReadonlySet<string>;
}

/** The tray's input from the live registries and the main session's jobs. */
export function collectTrayInput(sources: TraySources): TrayInput {
	const { manager, irc } = sources;
	const agentJobs = new Map<string, AsyncJob>();
	for (const job of manager?.getAllJobs() ?? []) {
		const agent = agentRunOf(job);
		const known = agent === undefined ? undefined : agentJobs.get(agent);
		if (agent !== undefined && (!known || known.startTime <= job.startTime)) agentJobs.set(agent, job);
	}
	const jobs: AsyncJob[] = [];
	const snapshot = manager ? sources.snapshot() : null;
	for (const entry of [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])]) {
		const job = entry.agentId === undefined ? manager?.getJob(entry.id) : undefined;
		if (job) jobs.push(job);
	}
	return {
		sessions: sources.observers.getSessions(),
		refs: sources.refs,
		unread: id => irc?.unreadCount(id) ?? 0,
		agentJob: id => agentJobs.get(id),
		jobs,
		consumed: id => manager?.isJobResultConsumed(id) ?? false,
		showAgents: sources.showAgents,
		// Focusing revives through the lifecycle: a live session, or a transcript on disk. Advisors are
		// read-only transcripts that focusing never opens.
		canOpen: ref => sources.canFocus && ref.kind === "sub" && (ref.session !== null || ref.sessionFile !== null),
		canSwitchModel: sources.canSwitchModel,
		reviving: id => sources.reviving.has(id),
		now: Date.now(),
	};
}

/** What the tray remembers about one agent between builds. */
interface AgentMemory {
	live: boolean;
	start: number;
	acted: number;
	duration: number | undefined;
}

/** State {@link buildTrayItems} carries between builds. */
export class TrayMemory {
	/** Card keys the user dismissed. */
	readonly dismissed = new Set<string>();
	readonly agents = new Map<string, AgentMemory>();
	/** The done card's last entries, so an unchanged list keeps its array. */
	doneEntries: readonly TrayDoneEntry[] | undefined;
	/**
	 * Each agent's place, pinned the first time the tray sees it: its creation
	 * time (spawn order; an agent restored from disk by when it was made), then
	 * the order it was seen in. Nothing that happens to an agent later moves it
	 * within its group (live or settled, see {@link buildTrayItems}).
	 */
	readonly places = new Map<string, { at: number; seq: number }>();
	#seq = 0;
	/**
	 * How each finished agent ended, as first seen settled: reopening a killed
	 * agent to view it registers it `parked`, which must not turn its stopped
	 * dot into a done one. Forgotten when it runs again.
	 */
	readonly settled = new Map<string, "done" | "failed" | "stopped">();
	/** What each item did over time, by card key, for the Tape. */
	readonly tape = new Map<string, TapeLog>();
	/** Card text derived from an agent's inputs, by derivation and agent (see {@link derive}). */
	readonly #derived = new Map<string, { deps: readonly unknown[]; value: unknown; build: number }>();
	#build = 0;

	/** Agent `id`'s pinned place (see {@link places}), pinning it at `at` on first sight. */
	place(id: string, at: number): { at: number; seq: number } {
		let place = this.places.get(id);
		if (!place) {
			place = { at, seq: this.#seq++ };
			this.places.set(id, place);
		}
		return place;
	}

	/**
	 * `derive()`, remembered under `key` while each of `deps` (every input it reads) stays the same
	 * value or object: an agent's observer snapshot and registry facts are replaced, never edited, so
	 * an agent nothing happened to since the last build keeps its text without deriving it again.
	 */
	derive<T>(key: string, deps: readonly unknown[], derive: () => T): T {
		const known = this.#derived.get(key);
		if (known && known.deps.length === deps.length && known.deps.every((dep, i) => Object.is(dep, deps[i]))) {
			known.build = this.#build;
			return known.value as T;
		}
		const value = derive();
		this.#derived.set(key, { deps, value, build: this.#build });
		return value;
	}

	/** End a build: forget what it did not derive (agents gone, or no longer shown that way). */
	sweep(): void {
		for (const [key, entry] of this.#derived) if (entry.build !== this.#build) this.#derived.delete(key);
		this.#build++;
	}

	/**
	 * The tray is no longer shown, so no build sweeps what the last one derived: forget it now. Each
	 * derivation (`outcome:`, `model:`, `task:`, `done:`) keeps the agent's progress frame among its
	 * dependencies, which would keep a run that ends meanwhile, with its run data, reachable from here;
	 * the next build derives the text again from the rows it reads then.
	 */
	release(): void {
		this.#derived.clear();
	}
}

/** What an agent did over time, as the Tape shows it; see {@link recordAgent}. */
interface TapeLog {
	/** Closed spans, in the order they closed. */
	readonly spans: TapeSpan[];
	/** The call it runs now, open. */
	call:
		| {
				readonly tool: string;
				readonly t0: number;
				readonly label: string;
				readonly target?: TspFleetTarget;
				readonly commands?: readonly TspTapeCommand[];
		  }
		| undefined;
	/** When the newest recorded call ended (a call seen only once it ended began no earlier). */
	lastEnd: number;
	/**
	 * The progress frame last read, so an unchanged one is not read again. Weak: the observer's row holds
	 * the frame while it is current, and an ended run's frame (with its run data) must not outlive it here.
	 */
	progress: WeakRef<AgentProgress> | undefined;
	/** How it ended, once recorded; cleared when it runs again. */
	settled: TspTrayStatus | undefined;
}

/** Whether the registry says `ref` is a subagent at work (not merely being revived to be viewed). */
function registryRunning(input: TrayInput, ref: AgentRecordLike | undefined): boolean {
	return ref?.kind === "sub" && ref.status === "running" && !input.reviving(ref.id);
}

/** The card state an agent's observer session and registry ref add up to; undefined when it gets no card of that kind. */
function agentStatus(session: ObservableSession | undefined, running: boolean): TspTrayStatus | undefined {
	const pending = session?.status === "active" && session.progress?.status === "pending";
	// The registry also hears agents a message woke or revived, which the observer never sees start.
	if (running) return pending ? "queued" : "running";
	switch (session?.status) {
		case "active":
			return pending ? "queued" : "running";
		case "completed":
			return "done";
		case "failed":
			return "failed";
		case "aborted":
			return "stopped";
		default:
			return undefined;
	}
}

/**
 * The memo in `memos` for `key`, made on first use: card text is rebuilt for every agent on every
 * refresh, so each derivation runs once per distinct source instead.
 */
function memoFor<K>(memos: Map<K, HomeTextMemo>, key: K, derive: (source: string, key: K) => string): HomeTextMemo {
	let memo = memos.get(key);
	if (!memo) {
		memo = new HomeTextMemo(source => derive(source, key));
		memos.set(key, memo);
	}
	return memo;
}

/** {@link line}'s memos, by width. */
const lineMemos = new Map<number, HomeTextMemo>();

/** One line of model-written or tool text, sanitised for a card. */
function line(value: string, width: number = TRUNCATE_LENGTHS.CONTENT): string {
	return memoFor(lineMemos, width, cardLine).get(value);
}

/** The first non-blank line of `value`. */
function firstLine(value: string): string {
	return value.split("\n").find(part => part.trim().length > 0) ?? "";
}

/** {@link plainLine} of multi-line `text`, memoised by it. */
const plainTexts = new HomeTextMemo(text => plainLine(text.split("\n")));

/**
 * What a finished agent last said: its newest output line (the observer keeps
 * them newest first), else, for one restored from disk, its saved summary
 * (while an agent runs the registry's `activity` is its latest gist, not a
 * summary), else what it was asked to do.
 */
function outcomeLine(session: ObservableSession | undefined, ref: AgentRecordLike | undefined): string {
	const progress = session?.progress;
	const said = progress?.recentOutput.length
		? plainLine(progress.recentOutput)
		: session || !ref?.activity
			? ""
			: plainTexts.get(ref.activity);
	if (said) return said;
	const asked = session?.description ?? progress?.description ?? progress?.assignment;
	return asked ? plainTexts.get(asked) : "";
}

/** Agent `id`'s {@link outcomeLine}, derived again only once what it reads changed. */
function agentOutcome(
	memory: TrayMemory,
	id: string,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
): string {
	return memory.derive(
		`outcome:${id}`,
		[session !== undefined, session?.progress, session?.description, ref?.activity],
		() => outcomeLine(session, ref),
	);
}

/** {@link callDetail} of a call's intent. */
const intentDetails = new HomeTextMemo(intent =>
	previewLine(shortenEmbeddedPaths(replaceTabs(toolIntentLabel(intent))), TRUNCATE_LENGTHS.CONTENT),
);
/** {@link callDetail} of a call's arguments, by argument key. */
const argsDetails = new Map<string | undefined, HomeTextMemo>();

function deriveArgsDetail(args: string, argsKey: string | undefined): string {
	return previewLine(shortenToolArgumentPaths(replaceTabs(args), argsKey), TRUNCATE_LENGTHS.CONTENT);
}

/** A call's detail as the ANSI live preview words it: its own intent, else its arguments, paths shortened. */
function callDetail(intent: string | undefined, args: string | undefined, argsKey: string | undefined): string {
	if (intent) return intentDetails.get(intent);
	if (args) return memoFor(argsDetails, argsKey, deriveArgsDetail).get(args);
	return "";
}

/** A card line that names no call. */
function plainDoing(text: string): TrayDoing {
	return { tool: "", text, added: 0, removed: 0, callFailed: false };
}

/** A tool's name as a card's verb: `edit` → `Edit`, `ast_grep` → `Ast grep`. */
const callVerbs = new HomeTextMemo(tool => {
	const words = line(tool.replace(/_+/g, " "), TRUNCATE_LENGTHS.SHORT);
	return words.charAt(0).toUpperCase() + words.slice(1);
});

/** {@link callSubject}'s memos, by argument key. */
const callSubjects = new Map<string | undefined, HomeTextMemo>();

function deriveCallSubject(args: string, argsKey: string | undefined): string {
	const text = replaceTabs(args);
	const shown =
		argsKey === "path" || argsKey === "file_path"
			? text
					.split(", ")
					.map(file => path.basename(file) || file)
					.join(", ")
			: shortenToolArgumentPaths(text, argsKey);
	return previewLine(shown, TRUNCATE_LENGTHS.CONTENT);
}

/** What a call acts on, for a card: the file names a path argument lists, else the argument. */
function callSubject(args: string | undefined, argsKey: string | undefined): string {
	return args ? memoFor(callSubjects, argsKey, deriveCallSubject).get(args) : "";
}

/** A call as a card's line; a finished one carries the lines it changed, or its failure. */
function callDoing(
	tool: string,
	args: string | undefined,
	argsKey: string | undefined,
	outcome?: { readonly added?: number; readonly removed?: number; readonly isError?: boolean },
): TrayDoing {
	return {
		tool: callVerbs.get(tool),
		text: callSubject(args, argsKey),
		added: outcome?.added ?? 0,
		removed: outcome?.removed ?? 0,
		callFailed: outcome?.isError === true,
	};
}

/**
 * What a running agent is doing: the call it runs, else the call it is writing, else its last
 * call (reasoning and prose between calls leave it shown); before its first call, a word.
 */
function runningDoing(progress: AgentProgress | undefined, activity: string | undefined): TrayDoing {
	const current = progress?.currentTool;
	if (current) return callDoing(current, progress.currentToolArgs, progress.currentToolArgsKey);
	const streaming = progress?.streaming;
	if (streaming?.kind === "call") return callDoing(streaming.tool, streaming.args, streaming.argsKey);
	const recent = progress?.recentTools[0];
	if (recent) return callDoing(recent.tool, recent.args, recent.argsKey, recent);
	return plainDoing(activity ? line(activity) : "Thinking");
}

function agentDoing(
	memory: TrayMemory,
	id: string,
	status: TspTrayStatus,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
	job: AsyncJob | undefined,
): TrayDoing {
	const progress = session?.progress;
	switch (status) {
		case "queued":
			return plainDoing("Queued");
		case "running":
			// A revived agent's observer snapshot is its previous run's; the registry's gist is current.
			return runningDoing(session?.status === "active" ? progress : undefined, ref?.activity);
		case "done":
			return plainDoing(agentOutcome(memory, id, session, ref) || "Done");
		case "failed":
			return plainDoing(agentFailure(session, job) || "Failed");
		default:
			return plainDoing("Stopped");
	}
}

/** Why an agent's run failed, as one line (`error[E0425] cpu.rs:652`); empty when nothing says. */
function agentFailure(session: ObservableSession | undefined, job: AsyncJob | undefined): string {
	const error = job?.errorText ?? session?.progress?.retryFailure?.errorMessage;
	return error ? line(firstLine(error)) : "";
}

/**
 * `sonnet-5.5 · low`: what a queued or running agent with a live session runs on now, as its
 * composer names it (a `/switch` shows at once), else the model that produced its work. Settled
 * cards name {@link servedModel}.
 */
function agentModel(session: ObservableSession | undefined, ref: AgentRecordLike | undefined): string {
	const model = ref?.session?.model;
	if (model) {
		const level = model.thinking ? ref?.session?.thinkingLevel : undefined;
		const shown = level !== undefined && level !== "off" && level !== "inherit" ? level : undefined;
		const text = sanitizeText(model.id);
		return line(shown ? `${text} · ${shown}` : text, TRUNCATE_LENGTHS.TITLE);
	}
	return servedModel(session, ref);
}

/**
 * `sonnet-5.5 · low`: the model that produced the agent's work, whatever its session points at now;
 * after an explicit pick that has not answered yet, the pick and that model (`gpt-5.6-sol · high (was sonnet-5.5)`).
 */
function servedModel(session: ObservableSession | undefined, ref: AgentRecordLike | undefined): string {
	// An agent only the observer knows gets a stand-in ref, so its badge resolves the same way.
	const record: AgentRecordLike | undefined =
		ref ??
		(session && {
			id: session.id,
			displayName: session.id,
			kind: "sub",
			status: "running",
			session: null,
			sessionFile: session.sessionFile ?? null,
			createdAt: session.lastUpdate,
			lastActivity: session.lastUpdate,
		});
	const chip = record && hubModel(record, session);
	if (!chip) return "";
	// The level it ran at, not the one its session holds now (the chip's fallback for a selector without one).
	// A pick that has not answered yet runs at the level its session holds.
	const served = chip.was === undefined ? session?.progress?.resolvedThinkingLevel : undefined;
	const level = served ? (served !== "off" && served !== "inherit" ? served : undefined) : chip.level;
	const text = level ? `${chip.text} · ${level}` : chip.text;
	return line(chip.was === undefined ? text : `${text} (was ${chip.was})`, TRUNCATE_LENGTHS.TITLE);
}

/**
 * Agent `id`'s model badge: {@link agentModel} while it is `live`, else {@link servedModel};
 * derived again only once what those read changed.
 */
function cardModel(
	memory: TrayMemory,
	id: string,
	live: boolean,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
): string {
	const handle = ref?.session;
	return memory.derive(
		`model:${id}`,
		[live, session?.progress, ref?.history, handle?.model, handle?.thinkingLevel, handle?.servingModel],
		() => (live ? agentModel(session, ref) : servedModel(session, ref)),
	);
}

/** `22%` (context fill) when known, else `12K tok`; empty when neither is. */
function agentStats(progress: AgentProgress | undefined): string {
	if (!progress) return "";
	const { contextTokens, contextWindow, tokens } = progress;
	if (contextTokens !== undefined && contextWindow) return `${Math.round((contextTokens / contextWindow) * 100)}%`;
	return tokens > 0 ? `${formatNumber(tokens)} tok` : "";
}

/**
 * What a card calls agent `id`: its id, the unique name the agent was spawned
 * under (the registry's display name is its type, shared by every agent of
 * that type).
 */
function agentTitle(id: string): string {
	return line(id, TRUNCATE_LENGTHS.TITLE);
}

/** The agent's type when it says more than its name: the registry's display name, else what spawned it. */
function agentType(
	id: string,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
	title: string,
): string {
	const declared = ref && ref.displayName !== id ? ref.displayName : undefined;
	const type = declared ?? session?.progress?.agent ?? session?.agent ?? ref?.history?.agent;
	if (!type) return "";
	const shown = line(type, TRUNCATE_LENGTHS.SHORT);
	return shown === title ? "" : shown;
}

/** When the agent's current run started: its last progress frame's age, else its start event. */
function runStart(session: ObservableSession | undefined, now: number): number {
	if (session?.status !== "active") return now;
	if (session.progressAt !== undefined && session.progress) return session.progressAt - session.progress.durationMs;
	return session.lastUpdate;
}

/**
 * Remember agent `id` in `status`: its run clock, and `acted`, which moves
 * only when a later tool call starts or the agent settles.
 */
function rememberAgent(
	memory: TrayMemory,
	id: string,
	status: TspTrayStatus,
	session: ObservableSession | undefined,
	now: number,
): AgentMemory {
	const live = isActive(status);
	const progress = session?.progress;
	let entry = memory.agents.get(id);
	if (!entry) {
		const start = live ? runStart(session, now) : (session?.progressAt ?? now) - (progress?.durationMs ?? 0);
		const settledAt = session?.lastUpdate ?? now;
		entry = {
			live,
			start,
			acted: live ? (progress?.currentToolStartMs ?? start) : settledAt,
			duration: live ? undefined : (progress?.durationMs ?? Math.max(0, settledAt - start)),
		};
		memory.agents.set(id, entry);
	} else if (live && !entry.live) {
		entry.live = true;
		entry.start = runStart(session, now);
		entry.duration = undefined;
	} else if (!live && entry.live) {
		const settledAt = session?.status === "active" ? now : (session?.lastUpdate ?? now);
		entry.live = false;
		entry.acted = Math.max(entry.acted, settledAt);
		entry.duration = progress?.durationMs ?? Math.max(0, settledAt - entry.start);
	}
	const callStart = live ? progress?.currentToolStartMs : undefined;
	if (callStart !== undefined && callStart > entry.acted) entry.acted = callStart;
	return entry;
}

/** A call as a Tape span's label: `Edit dialog.css`. */
function callLabel(tool: string, args: string | undefined, argsKey: string | undefined): string {
	const subject = callSubject(args, argsKey);
	const verb = callVerbs.get(tool);
	return subject ? `${verb} ${subject}` : verb;
}

/** What a call acts on, as the Tape's door: the first file a path argument names, or a URL. */
function callTarget(args: string | undefined, argsKey: string | undefined): TspFleetTarget | undefined {
	if (!args) return undefined;
	if (argsKey === "path" || argsKey === "file_path" || argsKey === "paths") {
		const file = args.split(", ")[0]?.trim();
		return file ? { kind: "file", value: file } : undefined;
	}
	if (argsKey === "url" && /^https?:\/\//.test(args)) return { kind: "url", value: args };
	return undefined;
}

/** Select at the parent's end even if the last observed trace was still open. */
function closedHighlight(
	commands: readonly TspTapeCommand[] | undefined,
	t1: number,
	state: TspTapeState,
): TspTapeCommand | undefined {
	const command = tapeHighlight(commands, t1);
	return command && command.t1 === undefined ? { ...command, t1, state } : command;
}

/** An open call closed at `t1`. */
function callSpan(call: NonNullable<TapeLog["call"]>, t1: number, state: TspTapeState): TapeSpan {
	return {
		t0: call.t0,
		t1,
		state,
		label: call.label,
		target: call.target,
		tool: call.tool,
		command: closedHighlight(call.commands, t1, state),
	};
}

/** Close a span into `log`, keeping the newest {@link TAPE_SPAN_LIMIT}. */
function closeSpan(log: TapeLog, span: TapeSpan): void {
	log.spans.push(span);
	if (log.spans.length > TAPE_SPAN_LIMIT) log.spans.splice(0, log.spans.length - TAPE_SPAN_LIMIT);
}

/**
 * Record what agent card `key` did since the last build, for the Tape: each call from when it
 * started (or, seen only once it ended, from when the one before it ended) to when it ended, and
 * its result once it settles. Reads a progress frame once.
 */
function recordAgent(
	memory: TrayMemory,
	key: string,
	status: TspTrayStatus,
	session: ObservableSession | undefined,
	run: { readonly start: number; readonly duration: number | undefined },
	now: number,
	why: string,
): void {
	let log = memory.tape.get(key);
	if (!log) {
		// Calls it made before the tray first saw it are recorded too.
		log = { spans: [], call: undefined, lastEnd: 0, progress: undefined, settled: undefined };
		memory.tape.set(key, log);
	}
	const progress = session?.progress;
	if (progress && progress !== log.progress?.deref()) {
		log.progress = new WeakRef(progress);
		// The observer keeps finished calls newest first.
		for (let i = progress.recentTools.length - 1; i >= 0; i--) {
			const call = progress.recentTools[i]!;
			if (call.endMs <= log.lastEnd) continue;
			const open = log.call?.tool === call.tool && log.call.t0 <= call.endMs ? log.call : undefined;
			if (open) log.call = undefined;
			closeSpan(log, {
				t0: open?.t0 ?? Math.min(call.endMs, Math.max(log.lastEnd, run.start)),
				t1: call.endMs,
				state: call.isError ? "err" : "ok",
				label: open?.label ?? callLabel(call.tool, call.args, call.argsKey),
				target: open?.target ?? callTarget(call.args, call.argsKey),
				tool: call.tool,
				command: closedHighlight(call.commands ?? open?.commands, call.endMs, call.isError ? "err" : "ok"),
			});
			log.lastEnd = call.endMs;
		}
		const current = session?.status === "active" ? progress.currentTool : undefined;
		const startMs = progress.currentToolStartMs;
		if (current && startMs !== undefined && (log.call?.t0 !== startMs || log.call.tool !== current)) {
			// A call it left without the observer seeing it end ended when the next began.
			if (log.call) {
				closeSpan(log, callSpan(log.call, startMs, "ok"));
				log.lastEnd = Math.max(log.lastEnd, startMs);
			}
			const target = callTarget(progress.currentToolArgs, progress.currentToolArgsKey);
			log.call = {
				tool: current,
				t0: startMs,
				label: callLabel(current, progress.currentToolArgs, progress.currentToolArgsKey),
				...(target ? { target } : {}),
				commands: progress.currentToolCommands,
			};
		} else if (current && log.call && log.call.commands !== progress.currentToolCommands) {
			// The programs a running shell call has started so far.
			log.call = { ...log.call, commands: progress.currentToolCommands };
		}
	}
	if (isActive(status)) {
		log.settled = undefined;
		return;
	}
	if (log.settled !== undefined) return;
	log.settled = status;
	const end = run.duration !== undefined ? run.start + run.duration : now;
	if (log.call) {
		closeSpan(log, callSpan(log.call, end, status === "failed" ? "err" : "ok"));
		log.call = undefined;
	}
	let label = "Stopped";
	if (status === "failed") label = why ? `Failed: ${why}` : "Failed";
	else if (status === "done") {
		const said = outcomeLine(session, undefined);
		label = said ? `Done: ${said}` : "Done";
	}
	closeSpan(log, {
		t0: Math.min(end, Math.max(log.lastEnd, run.start)),
		t1: end,
		state: status === "failed" ? "err" : "ok",
		label,
		target: undefined,
		tool: undefined,
		command: undefined,
	});
	log.lastEnd = end;
}

/** Whether a settled agent's outcome reached its parent: its job's result was consumed, or no background job ran it. */
function agentResultReached(job: AsyncJob | undefined, consumed: (jobId: string) => boolean): boolean {
	if (!job) return true;
	if (job.status === "running") return false;
	// A cancelled job delivers nothing: there is no result left to wait for.
	return job.status === "cancelled" || consumed(job.id);
}

function agentItem(
	input: TrayInput,
	memory: TrayMemory,
	id: string,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
): TrayAgentItem | undefined {
	const status = agentStatus(session, registryRunning(input, ref));
	if (!status) return undefined;
	const key = `agent:${id}`;
	const remembered = rememberAgent(memory, id, status, session, input.now);
	const job = input.agentJob(id);
	const why = status === "failed" ? agentFailure(session, job) : "";
	recordAgent(memory, key, status, session, remembered, input.now, why);
	if (isActive(status)) {
		memory.dismissed.delete(key);
		memory.settled.delete(id);
	} else if (memory.dismissed.has(key) || agentResultReached(job, input.consumed)) {
		return undefined;
	}
	const name = agentTitle(id);
	const type = agentType(id, session, ref, name);
	const doing = agentDoing(memory, id, status, session, ref, job);
	const tools = session?.progress?.toolCount;
	// A revived agent's observer snapshot is its previous run's: only a live session says what it is in now.
	const waiting = status === "running" && session?.status === "active" && isWaitingOnOwnWork(session.progress);
	const aria = [
		name,
		type,
		waiting ? "waiting" : status,
		trayDoingText(doing),
		tools !== undefined ? formatCount("tool", tools) : "",
	];
	return {
		item: "agent",
		key,
		ref: id,
		name,
		status,
		why,
		aria: aria.filter(Boolean).join(", "),
		acted: remembered.acted,
		waiting,
		unread: input.unread(id),
		...doing,
		type,
		model: cardModel(memory, id, isActive(status), session, ref),
		tools,
		stats: agentStats(session?.progress),
		start: remembered.start,
		duration: remembered.duration,
		openable: ref !== undefined && input.canOpen(ref),
		switchModel: status !== "stopped" && input.canSwitchModel(id),
		runsElsewhere: ref?.runsElsewhere === true,
		look: agentHasLook(memory, id, session, doing.text),
	};
}

/**
 * Whether an agent's closer look ({@link trayAgentDetail}) adds to its card: operations to
 * list, or a task line other than what the card says.
 */
function agentHasLook(memory: TrayMemory, id: string, session: ObservableSession | undefined, text: string): boolean {
	const progress = session?.progress;
	if (
		progress &&
		(progress.recentTools.length > 0 ||
			(session.status === "active" && (progress.currentTool || progress.streaming?.kind === "call")))
	)
		return true;
	const task = memory.derive(`task:${id}`, [session?.description, progress], () => agentTask(session));
	return task !== "" && task !== text;
}

/** How a finished agent ended, by its observer session and its registry ref, as first seen (see {@link TrayMemory.settled}). */
function finishedStatus(
	memory: TrayMemory,
	id: string,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
	job: AsyncJob | undefined,
): "done" | "failed" | "stopped" {
	const known = memory.settled.get(id);
	if (known) return known;
	const status =
		session?.status === "failed" || job?.status === "failed"
			? "failed"
			: session?.status === "aborted" || ref?.status === "aborted"
				? "stopped"
				: "done";
	memory.settled.set(id, status);
	return status;
}

/**
 * A finished agent's own card in a quiet tray, settled: its run from the
 * observer, else from the registry's saved history, leaving out what neither
 * knows. `acted` is its last activity, so a host orders these as the agent
 * registry does.
 */
function finishedAgentItem(
	input: TrayInput,
	memory: TrayMemory,
	id: string,
	session: ObservableSession | undefined,
	ref: AgentRecordLike | undefined,
): TrayAgentItem {
	const job = input.agentJob(id);
	const status = finishedStatus(memory, id, session, ref, job);
	const name = agentTitle(id);
	const type = agentType(id, session, ref, name);
	const why = status === "failed" ? agentFailure(session, job) : "";
	const text = status === "failed" ? why || "Failed" : agentOutcome(memory, id, session, ref);
	const progress = session?.progress;
	const metrics = ref?.history?.metrics;
	const duration = progress?.durationMs || metrics?.durationMs || undefined;
	const tools = progress?.toolCount || metrics?.tools || undefined;
	const contextTokens = progress?.contextTokens ?? metrics?.contextTokens;
	const contextWindow = progress?.contextWindow ?? metrics?.contextWindow;
	const tokens = progress?.tokens || metrics?.tokens || 0;
	const cost = progress?.cost || metrics?.cost || 0;
	const stats = [
		contextTokens !== undefined && contextWindow
			? `${Math.round((contextTokens / contextWindow) * 100)}%`
			: tokens > 0
				? `${formatNumber(tokens)} tok`
				: "",
		cost > 0 ? formatCost(cost) : "",
	]
		.filter(Boolean)
		.join(" · ");
	const aria = [name, type, status, text, tools !== undefined ? formatCount("tool", tools) : ""];
	const acted = ref?.lastActivity ?? session?.lastUpdate ?? 0;
	const start = acted - (duration ?? 0);
	recordAgent(memory, `agent:${id}`, status, session, { start, duration: duration ?? 0 }, input.now, why);
	return {
		item: "agent",
		key: `agent:${id}`,
		ref: id,
		name,
		status,
		why,
		aria: aria.filter(Boolean).join(", "),
		acted,
		waiting: false,
		unread: input.unread(id),
		...plainDoing(text),
		type,
		model: cardModel(memory, id, false, session, ref),
		tools,
		stats,
		start,
		duration,
		openable: ref !== undefined && input.canOpen(ref),
		switchModel: status !== "stopped" && input.canSwitchModel(id),
		look: agentHasLook(memory, id, session, text),
	};
}

function jobStatus(job: AsyncJob): TspTrayStatus {
	switch (job.status) {
		case "running":
			return job.queued ? "queued" : "running";
		case "completed":
			return "done";
		case "failed":
			return "failed";
		default:
			return "stopped";
	}
}

/**
 * The session's background jobs the fleet follows (a lane in the Tape, a state for mentions), by
 * start: the live ones, and the settled ones until their result reaches its owner (a cancelled one
 * delivers none).
 */
function fleetJobs(input: TrayInput): AsyncJob[] {
	return input.jobs
		.filter(
			job =>
				!job.foreground &&
				job.agentId === undefined &&
				(job.status === "running" || (job.status !== "cancelled" && !input.consumed(job.id))),
		)
		.sort((a, b) => a.startTime - b.startTime);
}

/** Why a failed job failed, on one line: its error's first line, else the last line it printed. */
function jobFailure(job: AsyncJob): string {
	const error = line(firstLine(job.errorText ?? ""));
	if (error) return error;
	const printed = sanitizeText(job.progressText ?? "")
		.split("\n")
		.findLast(row => row.trim().length > 0);
	return printed ? previewLine(replaceTabs(printed), TRUNCATE_LENGTHS.LINE) : "";
}

/** A job's lane in the Tape: its lifetime as one span, with the long-running command its trace highlights. */
function jobLane(job: AsyncJob, now: number): TapeLane {
	const status = jobStatus(job);
	const name = line(jobDisplayLabel(job), TRUNCATE_LENGTHS.TITLE);
	const command = job.process ? line(job.process.command, TRUNCATE_LENGTHS.LINE) : "";
	const state: TspTapeState = status === "failed" ? "err" : isActive(status) ? "run" : "ok";
	const end = job.endTime !== undefined ? Math.max(job.startTime, job.endTime) : undefined;
	// A bash job's run starts with the job: its trace's clock runs from there.
	const trace = job.process?.trace?.();
	const commands = trace && traceCommands(trace, job.startTime);
	const why = status === "failed" ? jobFailure(job) : "";
	return {
		ref: job.id,
		name,
		kind: "job",
		status,
		meta: `${job.id} · ${job.type}`,
		spans: [
			{
				t0: job.startTime,
				t1: state === "run" ? undefined : (end ?? now),
				state,
				label: why ? `${command || name}: ${why}` : command || name,
				target: undefined,
				tool: undefined,
				command: state === "run" ? tapeHighlight(commands, now) : closedHighlight(commands, end ?? now, state),
			},
		],
	};
}

/** A finished agent as the done card's closer look lists it, from its registry ref and observer session. */
function doneEntry(
	input: TrayInput,
	memory: TrayMemory,
	ref: AgentRecordLike,
	session: ObservableSession | undefined,
): TrayDoneEntry {
	const status = finishedStatus(memory, ref.id, session, ref, input.agentJob(ref.id));
	const openable = input.canOpen(ref);
	const progress = session?.progress;
	const handle = ref.session;
	const deps = [
		status,
		openable,
		session !== undefined,
		progress,
		session?.description,
		ref.history,
		ref.activity,
		handle?.model,
		handle?.thinkingLevel,
		handle?.servingModel,
	];
	return memory.derive(`done:${ref.id}`, deps, () => {
		const metrics = ref.history?.metrics;
		const duration = progress?.durationMs || metrics?.durationMs || 0;
		const tools = progress?.toolCount || metrics?.tools || 0;
		const cost = progress?.cost || metrics?.cost || 0;
		const meta = [
			servedModel(session, ref),
			duration > 0 ? formatDuration(duration) : "",
			tools > 0 ? formatCount("tool", tools) : "",
			cost > 0 ? formatCost(cost) : "",
		]
			.filter(Boolean)
			.join(" · ");
		return { id: ref.id, name: agentTitle(ref.id), status, meta, line: outcomeLine(session, ref), openable };
	});
}

/** Finished agents (not Main, not at work) that have no card of their own, in their pinned places. */
function finishedRefs(input: TrayInput, memory: TrayMemory, carded: ReadonlySet<string>): AgentRecordLike[] {
	return input.refs
		.filter(
			ref => ref.id !== MAIN_AGENT_ID && ref.kind !== "main" && !registryRunning(input, ref) && !carded.has(ref.id),
		)
		.map(ref => ({ ref, place: memory.place(ref.id, ref.createdAt) }))
		.sort((a, b) => byPlace(a.place, b.place))
		.map(placed => placed.ref);
}

/** Pinned places in order: creation time, then first sight. */
function byPlace(a: { at: number; seq: number }, b: { at: number; seq: number }): number {
	return a.at - b.at || a.seq - b.seq;
}

/**
 * The card standing for finished agents `done` (in their places; its closer
 * look lists the newest first): every finished agent while anything runs,
 * only those before a quiet tray's own cards (`more`) while nothing does.
 */
function doneItem(
	input: TrayInput,
	memory: TrayMemory,
	done: readonly AgentRecordLike[],
	sessions: ReadonlyMap<string, ObservableSession>,
	more: boolean,
): TrayDoneItem | undefined {
	if (done.length === 0) {
		memory.doneEntries = undefined;
		return undefined;
	}
	const newest = done.toReversed();
	const entries = newest
		.slice(0, TRAY_DONE_LIST_LIMIT)
		.map(ref => doneEntry(input, memory, ref, sessions.get(ref.id)));
	const previous = memory.doneEntries;
	if (previous?.length !== entries.length || previous.some((entry, i) => !sameFace(entry, entries[i]!)))
		memory.doneEntries = entries;
	const names = newest.map(ref => agentTitle(ref.id));
	const shown = names.slice(0, TRAY_DONE_NAMES).join(", ");
	const summary = names.length > TRAY_DONE_NAMES ? `${shown} +${names.length - TRAY_DONE_NAMES}` : shown;
	const name = more ? `${done.length} more done` : `${done.length} done`;
	return {
		item: "done",
		key: "done",
		ref: "done",
		name,
		status: "done",
		aria: `${name}, finished and delivered, ${summary}`,
		count: done.length,
		names: summary,
		entries: memory.doneEntries!,
		look: true,
	};
}

/** One build of the tray. */
export interface TrayBuild {
	readonly items: TrayItem[];
	/** The session's background jobs the fleet follows; none of them is a card. */
	readonly jobs: TrayJob[];
	/**
	 * It holds only finished work: nothing queued, running, or failed and still
	 * waiting to be delivered or dismissed. A host keeps a quiet tray out of
	 * sight until the user asks for it.
	 */
	readonly quiet: boolean;
}

/**
 * The tray's cards in wire order, most urgent first: what failed, what is
 * under way (queued, running), what is done, what was stopped — settled cards only while still waiting to be delivered
 * or dismissed — then the done card. Within each state the agents stand in
 * their pinned places (see {@link TrayMemory.places}), never by activity; the
 * live group (queued, running) stands newest first so a new agent is the first
 * live card, the other groups oldest first. So a card only enters at its
 * group's edge, and a change of state moves a card once, into its place in its
 * new group. Background jobs get no
 * card. While anything is live the done card stands for every finished
 * agent without a card. While nothing is (quiet) finished agents are not grouped: the newest
 * {@link TRAY_QUIET_CARD_LIMIT} each get a settled card, and the done card
 * stands only for the earlier ones and dismissed ones. A card keeps its key
 * across the switch.
 */
export function buildTrayItems(input: TrayInput, memory: TrayMemory): TrayBuild {
	const cards = buildCards(input, memory);
	memory.sweep();
	return { ...cards, jobs: fleetJobs(input).map(job => ({ ref: job.id, status: jobStatus(job) })) };
}

/** {@link buildTrayItems}' cards, before it ends the build. */
function buildCards(input: TrayInput, memory: TrayMemory): Pick<TrayBuild, "items" | "quiet"> {
	const agents: TrayAgentItem[] = [];
	const seen = new Set<string>();
	const carded = new Set<string>();
	const refs = new Map<string, AgentRecordLike>();
	const sessions = new Map<string, ObservableSession>();
	const place = (id: string): { at: number; seq: number } =>
		memory.places.get(id) ?? memory.place(id, refs.get(id)?.createdAt ?? sessions.get(id)?.lastUpdate ?? input.now);
	if (input.showAgents) {
		for (const ref of input.refs) refs.set(ref.id, ref);
		for (const session of input.sessions) if (session.kind === "subagent") sessions.set(session.id, session);
		// Pin newcomers in a fixed sequence (the observer's order, then the registry's), so ties keep it.
		for (const id of sessions.keys()) place(id);
		for (const ref of input.refs) place(ref.id);
		const add = (id: string, session: ObservableSession | undefined): void => {
			seen.add(id);
			const item = agentItem(input, memory, id, session, refs.get(id));
			if (!item) return;
			agents.push(item);
			carded.add(id);
		};
		for (const session of sessions.values()) add(session.id, session);
		for (const ref of input.refs) if (!seen.has(ref.id) && registryRunning(input, ref)) add(ref.id, undefined);
		const placed = agents.map(item => ({ item, place: place(item.ref) })).sort((a, b) => byPlace(a.place, b.place));
		for (let i = 0; i < placed.length; i++) agents[i] = placed[i]!.item;
	} else {
		memory.doneEntries = undefined;
	}
	for (const id of memory.agents.keys()) if (!seen.has(id)) memory.agents.delete(id);
	const quiet = !agents.some(item => isActive(item.status) || item.status === "failed");
	if (!input.showAgents) return { items: [], quiet };
	const grouped: TrayItem[] = byUrgency(agents, true);
	if (!quiet) {
		const done = doneItem(input, memory, finishedRefs(input, memory, carded), sessions, false);
		return { items: done ? [...grouped, done] : grouped, quiet };
	}
	// Quiet: every finished agent, carded or not, in its place; the newest get cards of their own,
	// the earlier and the dismissed ones go to the done card.
	const finished = [
		...agents.map(item => ({ id: item.ref, ref: refs.get(item.ref) })),
		...finishedRefs(input, memory, carded).map(ref => ({ id: ref.id, ref })),
	].sort((a, b) => byPlace(place(a.id), place(b.id)));
	const shown = finished.filter(agent => !memory.dismissed.has(`agent:${agent.id}`));
	const own = new Set(shown.slice(-TRAY_QUIET_CARD_LIMIT).map(agent => agent.id));
	const settled: TrayItem[] = [];
	const rest: AgentRecordLike[] = [];
	for (const agent of finished) {
		if (own.has(agent.id))
			settled.push(finishedAgentItem(input, memory, agent.id, sessions.get(agent.id), agent.ref));
		else if (agent.ref) rest.push(agent.ref);
	}
	const done = doneItem(input, memory, rest, sessions, true);
	return { items: [...byUrgency(settled), ...(done ? [done] : [])], quiet };
}

/** Each state's place in the urgency order: what failed, what is under way, what ended. */
const URGENCY: Readonly<Record<TspTrayStatus, number>> = {
	failed: 0,
	running: 1,
	queued: 1,
	done: 2,
	stopped: 3,
};

/**
 * `cards` (or the Tape's lanes) in urgency order; within a state they keep their order, except
 * that `newestLiveFirst` reverses the live group (cards in place order, so the newest agent leads).
 */
function byUrgency<T extends { readonly status: TspTrayStatus }>(cards: readonly T[], newestLiveFirst = false): T[] {
	const index = new Map(cards.map((card, i) => [card, i]));
	return cards.toSorted((a, b) => {
		const group = URGENCY[a.status] - URGENCY[b.status];
		if (group !== 0 || !newestLiveFirst || URGENCY[a.status] !== URGENCY.running) return group;
		return index.get(b)! - index.get(a)!;
	});
}

/** Whether two flat faces (cards, done entries) show the same, compared field by field. */
function sameFace(a: object, b: object): boolean {
	if (a === b) return true;
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	let count = 0;
	for (const key in x) {
		if (x[key] !== y[key]) return false;
		count++;
	}
	for (const _ in y) count--;
	return count === 0;
}

/**
 * `next` with every card whose face is unchanged since `previous` kept as the previous object, so
 * the dock keeps that card's node; `previous` itself when nothing changed.
 */
function keepFaces(previous: readonly TrayItem[], next: TrayItem[]): readonly TrayItem[] {
	const byKey = new Map<string, TrayItem>();
	for (const item of previous) byKey.set(item.key, item);
	let same = previous.length === next.length;
	for (let i = 0; i < next.length; i++) {
		const old = byKey.get(next[i]!.key);
		if (old && sameFace(old, next[i]!)) next[i] = old;
		same &&= next[i] === previous[i];
	}
	return same ? previous : next;
}

/** The task line of an agent's closer look: what it was asked, as plain text. */
function agentTask(session: ObservableSession | undefined): string {
	const progress = session?.progress;
	return plainTexts.get(session?.description ?? progress?.description ?? progress?.assignment ?? progress?.task ?? "");
}

/** An agent's task and last operations, from its observer session. */
export function trayAgentDetail(session: ObservableSession | undefined, now: number): TrayAgentDetail {
	const progress = session?.progress;
	const task = agentTask(session);
	if (!progress) return { task, tail: [] };
	const active = session?.status === "active";
	const current = active ? progress.currentTool : undefined;
	// No call runs: the call the model is writing is the one it is inside.
	const writing = active && !current && progress.streaming?.kind === "call" ? progress.streaming : undefined;
	const past = progress.recentTools.slice(0, current || writing ? TRAY_TAIL_LIMIT - 1 : TRAY_TAIL_LIMIT).reverse();
	const tail: TrayEvent[] = past.map(call => ({
		tool: line(call.tool, TRUNCATE_LENGTHS.SHORT),
		text: callDetail(call.intent, call.args, call.argsKey),
		state: call.isError ? "err" : "ok",
		age: undefined,
	}));
	if (current) {
		const age = progress.currentToolStartMs === undefined ? 0 : now - progress.currentToolStartMs;
		tail.push({
			tool: line(current, TRUNCATE_LENGTHS.SHORT),
			text: callDetail(progress.currentToolIntent, progress.currentToolArgs, progress.currentToolArgsKey),
			state: "run",
			age: age > TRAY_CALL_ELAPSED_MIN_MS ? age : undefined,
		});
	}
	if (writing) {
		tail.push({
			tool: line(writing.tool, TRUNCATE_LENGTHS.SHORT),
			text: callDetail(writing.intent, writing.args, writing.argsKey),
			state: "run",
			age: undefined,
		});
	}
	return { task, tail };
}

/**
 * The Tape for `items` and the session's background jobs, in urgency order (within a state the
 * agents in the tray's order, then the jobs by start), the done card's agents after them: each agent's
 * recorded spans with its open call and wait closed at the live edge, each job's lifetime.
 */
export function buildTape(input: TrayInput, memory: TrayMemory, items: readonly TrayItem[]): TapeView {
	const now = input.now;
	let start = now;
	const fleet: TapeLane[] = [];
	const finished: TapeLane[] = [];
	const agentLane = (lanes: TapeLane[], ref: string, name: string, status: TspTrayStatus, meta: string): void => {
		const log = memory.tape.get(`agent:${ref}`);
		const spans: TapeSpan[] = log ? [...log.spans] : [];
		if (log?.call)
			spans.push({
				t0: log.call.t0,
				t1: undefined,
				state: "run",
				label: log.call.label,
				target: log.call.target,
				tool: log.call.tool,
				command: tapeHighlight(log.call.commands, now),
			});
		spans.sort((a, b) => a.t0 - b.t0);
		if (spans[0]) start = Math.min(start, spans[0].t0);
		lanes.push({ ref, name, kind: "agent", status, meta, spans });
	};
	for (const item of items) {
		if (item.item === "agent") {
			start = Math.min(start, item.start);
			const progress = input.sessions.find(session => session.id === item.ref)?.progress;
			const took = item.duration ?? now - item.start;
			const meta = [took > 0 ? formatDuration(took) : "", progress?.cost ? formatCost(progress.cost) : ""];
			agentLane(fleet, item.ref, item.name, item.status, meta.filter(Boolean).join(" · "));
		} else {
			for (const entry of item.entries) agentLane(finished, entry.id, entry.name, entry.status, entry.meta);
		}
	}
	for (const job of fleetJobs(input)) {
		start = Math.min(start, job.startTime);
		fleet.push(jobLane(job, now));
	}
	return { start, now, lanes: [...byUrgency(fleet), ...finished] };
}

/** Whether two agent details read the same (a running call's age counts only as present or not). */
function sameDetail(a: TrayAgentDetail | undefined, b: TrayAgentDetail | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.task !== b.task || a.tail.length !== b.tail.length) return false;
	for (let i = 0; i < a.tail.length; i++) {
		const x = a.tail[i]!;
		const y = b.tail[i]!;
		if (
			x.tool !== y.tool ||
			x.text !== y.text ||
			x.state !== y.state ||
			(x.age === undefined) !== (y.age === undefined)
		)
			return false;
	}
	return true;
}

/** `3 agents in the background`: what the idle status row says while the tray has cards. */
export function trayCaption(items: readonly TrayItem[]): string {
	let live = 0;
	let settled = 0;
	for (const item of items) {
		if (item.item !== "agent") continue;
		if (isActive(item.status)) live++;
		else settled++;
	}
	// A quiet tray gets no caption, so settled cards stand beside a failure.
	return live > 0 ? `${formatCount("agent", live)} in the background` : `${formatCount("agent", settled)} finished`;
}

// =============================================================================
// The main agent
// =============================================================================

/** The main agent's state as the tray's host reads it (see {@link TrayMainActivity}). */
export type TrayMain = TspTrayMain;

/**
 * Calls that only block on agents or jobs: `wait` (on background jobs,
 * services or a peer's reply) and `vibe_wait` (on vibe worker sessions).
 * A `task` call blocks on its agents only while it runs one inline; see
 * {@link TrayMainActivity.state}.
 */
const WAITING_TOOLS: Readonly<Record<string, true>> = { wait: true, vibe_wait: true };

/** The session events {@link TrayMainActivity} follows. */
export type TrayMainEvent =
	| { readonly type: "agent_start" }
	| { readonly type: "agent_pause"; readonly yielded: boolean }
	| { readonly type: "agent_end" }
	| { readonly type: "tool_execution_start"; readonly toolCallId: string; readonly toolName: string }
	| { readonly type: "tool_execution_end"; readonly toolCallId: string };

/**
 * What the main agent is doing, for the tray: `idle` once it has yielded (no
 * turn runs, or the run waits only on outside work); `waiting` while every
 * call it executes only blocks on agents or jobs, and after such calls end
 * until it starts another call or yields (a `wait` returns at intervals, and
 * the model mostly waits again); `working` otherwise.
 */
export class TrayMainActivity {
	/** A model loop is running: from `agent_start` until it yields or the run ends. */
	#looping: boolean;
	/** Executing calls (from `tool_execution_start` to their end) by id: their tool names. */
	readonly #calls = new Map<string, string>();
	/** The last executing calls ended while it was waiting, and it has started nothing since. */
	#stillWaiting = false;
	/** The loop paused for the session's own continuation: the next `agent_start` resumes its state. */
	#resuming = false;

	constructor(looping: boolean) {
		this.#looping = looping;
	}

	/**
	 * Follow one session event; true when it can change {@link state}.
	 * `inlineTask` is {@link state}'s, read as the last calls end.
	 */
	handle(event: TrayMainEvent, runActive: boolean, inlineTask: (callId: string) => boolean): boolean {
		switch (event.type) {
			case "agent_start":
				this.#looping = true;
				// A new turn starts working; the session continuing its own loop keeps what it was.
				if (!this.#resuming) this.#stillWaiting = false;
				this.#resuming = false;
				return true;
			case "agent_pause":
				// A pause the session itself continues (a retry, a reminder) is still the turn's work.
				this.#looping = !event.yielded;
				this.#resuming = !event.yielded;
				if (event.yielded) this.#stillWaiting = false;
				this.#calls.clear();
				return true;
			case "agent_end":
				// A superseded end reaches subscribers after the next run opened: that run's `agent_start` decides.
				if (!runActive) {
					this.#looping = false;
					this.#stillWaiting = false;
					this.#resuming = false;
				}
				this.#calls.clear();
				return true;
			case "tool_execution_start":
				// Anything but another waiting call ends the wait.
				if (WAITING_TOOLS[event.toolName] !== true) this.#stillWaiting = false;
				this.#calls.set(event.toolCallId, event.toolName);
				return true;
			case "tool_execution_end": {
				if (!this.#calls.has(event.toolCallId)) return false;
				const waiting = this.state(inlineTask) === "waiting";
				this.#calls.delete(event.toolCallId);
				if (this.#calls.size === 0) this.#stillWaiting = waiting;
				return true;
			}
		}
	}

	/**
	 * The state now. `inlineTask(callId)` says whether `task` call `callId`
	 * runs one of its agents inline (the call returns only when that agent
	 * does); a `task` call that only spawns background agents is working.
	 */
	state(inlineTask: (callId: string) => boolean): TrayMain {
		if (!this.#looping) return "idle";
		if (this.#calls.size === 0) return this.#stillWaiting ? "waiting" : "working";
		for (const [id, tool] of this.#calls) {
			if (WAITING_TOOLS[tool] === true) continue;
			if (tool === "task" && inlineTask(id)) continue;
			return "working";
		}
		return "waiting";
	}
}

/** Whether `task` call `callId` runs an agent inline: an active observer session it spawned, not detached. */
export function runsInlineAgent(sessions: readonly ObservableSession[], callId: string): boolean {
	return sessions.some(
		session =>
			session.kind === "subagent" &&
			session.status === "active" &&
			session.detached !== true &&
			session.parentToolCallId === callId,
	);
}

// =============================================================================
// The tray feed
// =============================================================================

/** Where the tray takes an item it is asked to open. */
type TrayTarget = "focus" | "thread" | "peek" | "sheet";

/** What an act can do with a subagent: its card's facts while it has one, else what the session's registries say. */
interface AgentRoute {
	status: TspTrayStatus | undefined;
	openable: boolean;
	why: string;
}

/** The jobs the host's jobs sheet lists, read on first use: most routes never need them. */
function lazySheetJobs(host: TrayHost): () => ReadonlySet<string> {
	let jobs: ReadonlySet<string> | undefined;
	return () => (jobs ??= host.sheetJobs());
}

/** A session's subagents by id: their registry refs and their observer sessions. */
interface Subagents {
	readonly refs: ReadonlyMap<string, AgentRecordLike>;
	readonly sessions: ReadonlyMap<string, ObservableSession>;
}

/** The subagents in `input`, indexed on first use: agents routed by their cards never need them. */
function lazySubagents(input: TrayInput): () => Subagents {
	let subagents: Subagents | undefined;
	return () => {
		if (subagents) return subagents;
		const refs = new Map<string, AgentRecordLike>();
		for (const ref of input.refs) if (ref.kind === "sub") refs.set(ref.id, ref);
		const sessions = new Map<string, ObservableSession>();
		for (const session of input.sessions) if (session.kind === "subagent") sessions.set(session.id, session);
		return (subagents = { refs, sessions });
	};
}

/** What the tray needs from the session it shows. */
export interface TrayHost {
	/** What the tray is built from now. */
	input(): TrayInput;
	/** The main agent's state now. */
	main(): TrayMain;
	/** Focus agent `id`'s session, as the hub's Open transcript does. */
	focusAgent(id: string): void;
	/** Open the agent hub, as the HUD pill's agents segment does (`agents.open` on the tray). */
	showAgentHub(): void;
	/** The jobs sheet, on job `selected` when it lists it. */
	showJobsSheet(selected?: string): void;
	/** The jobs {@link showJobsSheet} can open on: every job a sheet it would show lists. */
	sheetJobs(): ReadonlySet<string>;
	/** Address one draft to these agents and focus the composer (Steer). */
	steer(ids: readonly string[]): void;
	/** Open one model picker for these agents without changing the viewed session. */
	switchModel(ids: readonly string[]): void;
	/** Stop agent `id`'s current turn; it stays, to be messaged or retried. */
	stopTurn(id: string): void;
	/** Kill agent `id`: end its turn and its session, as cancelling its task job does. */
	killAgent(id: string): void;
	/** Run failed agent `id` again: a new run of its assignment, told why the last one failed. */
	retryAgent(id: string, why: string): void;
	/** Run failed job `id`'s command again. */
	retryJob(id: string): void;
	cancelJob(id: string): void;
	/** Unfold item `ref` (an agent id or a job id) inline in the conversation as its thread. */
	openThread(ref: string): void;
	/** Whether this transcript holds something to unfold item `ref` at ({@link openThread}). */
	canOpenThread(ref: string): boolean;
	/** Mount (or take down) the Tape's sheet, which draws {@link TrayModel.tape}. */
	showTape(open: boolean): void;
}

/**
 * Feeds the dock's {@link TrayModel} (native, on a host advertising `tray`):
 * rebuilds the cards from the registries, keeps the closer look's detail, the
 * main agent's state and the status row's caption, and handles the cards'
 * actions.
 */
export class TrayFeed {
	readonly #host: TrayHost;
	readonly #model: TrayModel;
	readonly #memory = new TrayMemory();
	#peekTimer: NodeJS.Timeout | undefined;
	#tapeTimer: NodeJS.Timeout | undefined;
	/** The last build's input, for a Tape opened between builds; dropped when the tray is released. */
	#input: TrayInput | undefined;
	/** Click targets are immutable faces: rebuild the lookup only when refresh publishes different items. */
	#indexedItems: readonly TrayItem[] | undefined;
	readonly #itemsByRef = new Map<string, TrayItem>();

	constructor(host: TrayHost, model: TrayModel) {
		this.#host = host;
		this.#model = model;
		model.onAction = (act, ref) => this.act(act, ref);
	}

	get items(): readonly TrayItem[] {
		return this.#model.items.peek();
	}

	/** Rebuild the cards and the closer look's detail; true when anything shown changed. */
	refresh(): boolean {
		const input = this.#host.input();
		this.#input = input;
		const build = buildTrayItems(input, this.#memory);
		const model = this.#model;
		const quiet = build.quiet;
		const previous = model.items.peek();
		const items = keepFaces(previous, build.items);
		let changed = false;
		if (items !== previous) {
			model.items.set(items);
			changed = true;
		}
		if (model.quiet.peek() !== quiet) {
			model.quiet.set(quiet);
			changed = true;
		}
		const jobs = model.jobs.peek();
		if (
			jobs.length !== build.jobs.length ||
			build.jobs.some((job, index) => job.ref !== jobs[index]!.ref || job.status !== jobs[index]!.status)
		) {
			model.jobs.set(build.jobs);
		}
		// The closer look goes with its card, and once that card has nothing more to show.
		const ref = model.peek.peek();
		const peeked = ref === undefined ? undefined : items.find(item => item.ref === ref && item.look);
		if (!peeked && ref !== undefined) model.peek.set(undefined);
		const detail =
			peeked?.item === "agent"
				? trayAgentDetail(
						input.sessions.find(session => session.id === peeked.ref),
						input.now,
					)
				: undefined;
		if (!sameDetail(model.peekDetail.peek(), detail)) {
			model.peekDetail.set(detail);
			changed = true;
		}
		this.#armPeekTick(detail, input);
		if (model.tape.peek()) model.tape.set(buildTape(input, this.#memory, items));
		return this.syncMain() || changed;
	}

	/** Follow the main agent's state (sent while the tray has cards); true when it changed. */
	syncMain(): boolean {
		const main = this.#model.items.peek().length > 0 ? this.#host.main() : undefined;
		if (this.#model.main.peek() === main) return false;
		this.#model.main.set(main);
		return true;
	}

	/** `3 agents in the background`, while the tray has cards and is not quiet. */
	caption(): string | undefined {
		const items = this.#model.items.peek();
		if (items.length === 0 || this.#model.quiet.peek()) return undefined;
		return trayCaption(items);
	}

	dispose(): void {
		this.#clearPeekTimer();
		clearInterval(this.#tapeTimer);
		this.#tapeTimer = undefined;
		this.#model.onAction = undefined;
	}

	/**
	 * The host stopped drawing the tray. Close the Tape and stop the closer look's timer, the feed's own
	 * rebuilds, so nothing builds the tray until it shows again; then let go of what the last build
	 * derived from the agents' progress frames (see {@link TrayMemory.release}) and of its input, whose
	 * jobs keep their results after the job manager evicts them. The dock itself stays mounted, so its
	 * cards and closer look come down too; which card was looked at stays for the next build. Until then,
	 * acts from threads and receipts read the host's input as they come.
	 */
	release(): void {
		this.#setTape(false);
		this.#clearPeekTimer();
		this.#memory.release();
		this.#input = undefined;
		if (this.items.length) this.#model.items.set([]);
		this.#model.peekDetail.set(undefined);
	}

	/** Whether the Tape is open. */
	get tapeOpen(): boolean {
		return this.#model.tape.peek() !== undefined;
	}

	/**
	 * Handle one act from the tray, the Tape, a thread, a receipt, a mention chip or a wait card's
	 * agent (`fleet.open`): `act` with its value (a card's ref; `on`/`off` for `fleet.tape`).
	 */
	act(act: string, ref: string): void {
		this.#indexItems();
		const item = ref ? this.#itemsByRef.get(ref) : undefined;
		// An agent ref routes as its agent, a job ref as its job: cards, threads and receipts alike.
		switch (act) {
			case "tray.retry": {
				const input = this.#source();
				const agent = this.#agent(ref, item, input);
				if (agent) {
					if (agent.status === "failed") this.#host.retryAgent(ref, agent.why);
					return;
				}
				const job = this.#job(ref, input);
				if (job && jobStatus(job) === "failed") this.#host.retryJob(ref);
				return;
			}
			case "tray.kill": {
				const input = this.#source();
				if (this.#agent(ref, item, input)) {
					this.#host.killAgent(ref);
					return;
				}
				const job = this.#job(ref, input);
				if (job && isActive(jobStatus(job))) this.#host.cancelJob(ref);
				return;
			}
			case "fleet.open":
			case "tray.thread": {
				if (!ref || ref === "done") return;
				const agent = this.#agent(ref, item, this.#source());
				const sheetJobs = lazySheetJobs(this.#host);
				const canOpenThread = (thread: string) => this.#host.canOpenThread(thread);
				const target =
					act === "fleet.open"
						? this.#mentionTarget(ref, item, agent, sheetJobs, canOpenThread)
						: this.#threadTarget(ref, item, agent, sheetJobs, canOpenThread);
				this.#model.peek.set(undefined);
				switch (target) {
					case "focus":
						this.#host.focusAgent(ref);
						return;
					case "thread":
						this.#host.openThread(ref);
						return;
					case "peek":
						this.#model.peek.set(ref);
						this.refresh();
						return;
					case "sheet":
						this.#host.showJobsSheet(ref);
						return;
				}
				return;
			}
			case "fleet.tape":
				this.#setTape(ref !== "off");
				return;
			case "agent.steer":
				if (item?.item === "agent" && isActive(item.status)) this.#host.steer([ref]);
				return;
			case "tray.model":
				if (item?.item === "agent" && item.switchModel) this.#host.switchModel([ref]);
				return;
			case "tray.batch.steer":
			case "tray.batch.stop":
			case "tray.batch.kill":
			case "tray.batch.model":
				this.#batch(act, ref);
				return;
			case "tray.peek":
				// Closing (or a card since gone) needs no rebuild, which would also bring back cards the host withdrew.
				if (!item) {
					this.#clearPeekTimer();
					this.#model.peek.set(undefined);
					this.#model.peekDetail.set(undefined);
					return;
				}
				if (!item.look) return;
				this.#model.peek.set(ref);
				this.refresh();
				return;
			case "tray.open": {
				// The done card opens nothing: its closer look lists the agents, and each row opens one.
				if (item?.item === "done") return;
				const input = this.#source();
				const agent = this.#agent(ref, item, input);
				if (agent) {
					if (!agent.openable) return;
					this.#model.peek.set(undefined);
					this.#host.focusAgent(ref);
				} else if (this.#job(ref, input)) {
					this.#model.peek.set(undefined);
					this.#host.showJobsSheet(ref);
				}
				return;
			}
			case "tray.stop": {
				const input = this.#source();
				const agent = this.#agent(ref, item, input);
				if (agent) {
					if (agent.status && isActive(agent.status)) this.#host.stopTurn(ref);
					return;
				}
				const job = this.#job(ref, input);
				if (job && isActive(jobStatus(job))) this.#host.cancelJob(ref);
				return;
			}
			case "tray.dismiss":
				if (!item || item.item === "done" || isActive(item.status)) return;
				this.#memory.dismissed.add(item.key);
				this.refresh();
				return;
			case "tray.dismiss_all": {
				// Every settled card at once; live ones stay.
				let any = false;
				for (const card of this.items) {
					if (card.item === "done" || isActive(card.status)) continue;
					this.#memory.dismissed.add(card.key);
					any = true;
				}
				if (any) this.refresh();
				return;
			}
			case "jobs.open":
				this.#host.showJobsSheet();
				return;
			case "agents.open":
				this.#host.showAgentHub();
				return;
		}
	}

	/** Recheck the selected cards against the latest feed before applying a menu snapshot. */
	#batch(act: "tray.batch.steer" | "tray.batch.stop" | "tray.batch.kill" | "tray.batch.model", value: string): void {
		const refs = tryParseJson(value);
		if (!Array.isArray(refs) || !refs.every((ref): ref is string => typeof ref === "string")) return;
		const active = [...new Set(refs)].filter(ref => {
			const card = this.#itemsByRef.get(ref);
			return card?.item === "agent" && isActive(card.status);
		});
		if (active.length === 0) return;
		switch (act) {
			case "tray.batch.steer":
				this.#host.steer(active);
				break;
			case "tray.batch.model": {
				const input = this.#input ?? this.#host.input();
				if (active.every(id => input.canSwitchModel(id))) this.#host.switchModel(active);
				break;
			}
			case "tray.batch.stop":
				for (const id of active) this.#host.stopTurn(id);
				break;
			case "tray.batch.kill":
				for (const id of active) this.#host.killAgent(id);
				break;
		}
	}

	/** Open or close the Tape; while open its live edge moves every {@link TAPE_TICK_MS}. */
	#setTape(open: boolean): void {
		if (open === this.tapeOpen) return;
		clearInterval(this.#tapeTimer);
		this.#tapeTimer = undefined;
		if (!open) {
			this.#model.tape.set(undefined);
			this.#host.showTape(false);
			return;
		}
		this.#model.tape.set(buildTape(this.#source(), this.#memory, this.items));
		this.#host.showTape(true);
		this.#tapeTimer = setInterval(() => this.refresh(), TAPE_TICK_MS);
		this.#tapeTimer.unref?.();
	}

	/** What acts read: the last build's input while the tray shows, the host's input now once it is released. */
	#source(): TrayInput {
		return this.#input ?? this.#host.input();
	}

	/**
	 * Subagent `ref` as {@link act} routes it: its card's facts while it has one, else the registries';
	 * undefined for no subagent. Routing many refs shares one `subagents` index of `input`.
	 */
	#agent(
		ref: string,
		item: TrayItem | undefined,
		input: TrayInput,
		subagents = lazySubagents(input),
	): AgentRoute | undefined {
		if (item?.item === "agent") return { status: item.status, openable: item.openable, why: item.why };
		if (!ref || ref === "done") return undefined;
		const { refs, sessions } = subagents();
		const record = refs.get(ref);
		const session = sessions.get(ref);
		if (!record && !session) return undefined;
		const status = agentStatus(session, registryRunning(input, record));
		return {
			status,
			openable: record !== undefined && input.canOpen(record),
			why: status === "failed" ? agentFailure(session, input.agentJob(ref)) : "",
		};
	}

	/** The session's background job `ref` (one that runs no agent): job acts come from the Tape, threads and receipts, not from cards. */
	#job(ref: string, input: TrayInput): AsyncJob | undefined {
		return ref ? input.jobs.find(job => job.id === ref) : undefined;
	}

	#indexItems(): void {
		const items = this.items;
		if (items === this.#indexedItems) return;
		this.#indexedItems = items;
		this.#itemsByRef.clear();
		for (const item of items) this.#itemsByRef.set(item.ref, item);
	}

	/**
	 * The mentions among `refs` whose click (`fleet.open`) opens something, decided as {@link act}
	 * routes the click: only these are drawn as chips, so a chip never leads nowhere.
	 * `canOpenThread` is {@link TrayHost.canOpenThread}, from the fleet threads asking (which the host's
	 * own answer comes from, and which may still be under construction).
	 */
	openableMentions(refs: Iterable<string>, canOpenThread: (ref: string) => boolean): Set<string> {
		const sheetJobs = lazySheetJobs(this.#host);
		const out = new Set<string>();
		this.#indexItems();
		const input = this.#source();
		const subagents = lazySubagents(input);
		for (const ref of refs) {
			if (!ref || ref === "done") continue;
			const item = this.#itemsByRef.get(ref);
			const agent = this.#agent(ref, item, input, subagents);
			if (this.#mentionTarget(ref, item, agent, sheetJobs, canOpenThread)) out.add(ref);
		}
		return out;
	}

	/**
	 * Where a mention of `ref` goes: its agent's chat, as the card's Open does, so the MAIN bar and the
	 * viewed card say where the user is and lead back; an item with no chat goes as `tray.thread`.
	 */
	#mentionTarget(
		ref: string,
		item: TrayItem | undefined,
		agent: AgentRoute | undefined,
		sheetJobs: () => ReadonlySet<string>,
		canOpenThread: (ref: string) => boolean,
	): TrayTarget | undefined {
		return agent?.openable ? "focus" : this.#threadTarget(ref, item, agent, sheetJobs, canOpenThread);
	}

	/**
	 * Where `tray.thread` takes `ref`: unfolded in the transcript, else its closer look, else its
	 * agent's chat, else the jobs sheet when it lists the job; nowhere otherwise.
	 */
	#threadTarget(
		ref: string,
		item: TrayItem | undefined,
		agent: AgentRoute | undefined,
		sheetJobs: () => ReadonlySet<string>,
		canOpenThread: (ref: string) => boolean,
	): TrayTarget | undefined {
		if (canOpenThread(ref)) return "thread";
		if (item?.look) return "peek";
		if (agent?.openable) return "focus";
		if (sheetJobs().has(ref)) return "sheet";
		return undefined;
	}

	/** Refresh when the peeked agent's running call crosses the elapsed-marker threshold. */
	#armPeekTick(detail: TrayAgentDetail | undefined, input: TrayInput): void {
		this.#clearPeekTimer();
		const ref = this.#model.peek.peek();
		const running = detail?.tail.at(-1);
		if (running?.state !== "run" || running.age !== undefined || !ref) return;
		const startMs = input.sessions.find(session => session.id === ref)?.progress?.currentToolStartMs;
		if (startMs === undefined) return;
		this.#peekTimer = setTimeout(
			() => {
				this.#peekTimer = undefined;
				this.refresh();
			},
			Math.max(0, startMs + TRAY_CALL_ELAPSED_MIN_MS + 1 - input.now),
		);
		this.#peekTimer.unref?.();
	}

	#clearPeekTimer(): void {
		clearTimeout(this.#peekTimer);
		this.#peekTimer = undefined;
	}
}
