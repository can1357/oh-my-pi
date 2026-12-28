/**
 * Process watch: while a session's background jobs run, the `judge` role is
 * asked now and then whether each one still does what it should, and the jobs
 * that look stalled, failing, or up and waited on as if they would exit are
 * told to the agent, so a user need not ask "are you stuck?".
 *
 * When. Each running job is due for a look at the ages in
 * `async.processWatch.schedule` (30 s, 1, 2, 4, 8 and 16 minutes by default),
 * then every `async.processWatch.everySeconds` (30 minutes): hangs show early,
 * and a job that has run fine for hours is not asked about every minute. When
 * any job is due, one judgment covers every job running, over the session's
 * recent conversation. Nothing running, no ask. A job still queued is left out,
 * and its age counts from when it leaves the queue. A ten-hour job costs about
 * 25 asks.
 *
 * What. One choice per job. Jobs whose P(stalled) + P(failing) + P(ready)
 * reach `async.processWatch.threshold` are handed to the host as one notice,
 * which the session delivers at the agent's next turn boundary (ending a
 * `wait`), never by starting a turn between runs. There is no counter: a job
 * that stays stuck is told again at its next look.
 * Nothing here stops a job, and a judge that is unavailable, times out or
 * errors changes nothing.
 *
 * Ported from `src/intern/process_watch.py` of nace-ai/intern 0.30.1 (Apache-2.0;
 * see THIRD-PARTY-NOTICES.txt).
 */
import { type ChoiceAnswer, type Judge, type JsonValue, judgeQuestions, renderQuestion } from "@oh-my-pi/pi-ai";
import {
	PROCESS_WATCH_MESSAGE_TYPE,
	type ProcessWatchFlag,
	type ProcessWatchNotice,
} from "../session/transcript/messages";
import {
	formatDuration,
	logger,
	MAX_TIMER_DELAY_MS,
	prompt,
	sanitizeText,
	truncate,
	untilAborted,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import questionFile from "../prompts/judge/process-watch.json" with { type: "json" };
import noticeTemplate from "../prompts/system/process-watch-notice.md" with { type: "text" };
import { escapeHarnessTags } from "../session/harness-tags";
import type { CustomMessage } from "../session/messages";
import type { YieldQueue } from "../session/yield-queue";
import { skipLateRead } from "../thread/rpc";
import {
	cfgAsyncProcessWatchEnabled,
	cfgAsyncProcessWatchEverySeconds,
	cfgAsyncProcessWatchSchedule,
	cfgAsyncProcessWatchThreshold,
} from "../tools/settings";
import { type HostPressure, hostStrain, summarizeHostPressure } from "./host-pressure";
import type { AsyncJob } from "./job-manager";
import { jobOutputSources, type JobOutputTail, normalizeOutputLine, tailOutputSource } from "./job-output";

const QUESTIONS = judgeQuestions(questionFile);

/** One label the judge can give a running job. */
export type ProcessVerdict = keyof (typeof questionFile)["check"]["criteria"];

/** Verdicts the agent is told about. */
const FLAGGED = ["stalled", "failing", "ready"] as const satisfies readonly ProcessVerdict[];
type FlaggedVerdict = (typeof FLAGGED)[number];

/**
 * A look due within this share of the gap since the look before it counts as
 * come at a check, so two jobs that started moments apart share one judgment
 * rather than two.
 */
const DUE_SLACK = 0.1;

/**
 * Deadline for one whole look, whatever the judge chain does inside it: a hung
 * provider must not hold the watch, since no later look is armed until this one
 * settles. A look that runs out is aborted and the next comes on schedule.
 */
const LOOK_TIMEOUT_MS = 30_000;
/** Deadline for the reads of one look, so one that hangs (a dead network mount) leaves the judge its time. */
const READ_TIMEOUT_MS = 5_000;
/** Wait before the next try once main did not answer a read of the job list in time. */
const LATE_READ_RETRY_MS = 5_000;
/** Aborts the look in flight when the setting is turned off. */
const TURNED_OFF = new Error("the process watch was turned off");
/** Aborts the look in flight when a session transition starts. */
const HELD = new Error("the session is changing");

/** Trailing output lines shown to the judge and in the notice. */
const LAST_OUTPUT_LINES = 3;
/** Characters kept of each of those lines. */
const LAST_OUTPUT_LINE_CHARS = 200;
/** Newest bytes read from a job's streams, enough that a secret above the shown lines is still masked whole. */
const OUTPUT_READ_BYTES = 64 * 1024;
/** Characters of a command shown to the judge and in the notice. */
const COMMAND_CHARS = 400;

/** The judge's answer for one job at one look; every look logs them all. */
export interface ProcessWatchVerdictRecord {
	/** The job's id as the judge saw it, masked like the command. */
	jobId: string;
	command: string;
	ageMs: number;
	verdict: string;
	/** P(stalled) + P(failing) + P(ready). */
	flagProbability: number;
	flagged: boolean;
}

export interface ProcessWatchHost {
	settings: Settings;
	/** The session's own unsettled background jobs, queued ones included; a `/tan` is the user's, not the session's. */
	runningJobs(): AsyncJob[];
	/** Calls `listener` whenever one of the session's jobs starts to run in the background; returns the unsubscribe. */
	onJobStarted(listener: () => void): () => void;
	/** The judge for one look; resolved per look so role and credential changes apply. */
	judge(): Judge;
	/** The session's recent conversation, already masked, shown to the judge beside the jobs. */
	recent(): JsonValue;
	/**
	 * `text` with the session's secrets masked, values a secret pattern matched in an
	 * earlier call included. Applied to each job text whole: once it is cut or its
	 * lines are joined, a secret no longer matches.
	 */
	mask(text: string): string;
	/** Host resource snapshot shown to the judge as `host`; omitted or `undefined` leaves it out. */
	hostPressure?(): Promise<HostPressure | undefined>;
	/**
	 * Hands the agent-facing notice of one completed look, with no jobs when
	 * nothing was flagged, so a newer verdict always replaces an older one.
	 * A look that failed or timed out calls nothing.
	 */
	notify(look: ProcessWatchLook): void;
}

/** What one completed look tells the agent. */
export interface ProcessWatchLook {
	/** The flagged jobs, each with the generation judged: a later job can take the id of one that is gone. */
	jobs: { generation: number; flag: ProcessWatchFlag }[];
	/** Host strain the look's snapshot showed, when a flagged job looks stalled. */
	hostStrain?: string[];
}

/** A job as one look shows it, every text masked. `id` is what the judge sees; `job.id` stays the agent's handle. */
interface ShownJob {
	job: AsyncJob;
	id: string;
	command: string;
	intent?: string;
	ageMs: number;
	quietMs?: number;
	/** The streams omp captures hold nothing; the job may still write where omp cannot see. */
	silent?: boolean;
	lastOutput?: string;
}

/** Watches one session's background jobs from their start; `poke` it when its settings may have changed. */
export class ProcessWatch {
	readonly #host: ProcessWatchHost;
	/**
	 * Age, in ms, each running job had at its last look: an age, not a count, still holds when the
	 * schedule changes. By generation, since a later job can take the id of one that is gone.
	 */
	readonly #lookedAt = new Map<number, number>();
	#timer: NodeJS.Timeout | undefined;
	#inFlight: AbortController | undefined;
	readonly #unsubscribe: () => void;
	#disposed = false;
	#held = false;

	constructor(host: ProcessWatchHost) {
		this.#host = host;
		this.#unsubscribe = host.onJobStarted(() => this.poke());
	}

	/** Watch the jobs running now: (re)arm the timer for the next look due. */
	poke(): void {
		if (this.#disposed) return;
		if (!this.#inFlight) this.#arm();
		else if (!cfgAsyncProcessWatchEnabled.get(this.#host.settings)) {
			this.#inFlight.abort(TURNED_OFF);
		}
	}

	/**
	 * End the look in flight and make none until {@link resume}. While the session is replaced, its jobs,
	 * conversation and secrets can belong to different sessions, so a look could show one session's text without
	 * masking the secrets only that session knows.
	 */
	hold(): void {
		this.#held = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#inFlight?.abort(HELD);
	}

	/** Watch again after {@link hold}. */
	resume(): void {
		if (!this.#held) return;
		this.#held = false;
		this.poke();
	}

	/** Stop watching; an in-flight judgment is aborted and its answer ignored. */
	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#inFlight?.abort();
		this.#inFlight = undefined;
		this.#unsubscribe();
		this.#lookedAt.clear();
	}

	#arm(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#disposed || this.#held) return;
		if (!cfgAsyncProcessWatchEnabled.get(this.#host.settings)) return;
		const jobs = this.#running();
		if (!jobs?.length) return;
		// A delay past the timer limit would run at once: cut it short, and #look re-arms when nothing is due yet.
		this.#lookIn(Math.min(Math.max(0, this.#untilDue(jobs)), MAX_TIMER_DELAY_MS));
	}

	#lookIn(delay: number): void {
		this.#timer = setTimeout(() => void this.#look(), delay);
		this.#timer.unref?.();
	}

	/**
	 * Jobs that have started, forgetting the looks of jobs that are gone. On a worker the read is a sync call
	 * to main: when main answers too late this is undefined and the next look is set, which takes no read.
	 * Call it only with no timer set.
	 */
	#running(): AsyncJob[] | undefined {
		let jobs: AsyncJob[];
		try {
			jobs = this.#host.runningJobs().filter(job => job.status === "running" && !job.queued);
		} catch (error) {
			skipLateRead(error, "Process watch look");
			this.#lookIn(LATE_READ_RETRY_MS);
			return undefined;
		}
		const live = new Set(jobs.map(job => job.generation));
		for (const generation of this.#lookedAt.keys()) if (!live.has(generation)) this.#lookedAt.delete(generation);
		return jobs;
	}

	/** Age, in ms, at which a job last looked at when `lookedAt` ms old is due again; the first age when it had no look. */
	#nextDueMs(lookedAt: number | undefined): number {
		const schedule = cfgAsyncProcessWatchSchedule.get(this.#host.settings);
		let previous = 0;
		for (const seconds of schedule) {
			const due = seconds * 1000;
			if (lookedAt === undefined || due - (due - previous) * DUE_SLACK > lookedAt) return due;
			previous = due;
		}
		const every = cfgAsyncProcessWatchEverySeconds.get(this.#host.settings) * 1000;
		const repeats = Math.floor(((lookedAt ?? 0) - previous) / every + DUE_SLACK) + 1;
		return previous + every * Math.max(1, repeats);
	}

	/** Time, in ms, until the first of these jobs is due for a look; not positive once one is. */
	#untilDue(jobs: readonly AsyncJob[]): number {
		const now = Date.now();
		let wait = Number.POSITIVE_INFINITY;
		for (const job of jobs) {
			wait = Math.min(wait, this.#nextDueMs(this.#lookedAt.get(job.generation)) - (now - startedAt(job)));
		}
		return wait;
	}

	/** Record a look at every one of these jobs, at the age each has now. */
	#recordLook(jobs: readonly AsyncJob[]): void {
		const now = Date.now();
		for (const job of jobs) this.#lookedAt.set(job.generation, now - startedAt(job));
	}

	async #look(): Promise<void> {
		this.#timer = undefined;
		if (this.#disposed || !cfgAsyncProcessWatchEnabled.get(this.#host.settings)) return;
		const jobs = this.#running();
		if (!jobs?.length) return;
		if (this.#untilDue(jobs) > 0) {
			this.#arm();
			return;
		}
		const controller = new AbortController();
		this.#inFlight = controller;
		const deadline = setTimeout(
			() => controller.abort(new Error(`judge gave no answer within ${LOOK_TIMEOUT_MS / 1000}s`)),
			LOOK_TIMEOUT_MS,
		);
		deadline.unref?.();
		try {
			await this.#check(jobs, controller.signal);
		} catch (error) {
			if (!this.#disposed) {
				const cause = controller.signal.aborted ? controller.signal.reason : error;
				logger.debug("process-watch: look failed", {
					error: cause instanceof Error ? cause.message : String(cause),
				});
			}
		} finally {
			clearTimeout(deadline);
			if (this.#inFlight === controller) this.#inFlight = undefined;
			if (!this.#disposed) {
				// Count the look only for the jobs it judged: a job that started while it was in flight keeps its
				// own schedule. A look the setting or a session transition cut short judged none, so its jobs are
				// still due. Recorded without a read, so a late one cannot repeat the look; arming forgets the jobs
				// that are gone.
				const { reason } = controller.signal;
				if (reason !== TURNED_OFF && reason !== HELD) this.#recordLook(jobs);
				this.#arm();
			}
		}
	}

	async #check(jobs: readonly AsyncJob[], signal: AbortSignal): Promise<void> {
		// A read that fails or hangs only leaves its part out.
		const read = <T>(part: Promise<T>): Promise<T | undefined> =>
			withTimeout(part, READ_TIMEOUT_MS, "process-watch read timed out", signal).catch(() => undefined);
		const [pressure, outputs] = await Promise.all([
			this.#host.hostPressure ? read(this.#host.hostPressure()) : undefined,
			Promise.all(jobs.map(job => read(readStreams(job)))),
		]);
		if (signal.aborted) return;
		const now = Date.now();
		const mask = (text: string) => this.#host.mask(text);
		const describeAll = () => ({
			recent: this.#host.recent(),
			shown: jobs.map((job, i) => describe(job, outputs[i], now, mask)),
		});
		// Twice, from the same texts: a secret pattern may match a value in one text only, and the first pass finds
		// it for all of them.
		describeAll();
		const { recent, shown } = describeAll();
		const questions: Record<string, (typeof QUESTIONS)["check"]> = {};
		for (const [i, entry] of shown.entries()) {
			// Named by id only: the command sits in `state.processes`, which the judge
			// redacts, while question text goes out as written.
			questions[`p${i}`] = renderQuestion(QUESTIONS.check, {
				id: entry.id,
				age: formatDuration(entry.ageMs),
				quiet: entry.quietMs === undefined ? undefined : formatDuration(entry.quietMs),
				silent: entry.silent,
			});
		}
		const state = {
			recent,
			...(pressure ? { host: summarizeHostPressure(pressure) } : {}),
			processes: shown.map(entry => ({
				id: entry.id,
				command: entry.command,
				...(entry.intent ? { intent: entry.intent } : {}),
				running_for: formatDuration(entry.ageMs),
				...(entry.quietMs === undefined ? {} : { quiet_for: formatDuration(entry.quietMs) }),
				...(entry.silent ? { output: "none seen in the streams omp captures" } : {}),
				...(entry.lastOutput ? { last_output: entry.lastOutput } : {}),
			})),
		};
		const judge = this.#host.judge();
		// Raced against the look's signal: a judge that ignores its abort signal still releases the watch.
		const { answers } = await untilAborted(signal, judge.judge({ state, questions }, { signal }));
		if (signal.aborted || this.#disposed) return;

		const threshold = cfgAsyncProcessWatchThreshold.get(this.#host.settings);
		const verdicts: ProcessWatchVerdictRecord[] = [];
		const flagged: ProcessWatchLook["jobs"] = [];
		for (const [i, entry] of shown.entries()) {
			const answer = answers[`p${i}`];
			if (answer?.type !== "choice") continue;
			if (!fits(answer)) {
				logger.debug("process-watch: malformed answer", { jobId: entry.id });
				continue;
			}
			const flagProbability = flagShare(answer);
			const isFlagged = flagProbability >= threshold;
			verdicts.push({
				jobId: entry.id,
				command: entry.command,
				ageMs: entry.ageMs,
				verdict: answer.choice,
				flagProbability,
				flagged: isFlagged,
			});
			if (isFlagged) {
				flagged.push({
					generation: entry.job.generation,
					flag: {
						jobId: entry.job.id,
						command: entry.command,
						ageMs: entry.ageMs,
						...(entry.quietMs === undefined ? {} : { quietMs: entry.quietMs }),
						...(entry.silent ? { silent: true } : {}),
						...(entry.lastOutput ? { lastOutput: entry.lastOutput } : {}),
						verdict: worst(answer),
					},
				});
			}
		}
		logger.info("process-watch: look", { judge: judge.label, threshold, verdicts });
		const strain = pressure && flagged.some(({ flag }) => flag.verdict === "stalled") ? hostStrain(pressure) : [];
		this.#host.notify(strain.length > 0 ? { jobs: flagged, hostStrain: strain } : { jobs: flagged });
	}
}

/** When a job began to run: a queued one when it left the queue, any other when it was registered. */
function startedAt(job: AsyncJob): number {
	return job.dequeuedAt ?? job.startTime;
}

/** What a job's output streams hold: the newest text, and when any stream was last written. */
interface StreamOutput {
	tail?: JobOutputTail;
	modified?: number;
	/** The streams were read and the job has written nothing to any of them. */
	empty: boolean;
}

/** Reads a job's streams: when each was last written, and the newest text of the one that shows the job best. */
async function readStreams(job: AsyncJob): Promise<StreamOutput> {
	const sources = await jobOutputSources(job);
	let modified: number | undefined;
	for (const source of sources) {
		if (source.modified !== undefined) modified = Math.max(modified ?? source.modified, source.modified);
	}
	return {
		tail: await tailOutputSource(sources)?.readTail(OUTPUT_READ_BYTES),
		modified,
		// A released job lists no streams at all, which says nothing about what it wrote.
		empty: sources.length > 0 && sources.every(source => source.bytes === 0),
	};
}

function describe(
	job: AsyncJob,
	streams: StreamOutput | undefined,
	now: number,
	mask: (text: string) => string,
): ShownJob {
	const source = job.process?.command ?? job.label;
	// Masked as written, and once more without the terminal escapes that can hide a secret they split.
	const command = truncate(
		mask(sanitizeText(mask(source)))
			.trim()
			.replace(/\s*\r?\n\s*/g, " "),
		COMMAND_CHARS,
	);
	// The progress text of a job with streams is a view of them whose long lines were cut before it was
	// masked, so it never stands in for a stream, not even for one that could not be read.
	const progress = job.latestDetails?.watchText ?? job.progressText;
	const output = job.outputs ? streams?.tail : progress ? { text: progress, cut: false } : undefined;
	const lastOutput = output && lastLines(output, mask);
	// Nor does its time: a command or cell reports its still empty output as progress when it starts.
	const lastOutputAt = job.outputs ? streams?.modified : job.lastProgressAt;
	return {
		job,
		id: mask(job.id),
		command,
		...(job.intent ? { intent: mask(job.intent) } : {}),
		ageMs: Math.max(0, now - startedAt(job)),
		...(lastOutputAt === undefined
			? streams?.empty
				? { silent: true }
				: {}
			: { quietMs: Math.max(0, now - lastOutputAt) }),
		...(lastOutput ? { lastOutput } : {}),
	};
}

/**
 * The last non-blank lines of a job's output, an unfinished one included, each clipped. Masked from the
 * output as the job wrote it: `text` was masked when it was read, before the look knew every value, and a
 * value masked in part by then is no longer recognized. A job handed over by a subagent was masked with
 * that agent's secrets, which this session may not know, so only what both maskings leave is shown.
 */
function lastLines({ text, raw, cut }: JobOutputTail, mask: (text: string) => string): string | undefined {
	let lines = maskedLines(text, cut, mask);
	if (raw !== undefined) {
		const own = maskedLines(raw, cut, mask);
		// From the end: a secret on several lines can be one line in the other.
		const count = Math.min(own.length, lines.length);
		const theirs = lines.slice(lines.length - count);
		lines = own.slice(own.length - count).map((line, i) => commonText(line, theirs[i]!));
	}
	if (lines.length === 0) return undefined;
	return lines.map(line => truncate(line, LAST_OUTPUT_LINE_CHARS)).join("\n");
}

/**
 * The last non-blank lines of `text`, masked as written, since tidying changes tabs and line ends inside a
 * secret, and once more after it, since escapes within a secret hid it until then.
 */
function maskedLines(text: string, cut: boolean, mask: (text: string) => string): string[] {
	let written = mask(text);
	// The rest of a line that began before the text may be the rest of a secret.
	if (cut) written = written.slice(written.search(/[\r\n]|$/));
	return mask(
		written
			.split("\n")
			.map(line => normalizeOutputLine(line))
			.join("\n"),
	)
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => line.length > 0)
		.slice(-LAST_OUTPUT_LINES);
}

/** What `a` and `b` both start and end with, and a marker for what differs between them. */
function commonText(a: string, b: string): string {
	if (a === b) return a;
	const length = Math.min(a.length, b.length);
	let start = 0;
	while (start < length && a[start] === b[start]) start++;
	let end = 0;
	while (end < length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
	// Whole words and placeholders only: a replacement can begin or end like the value it stands for.
	while (start > 0 && /[\w$:]/.test(a[start - 1]!)) start--;
	while (end > 0 && /[\w$:]/.test(a[a.length - end]!)) end--;
	return `${a.slice(0, start)}[masked]${a.slice(a.length - end)}`;
}

/**
 * Whether a choice answer is one this watch can read: its choice and every
 * probability name a verdict, and each probability is in 0..1. The judge
 * trusts answers past their type, so a malformed one is skipped, not summed.
 */
function fits(answer: ChoiceAnswer): boolean {
	if (!Object.hasOwn(QUESTIONS.check.criteria, answer.choice)) return false;
	const { probabilities } = answer;
	if (typeof probabilities !== "object" || probabilities === null) return false;
	for (const [verdict, p] of Object.entries(probabilities)) {
		if (!Object.hasOwn(QUESTIONS.check.criteria, verdict)) return false;
		if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) return false;
	}
	return true;
}

/** P(stalled) + P(failing) + P(ready). */
function flagShare(answer: ChoiceAnswer): number {
	let share = 0;
	for (const verdict of FLAGGED) share += answer.probabilities[verdict] ?? 0;
	return share;
}

/** Which of stalled, failing and ready the judge put most on. */
function worst(answer: ChoiceAnswer): FlaggedVerdict {
	let best: FlaggedVerdict = FLAGGED[0];
	for (const verdict of FLAGGED) {
		if ((answer.probabilities[verdict] ?? 0) > (answer.probabilities[best] ?? 0)) best = verdict;
	}
	return best;
}

/**
 * Registers process-watch notices on a session's yield queue and returns the
 * {@link ProcessWatchHost.notify} that queues one. The queue injects a notice
 * at the agent's next turn boundary and a pending one ends a `wait`, but it
 * never starts a turn between runs: a job left running on purpose must not
 * wake an idle agent at every look. Every completed look replaces the notice
 * not yet delivered: a look that flags nothing withdraws it, so a verdict the
 * latest look ruled out never reaches the agent. A notice names only the jobs
 * `isWatched` still reports, by id and generation, as running, owned by the
 * session and watched when it is injected; with none left it is dropped.
 */
export function registerProcessWatchDelivery(
	queue: YieldQueue,
	isWatched: (jobId: string, generation: number) => boolean,
): (look: ProcessWatchLook) => void {
	queue.register<ProcessWatchLook>(PROCESS_WATCH_MESSAGE_TYPE, {
		skipIdleFlush: true,
		isStale: look => !look.jobs.some(({ flag, generation }) => isWatched(flag.jobId, generation)),
		build: looks => {
			const latest = looks[looks.length - 1];
			if (!latest) return null;
			const running = latest.jobs.filter(({ flag, generation }) => isWatched(flag.jobId, generation));
			// Strain is told as the cause of a stall: it goes with the last stalled job.
			const stalled = running.some(({ flag }) => flag.verdict === "stalled");
			return buildMessage(
				running.map(({ flag }) => flag),
				stalled ? latest.hostStrain : undefined,
			);
		},
	});
	return look => {
		queue.clear(PROCESS_WATCH_MESSAGE_TYPE);
		if (look.jobs.length > 0) queue.enqueue(PROCESS_WATCH_MESSAGE_TYPE, look);
	};
}

function buildMessage(
	jobs: ProcessWatchFlag[],
	strain: string[] | undefined,
): CustomMessage<ProcessWatchNotice> | null {
	if (jobs.length === 0) return null;
	const content = prompt.render(noticeTemplate, {
		hostStrain: strain && strain.length > 0 ? strain.join(", ") : undefined,
		jobs: jobs.map(job => ({
			jobId: job.jobId,
			command: escapeHarnessTags(job.command),
			age: formatDuration(job.ageMs),
			quiet: job.quietMs === undefined ? undefined : formatDuration(job.quietMs),
			silent: job.silent,
			lastOutput: job.lastOutput === undefined ? undefined : escapeHarnessTags(job.lastOutput),
			[job.verdict]: true,
		})),
	});
	return {
		role: "custom",
		customType: PROCESS_WATCH_MESSAGE_TYPE,
		content,
		display: true,
		attribution: "agent",
		details: strain && strain.length > 0 ? { jobs, hostStrain: strain } : { jobs },
		timestamp: Date.now(),
	};
}
