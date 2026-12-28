import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Judge, type JudgmentRequest, type JudgmentResult, tokenUsage } from "@oh-my-pi/pi-ai";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { PipeStreamInfo, PipeStreams } from "@oh-my-pi/pi-natives";
import type { HostPressure } from "@oh-my-pi/pi-coding-agent/async/host-pressure";
import { LineJournal, runJobOutputs } from "@oh-my-pi/pi-coding-agent/async/job-output";
import { ProcessWatch, registerProcessWatchDelivery } from "@oh-my-pi/pi-coding-agent/async/process-watch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { YieldQueue } from "@oh-my-pi/pi-coding-agent/session/yield-queue";
import {
	type CustomMessage,
	PROCESS_WATCH_MESSAGE_TYPE,
	type ProcessWatchNotice,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { cfgAsyncProcessWatchEnabled, cfgAsyncProcessWatchSchedule } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { RpcTimeoutError } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { createInMemoryAuthStorage, sonnet } from "./helpers/agent-session-setup";

type Probabilities = Record<string, number>;

/** A judge answering for the jobs `running()` lists, as `answer(jobId)` says; records every request. */
class FakeJudge implements Judge {
	readonly label = "fake/judge";
	readonly requests: JudgmentRequest[] = [];
	answer: (jobId: string) => Probabilities = () => ({ progressing: 1 });
	/** Replaces the well-formed answer for a job when it returns one, as a judge past its type check might. */
	raw: (jobId: string) => unknown = () => undefined;
	fail = false;
	/** Never answers and ignores its abort signal, like a provider that hangs. */
	hang = false;

	constructor(readonly running: () => AsyncJob[]) {}

	async judge<Q extends JudgmentRequest["questions"]>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
		this.requests.push(request);
		if (this.fail) throw new Error("judge unavailable");
		if (this.hang) return Promise.withResolvers<JudgmentResult<Q>>().promise;
		const answers: Record<string, unknown> = {};
		for (const [i, running] of this.running().entries()) {
			const raw = this.raw(running.id);
			if (raw !== undefined) {
				answers[`p${i}`] = raw;
				continue;
			}
			const probabilities = this.answer(running.id);
			const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0];
			answers[`p${i}`] = { type: "choice", choice, probabilities, confidence: 1 };
		}
		return {
			api: "fake",
			provider: "fake",
			model: "judge",
			answers: answers as JudgmentResult<Q>["answers"],
			usage: tokenUsage(0, 0),
		};
	}
}

let generation = 0;

function job(id: string, command: string, output?: string): AsyncJob {
	const now = Date.now();
	return {
		id,
		generation: ++generation,
		type: "bash",
		status: "running",
		startTime: now,
		label: command,
		abortController: new AbortController(),
		promise: Promise.resolve(),
		process: { command, cwd: "/repo", pids: () => [] },
		...(output === undefined ? {} : { progressText: output, lastProgressAt: now }),
	};
}

/** Lets a look's judgment settle and the watch re-arm. */
async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function advance(seconds: number): Promise<void> {
	vi.advanceTimersByTime(seconds * 1000);
	await flush();
}

/** The process-watch notices the agent gets at its next turn boundary. */
function drain(queue: YieldQueue): CustomMessage<ProcessWatchNotice>[] {
	return queue
		.drainLazy()
		.map(thunk => thunk())
		.filter(
			(message): message is CustomMessage<ProcessWatchNotice> =>
				message?.role === "custom" && message.customType === PROCESS_WATCH_MESSAGE_TYPE,
		);
}

describe("ProcessWatch", () => {
	let jobs: AsyncJob[];
	let judge: FakeJudge;
	let queue: YieldQueue;
	let watch: ProcessWatch;
	let settings: Settings;
	/** Reads of the job list so far, how many of the next ones main answers too late, and what every read throws. */
	let reads: number;
	let lateReads: number;
	let readError: Error | undefined;

	function start(overrides: Record<string, unknown> = {}, host?: HostPressure | Promise<HostPressure>): void {
		settings = Settings.isolated({ "async.processWatch.enabled": true, ...overrides });
		queue = new YieldQueue({
			isStreaming: () => true,
			injectIdle: async () => {},
			scheduleIdleFlush: () => {},
		});
		watch = new ProcessWatch({
			settings,
			runningJobs: () => {
				reads++;
				if (readError) throw readError;
				if (lateReads > 0) {
					lateReads--;
					throw new RpcTimeoutError("Sync RPC obj on w1 got no reply within 1000ms");
				}
				return jobs;
			},
			onJobStarted: () => () => {},
			mask: text => text,
			judge: () => judge,
			recent: () => [{ role: "user", text: "run the integration suite" }],
			...(host ? { hostPressure: async () => host } : {}),
			notify: registerProcessWatchDelivery(queue, (jobId, generation) =>
				jobs.some(j => j.id === jobId && j.generation === generation),
			),
		});
		watch.poke();
	}

	beforeEach(() => {
		vi.useFakeTimers();
		jobs = [];
		reads = 0;
		lateReads = 0;
		readError = undefined;
		judge = new FakeJudge(() => jobs);
	});

	afterEach(() => {
		watch?.dispose();
		vi.useRealTimers();
	});

	it("looks at each configured age, then at the repeat interval, with one ask covering every running job", async () => {
		jobs = [job("bg1", "bun test"), job("bg2", "bun run dev")];
		start({ "async.processWatch.schedule": [10, 20], "async.processWatch.everySeconds": 100 });

		await advance(9);
		expect(judge.requests).toHaveLength(0);
		await advance(1);
		expect(judge.requests).toHaveLength(1);
		expect(Object.keys(judge.requests[0]!.questions)).toEqual(["p0", "p1"]);
		await advance(10);
		expect(judge.requests).toHaveLength(2);
		await advance(99);
		expect(judge.requests).toHaveLength(2);
		await advance(1);
		expect(judge.requests).toHaveLength(3);
		await advance(100);
		expect(judge.requests).toHaveLength(4);
	});

	it("waits out a repeat interval longer than one timer can hold, without asking early or in a loop", async () => {
		const day = 24 * 60 * 60;
		jobs = [job("bg1", "bun run dev")];
		start({ "async.processWatch.schedule": [10], "async.processWatch.everySeconds": 26 * day });

		await advance(10);
		expect(judge.requests).toHaveLength(1);
		for (let i = 0; i < 5; i++) await advance(1);
		expect(judge.requests).toHaveLength(1);
		await advance(25 * day);
		expect(judge.requests).toHaveLength(1);
		await advance(day);
		expect(judge.requests).toHaveLength(2);
	});

	it("keeps the repeat interval fixed on a long run, sharing each ask between jobs started moments apart", async () => {
		jobs = [job("bg1", "bun run train")];
		start({ "async.processWatch.schedule": [30, 120, 960], "async.processWatch.everySeconds": 1800 });
		await advance(2);
		jobs = [...jobs, job("bg2", "bun run dev")];
		watch.poke();
		await advance(8);

		const lookAges: number[] = [];
		for (let age = 20; age <= 36_000; age += 10) {
			const before = judge.requests.length;
			await advance(10);
			if (judge.requests.length > before) lookAges.push(age);
		}
		const repeats = Array.from({ length: 19 }, (_, i) => 960 + 1800 * (i + 1));
		expect(lookAges).toEqual([30, 120, 960, ...repeats]);
	});

	it("tells the agent once, at the next turn boundary, about a job judged stalled above the threshold", async () => {
		jobs = [job("bg1", "npm install", "fetching metadata\nretrying registry"), job("bg2", "bun test", "12 pass")];
		judge.answer = id => (id === "bg1" ? { stalled: 0.7, progressing: 0.3 } : { progressing: 0.9, stalled: 0.1 });
		start();

		await advance(30);
		const messages = drain(queue);
		expect(messages).toHaveLength(1);
		const { content, details } = messages[0]!;
		expect(details?.jobs).toEqual([
			expect.objectContaining({
				jobId: "bg1",
				verdict: "stalled",
				lastOutput: "fetching metadata\nretrying registry",
			}),
		]);
		// The agent reads the content: it carries the flagged job's id and output, and nothing of the healthy one.
		expect(content).toContain("bg1");
		expect(content).toContain("retrying registry");
		expect(content).not.toContain("bg2");
		expect(drain(queue)).toHaveLength(0);
	});

	it("keeps only the latest look's notice when an earlier one was not delivered yet", async () => {
		jobs = [job("bg1", "bun run dev")];
		judge.answer = () => ({ stalled: 0.8, unclear: 0.2 });
		start();
		await advance(30);
		judge.answer = () => ({ ready: 0.9, unclear: 0.1 });
		await advance(30);

		const messages = drain(queue);
		expect(messages).toHaveLength(1);
		expect(messages[0]!.details?.jobs.map(flag => [flag.jobId, flag.verdict])).toEqual([["bg1", "ready"]]);
	});

	it("says nothing when the flagged share stays below the threshold", async () => {
		jobs = [job("bg1", "cargo build")];
		judge.answer = () => ({ stalled: 0.3, failing: 0.2, progressing: 0.5 });
		start();

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		expect(drain(queue)).toHaveLength(0);
	});

	it("shows the judge the host snapshot and names host strain in a stall notice", async () => {
		const gib = 1024 ** 3;
		jobs = [job("bg1", "cargo build --release", "Compiling serde v1.0")];
		judge.answer = () => ({ stalled: 0.8, progressing: 0.2 });
		start(
			{},
			{
				cpu: { some: { avg10: 4, avg60: 3 } },
				memory: { some: { avg10: 40, avg60: 35 }, full: { avg10: 20, avg60: 15 } },
				io: { some: { avg10: 1, avg60: 1 } },
				memTotalBytes: 16 * gib,
				memAvailableBytes: 0.5 * gib,
				swapTotalBytes: 0,
				swapFreeBytes: 0,
				diskTotalBytes: 200 * gib,
				diskFreeBytes: 120 * gib,
			},
		);

		await advance(30);
		const state = judge.requests[0]!.state;
		const host = typeof state === "object" && !Array.isArray(state) && "host" in state ? state.host : undefined;
		expect(host).toEqual({
			psi: {
				cpu: { some10: 4, some60: 3 },
				memory: { some10: 40, some60: 35, full10: 20, full60: 15 },
				io: { some10: 1, some60: 1 },
			},
			memory_gib: { available: 0.5, total: 16 },
			swap_gib: { used: 0, total: 0 },
			disk_gib: { free: 120, total: 200 },
		});
		const messages = drain(queue);
		expect(messages).toHaveLength(1);
		expect(messages[0]!.details?.jobs.map(flag => [flag.jobId, flag.verdict])).toEqual([["bg1", "stalled"]]);
		expect(messages[0]!.details?.hostStrain).toEqual(["memory pressure"]);
	});

	it("leaves host strain out once the stalled job it explains has ended", async () => {
		jobs = [job("bg1", "cargo build"), job("bg2", "bun run dev")];
		judge.answer = id => ({ [id === "bg1" ? "stalled" : "ready"]: 1 });
		const calm = { some: { avg10: 0, avg60: 0 } };
		start(
			{},
			{
				cpu: calm,
				memory: { ...calm, full: { avg10: 90, avg60: 90 } },
				io: calm,
				memTotalBytes: 16,
				memAvailableBytes: 8,
				swapTotalBytes: 0,
				swapFreeBytes: 0,
				diskTotalBytes: 200,
				diskFreeBytes: 120,
			},
		);

		await advance(30);
		jobs = jobs.filter(running => running.id === "bg2");
		const details = drain(queue)[0]!.details;
		expect(details?.jobs.map(flag => flag.jobId)).toEqual(["bg2"]);
		expect(details?.hostStrain).toBeUndefined();
	});

	it("honors a configured threshold", async () => {
		jobs = [job("bg1", "cargo build")];
		judge.answer = () => ({ stalled: 0.3, failing: 0.2, progressing: 0.5 });
		start({ "async.processWatch.threshold": 0.5 });

		await advance(30);
		expect(drain(queue)).toHaveLength(1);
	});

	it("names a job by id only in the question text, leaving its command to the redacted state", async () => {
		jobs = [job("bg1", "curl -H 'Authorization: Bearer secret-token' https://example.com")];
		start();

		await advance(30);
		const request = judge.requests[0]!;
		const question = request.questions.p0!;
		expect(question.instructions).toContain("bg1");
		expect(question.instructions).not.toContain("secret-token");
		expect(JSON.stringify(request.state)).toContain("secret-token");
	});

	it("removes terminal escapes from a command before the judge, the notice and the card get it", async () => {
		jobs = [job("bg1", "printf '\x1b[2J\x1b[5;1Hx\x07'\r\nsleep 600")];
		judge.answer = () => ({ stalled: 1 });
		start();

		await advance(30);
		const command = "printf 'x' sleep 600";
		expect(judge.requests[0]!.state).toMatchObject({ processes: [{ command }] });
		const { content, details } = drain(queue)[0]!;
		expect(details?.jobs[0]?.command).toBe(command);
		expect(content).toContain(command);
	});

	it("skips a choice answer with no probabilities and still judges the other jobs", async () => {
		jobs = [job("bg1", "npm install"), job("bg2", "bun test")];
		judge.raw = id => (id === "bg1" ? { type: "choice", choice: "stalled", confidence: 1 } : undefined);
		judge.answer = () => ({ stalled: 0.9, progressing: 0.1 });
		start();

		await advance(30);
		const messages = drain(queue);
		expect(messages).toHaveLength(1);
		expect(messages[0]!.details?.jobs.map(flag => flag.jobId)).toEqual(["bg2"]);
	});

	it("skips a choice answer whose probabilities fall outside 0..1 or name no verdict", async () => {
		jobs = [job("bg1", "cargo build"), job("bg2", "make"), job("bg3", "bun test")];
		judge.raw = id =>
			id === "bg1"
				? { type: "choice", choice: "failing", probabilities: { failing: 2, progressing: -1 }, confidence: 1 }
				: id === "bg2"
					? { type: "choice", choice: "stalled", probabilities: { stalled: 0.7, bogus: 0.3 }, confidence: 1 }
					: undefined;
		judge.answer = () => ({ progressing: 0.9, stalled: 0.1 });
		start();

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		expect(drain(queue)).toHaveLength(0);
	});

	it("stops watching a job once it finishes and drops its pending notice", async () => {
		jobs = [job("bg1", "sleep 100")];
		judge.answer = () => ({ stalled: 1 });
		start();

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		jobs = [];
		await advance(30);
		expect(judge.requests).toHaveLength(1);
		expect(drain(queue)).toHaveLength(0);
	});

	it("withdraws an undelivered notice when the next look finds the job healthy", async () => {
		jobs = [job("bg1", "npm install", "fetching metadata")];
		judge.answer = () => ({ stalled: 0.9, progressing: 0.1 });
		start();
		await advance(30);
		judge.answer = () => ({ progressing: 0.9, stalled: 0.1 });
		await advance(30);

		expect(judge.requests).toHaveLength(2);
		expect(drain(queue)).toHaveLength(0);
	});

	it("asks the judge without the reads that hang, such as a disk check on a dead network mount", async () => {
		const never = Promise.withResolvers<never>().promise;
		const hung: PipeStreams = {
			list: () => [],
			scan: () => never,
			read: () => null,
			readLines: () => never,
		};
		jobs = [
			job("bg1", "sleep 1000"),
			{ ...job("bg2", "make > /mnt/dead/log &"), outputs: runJobOutputs(undefined, hung) },
		];
		judge.answer = () => ({ stalled: 1 });
		start({}, never);

		await advance(30);
		expect(judge.requests).toHaveLength(0);
		await advance(5);
		expect(judge.requests).toHaveLength(1);
		expect(judge.requests[0]!.state).not.toHaveProperty("host");
		expect(drain(queue)[0]!.details?.jobs).toHaveLength(2);
	});

	it("bounds a look whose judge never answers and keeps looking on schedule", async () => {
		jobs = [job("bg1", "sleep 1000")];
		judge.hang = true;
		start();

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		// The hung look times out 30 s later; its looks due by then count as come.
		await advance(30);
		judge.hang = false;
		judge.answer = () => ({ stalled: 1 });
		await advance(59);
		expect(judge.requests).toHaveLength(1);
		await advance(1);
		expect(judge.requests).toHaveLength(2);
		expect(drain(queue)).toHaveLength(1);
	});

	it("keeps the schedule of a job that started while a look was in flight", async () => {
		jobs = [job("bg1", "sleep 1000")];
		judge.hang = true;
		start();

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		judge.hang = false;
		await advance(2);
		jobs = [...jobs, job("bg2", "bun test")];
		// The hung look times out with bg2 28 s old: its first look is still due at 30 s.
		await advance(28);
		expect(judge.requests).toHaveLength(1);
		await advance(2);
		expect(judge.requests).toHaveLength(2);
		expect(Object.keys(judge.requests[1]!.questions)).toEqual(["p0", "p1"]);
	});

	it("fails open: a judge error produces no notice and the next look still happens", async () => {
		jobs = [job("bg1", "sleep 100")];
		judge.fail = true;
		start();

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		expect(drain(queue)).toHaveLength(0);
		await advance(30);
		expect(judge.requests).toHaveLength(2);
		expect(drain(queue)).toHaveLength(0);
	});

	it("sets the next look when the read that would schedule it gets no answer in time", async () => {
		jobs = [job("bg1", "sleep 100")];
		lateReads = 1;
		start();

		await advance(29);
		expect(judge.requests).toHaveLength(0);
		await advance(1);
		expect(judge.requests).toHaveLength(1);
	});

	it("counts a look whose closing read gets no answer in time, and still makes the next one", async () => {
		jobs = [job("bg1", "sleep 100")];
		judge.answer = () => {
			if (judge.requests.length === 1) lateReads = 1;
			return { progressing: 1 };
		};
		start();

		await advance(30);
		await advance(29);
		expect(judge.requests).toHaveLength(1);
		await advance(1);
		expect(judge.requests).toHaveLength(2);
	});

	it.each<[string, () => void]>([
		["disposed", () => watch.dispose()],
		["turned off", () => cfgAsyncProcessWatchEnabled.override(settings, false)],
	])("reads nothing more after a late read once it is %s", async (_state, stop) => {
		jobs = [job("bg1", "sleep 100")];
		lateReads = 1;
		start();
		stop();

		await advance(120);
		expect(reads).toBe(1);
	});

	it("lets any other error of a job read surface", () => {
		start();
		readError = new Error("broken job list");
		expect(() => watch.poke()).toThrow("broken job list");
	});

	it("reads the last output and quiet time of a job that reports no progress from its output streams", async () => {
		const journal = new LineJournal();
		jobs = [{ ...job("bg1", "bun run dev &"), outputs: runJobOutputs(journal, undefined) }];
		judge.answer = () => ({ failing: 1 });
		start();

		await advance(20);
		journal.push("starting\nerror: port in use\nrestarting\nerror: port in use\n");
		await advance(10);
		expect(judge.requests[0]!.state).toMatchObject({
			processes: [{ quiet_for: "10.0s", last_output: "error: port in use\nrestarting\nerror: port in use" }],
		});
		expect(drain(queue)[0]!.content).toContain("port in use");
	});

	it("says only that no output was seen for a job that may write where omp cannot see", async () => {
		// omp taps no `local://` redirect, so the job's own empty output is all it sees.
		const outputs = runJobOutputs(new LineJournal(), undefined);
		jobs = [
			{ ...job("bg1", "make > local://build.log &"), outputs },
			// An auto-backgrounded command reports its still empty output as progress when its trace starts.
			{ ...job("bg2", "make > local://build.log", ""), outputs },
		];
		judge.answer = () => ({ stalled: 1 });
		start();

		await advance(30);
		expect(JSON.stringify(judge.requests[0]!.state)).not.toContain("quiet_for");
		const flags = drain(queue)[0]!.details!.jobs;
		expect(flags.map(flag => [flag.jobId, flag.silent, flag.quietMs])).toEqual([
			["bg1", true, undefined],
			["bg2", true, undefined],
		]);
	});

	it("claims no quiet time for a job whose output it cannot see", async () => {
		const unreadable: PipeStreamInfo = {
			id: 1,
			kind: "file",
			producer: "make",
			consumer: "/repo/build.log",
			lines: 1,
			partial: false,
			firstKeptLine: 1,
			total: 20,
			binary: false,
			open: true,
			modified: 0,
		};
		const native = (list: PipeStreamInfo[]): PipeStreams => ({
			list: () => list,
			scan: async () => list,
			read: () => null,
			readLines: async () => null,
		});
		jobs = [
			job("restored", "Helper"),
			{ ...job("released", "make &"), outputs: runJobOutputs(undefined, native([])) },
			{ ...job("unreadable", "make > build.log &"), outputs: runJobOutputs(undefined, native([unreadable])) },
			{
				...job("promoted", "make > build.log", ""),
				outputs: runJobOutputs(new LineJournal(), native([unreadable])),
			},
		];
		judge.answer = () => ({ stalled: 1 });
		start();

		await advance(30);
		expect(JSON.stringify(judge.requests[0]!.state)).toContain("build.log");
		expect(JSON.stringify(judge.requests[0]!.state)).not.toContain("quiet_for");
		// Told that a job wrote nothing, the agent may stop one that is writing.
		const flags = drain(queue)[0]!.details!.jobs;
		expect(flags.map(flag => [flag.jobId, flag.quietMs, flag.silent])).toEqual([
			["restored", undefined, undefined],
			["released", undefined, undefined],
			["unreadable", undefined, undefined],
			["promoted", undefined, undefined],
		]);
	});

	it("shows an unfinished last line, such as a prompt a job started with `cmd &` waits at", async () => {
		const journal = new LineJournal();
		jobs = [{ ...job("bg1", "./install.sh &"), outputs: runJobOutputs(journal, undefined) }];
		start();

		await advance(20);
		journal.push("Overwrite? [y/N] ");
		await advance(10);
		expect(judge.requests[0]!.state).toMatchObject({
			processes: [{ quiet_for: "10.0s", last_output: "Overwrite? [y/N]" }],
		});
	});

	it("counts quiet time from the newest write to a redirected file of a job with progress text", async () => {
		const log: PipeStreamInfo = {
			id: 1,
			kind: "file",
			producer: "make",
			consumer: "/repo/build.log",
			lines: 1,
			partial: false,
			firstKeptLine: 1,
			total: 20,
			binary: false,
			open: true,
			modified: Date.now(),
		};
		const native: PipeStreams = {
			list: () => [log],
			scan: async () => [log],
			read: () => null,
			readLines: async () => null,
		};
		const command = "echo building; make > build.log";
		const journal = new LineJournal();
		journal.push("building\n");
		jobs = [{ ...job("bg1", command, "building"), outputs: runJobOutputs(journal, native) }];
		judge.answer = () => ({ stalled: 1 });
		start();

		await advance(28);
		log.modified = Date.now();
		await advance(2);
		expect(judge.requests[0]!.state).toMatchObject({ processes: [{ quiet_for: "2.0s", last_output: "building" }] });
		expect(drain(queue)[0]!.details?.jobs[0]?.quietMs).toBe(2000);
	});

	it.each<[string, (manager: AsyncJobManager, run: () => Promise<string>) => void]>([
		["is registered", (manager, run) => manager.register("task", "Helper", run, { id: "Helper", ownerId: "Lead" })],
		[
			"is promoted from a foreground call",
			(manager, run) =>
				manager.backgroundJob(manager.register("bash", "bun test", run, { ownerId: "Lead", foreground: true })),
		],
		[
			"is handed over by a finishing subagent",
			(manager, run) => {
				manager.register("bash", "bun test", run, { ownerId: "Helper" });
				manager.transferJobs("Helper", "Lead");
			},
		],
	])("looks on schedule at a job that %s while no tool call ends", async (_how, startJob) => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const done = Promise.withResolvers<string>();
		try {
			judge = new FakeJudge(() => manager.getRunningJobs({ ownerId: "Lead" }));
			watch = new ProcessWatch({
				settings: Settings.isolated({ "async.processWatch.enabled": true }),
				runningJobs: () => manager.getRunningJobs({ ownerId: "Lead" }),
				onJobStarted: listener => manager.onJobStarted("Lead", listener),
				mask: text => text,
				judge: () => judge,
				recent: () => [],
				notify: () => {},
			});
			// The last tool call ends with nothing running.
			watch.poke();
			await advance(1);

			startJob(manager, () => done.promise);
			await advance(29);
			expect(judge.requests).toHaveLength(0);
			await advance(1);
			expect(judge.requests).toHaveLength(1);
		} finally {
			done.resolve("done");
			await flush();
			watch.dispose();
			vi.useRealTimers();
			await manager.dispose();
		}
	});

	it("gives a job that takes the id of a finished one its own first look", async () => {
		jobs = [job("Helper", "Helper")];
		start();
		await advance(30);
		await advance(30);
		expect(judge.requests).toHaveLength(2);

		// The first job ended and the agent was woken again under the same id before the watch looked.
		jobs = [job("Helper", "Helper")];
		watch.poke();
		await advance(30);
		expect(judge.requests).toHaveLength(3);
	});

	it("leaves a queued job out and gives it the first look at the first age after it starts", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const slot = Promise.withResolvers<void>();
		const done = Promise.withResolvers<string>();
		try {
			manager.register(
				"task",
				"Helper",
				async ({ markRunning }) => {
					await slot.promise;
					markRunning();
					return await done.promise;
				},
				{ id: "Helper", ownerId: "Lead", queued: true },
			);
			queue = new YieldQueue({ isStreaming: () => true, injectIdle: async () => {}, scheduleIdleFlush: () => {} });
			judge = new FakeJudge(() => manager.getRunningJobs({ ownerId: "Lead" }).filter(running => !running.queued));
			watch = new ProcessWatch({
				settings: Settings.isolated({
					"async.processWatch.enabled": true,
					"async.processWatch.schedule": [10, 20],
					"async.processWatch.everySeconds": 100,
				}),
				runningJobs: () => manager.getRunningJobs({ ownerId: "Lead" }),
				onJobStarted: listener => manager.onJobStarted("Lead", listener),
				mask: text => text,
				judge: () => judge,
				recent: () => [],
				notify: () => {},
			});
			watch.poke();

			// Only the queued job: nothing to ask about, however long it waits.
			await advance(500);
			expect(judge.requests).toHaveLength(0);

			// A job that runs beside it is judged alone.
			manager.register("bash", "bun test", () => done.promise, { id: "bg1", ownerId: "Lead" });
			watch.poke();
			await advance(10);
			expect(judge.requests.map(request => Object.keys(request.questions))).toEqual([["p0"]]);
			expect(JSON.stringify(judge.requests[0]!.state)).not.toContain("Helper");

			// Past the running job's second look, the next one is far off: the third ask is the started job's first.
			await advance(15);
			expect(judge.requests).toHaveLength(2);
			slot.resolve();
			await flush();
			await advance(9);
			expect(judge.requests).toHaveLength(2);
			await advance(1);
			expect(judge.requests).toHaveLength(3);
			expect(judge.requests[2]!.state).toMatchObject({
				processes: expect.arrayContaining([expect.objectContaining({ id: "Helper", running_for: "10.0s" })]),
			});
		} finally {
			done.resolve("done");
			await flush();
			watch.dispose();
			vi.useRealTimers();
			await manager.dispose();
		}
	});

	it("takes the next age of a new schedule after the last look, however many looks the old one gave", async () => {
		jobs = [job("bg1", "bun run train")];
		start({ "async.processWatch.schedule": [10, 20, 30, 40], "async.processWatch.everySeconds": 50 });
		for (let i = 0; i < 4; i++) await advance(10);
		expect(judge.requests).toHaveLength(4);

		cfgAsyncProcessWatchSchedule.override(settings, [10]);
		watch.poke();
		await advance(19);
		expect(judge.requests).toHaveLength(4);
		await advance(1);
		expect(judge.requests).toHaveLength(5);
		await advance(50);
		expect(judge.requests).toHaveLength(6);
	});

	it("queues no notice from a look the setting was turned off during", async () => {
		jobs = [job("bg1", "sleep 100")];
		start();
		judge.answer = () => {
			cfgAsyncProcessWatchEnabled.override(settings, false);
			watch.poke();
			return { stalled: 1 };
		};

		await advance(30);
		expect(judge.requests).toHaveLength(1);
		cfgAsyncProcessWatchEnabled.override(settings, true);
		expect(drain(queue)).toHaveLength(0);
	});

	it("looks at a job at once when the watch turned off during its look is turned on again", async () => {
		jobs = [job("bg1", "sleep 1000")];
		judge.hang = true;
		start();
		await advance(30);
		expect(judge.requests).toHaveLength(1);

		cfgAsyncProcessWatchEnabled.override(settings, false);
		watch.poke();
		await flush();
		judge.hang = false;
		cfgAsyncProcessWatchEnabled.override(settings, true);
		watch.poke();
		await advance(1);
		expect(judge.requests).toHaveLength(2);
	});

	it("makes no look during a session transition and repeats the one it cut short afterwards", async () => {
		jobs = [job("bg1", "sleep 1000")];
		judge.hang = true;
		start();
		await advance(30);
		expect(judge.requests).toHaveLength(1);

		watch.hold();
		judge.hang = false;
		judge.answer = () => ({ stalled: 1 });
		// A job that starts meanwhile pokes the watch.
		watch.poke();
		await advance(120);
		expect(judge.requests).toHaveLength(1);
		expect(drain(queue)).toHaveLength(0);

		watch.resume();
		await advance(1);
		expect(judge.requests).toHaveLength(2);
		expect(drain(queue)).toHaveLength(1);
	});

	it("asks nothing while the setting is off", async () => {
		jobs = [job("bg1", "sleep 100")];
		start({ "async.processWatch.enabled": false });

		await advance(120);
		expect(judge.requests).toHaveLength(0);
	});
});

describe("registerProcessWatchDelivery", () => {
	it("waits for the agent's next turn boundary instead of starting a turn between runs", () => {
		let idleFlushes = 0;
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectIdle: async () => {},
			scheduleIdleFlush: () => {
				idleFlushes++;
			},
		});
		const notify = registerProcessWatchDelivery(queue, () => true);
		notify({
			jobs: [{ generation: 1, flag: { jobId: "bg1", command: "bun run dev", ageMs: 60_000, verdict: "stalled" } }],
		});
		queue.requestIdleFlush();

		expect(idleFlushes).toBe(0);
		// Still pending for the next boundary, and visible to `wait`.
		expect(queue.hasDeliverable(PROCESS_WATCH_MESSAGE_TYPE)).toBe(true);
		expect(drain(queue)).toHaveLength(1);
	});

	it("drops a session's notice about a job that ended when a later job runs under its id", async () => {
		const answer = { type: "choice", choice: "stalled", probabilities: { stalled: 1 }, confidence: 1 };
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async () => ({
			api: "fake",
			provider: "fake",
			model: "judge",
			answers: { p0: answer } as never,
			usage: tokenUsage(0, 0),
		}));
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const auth = createInMemoryAuthStorage();
		const settings = Settings.isolated({
			"async.processWatch.enabled": true,
			"async.processWatch.schedule": [0.01],
		});
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet(), systemPrompt: ["Test"], tools: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(auth, undefined, { settings }),
			agentId: "Lead",
			asyncJobManager: manager,
		});
		const queue = session.yieldQueue;
		const flagged = Promise.withResolvers<void>();
		const enqueue = queue.enqueue.bind(queue);
		vi.spyOn(queue, "enqueue").mockImplementation((kind, entry) => {
			enqueue(kind, entry);
			if (kind === PROCESS_WATCH_MESSAGE_TYPE) flagged.resolve();
		});
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		const helper = { id: "Helper", ownerId: "Lead", holdsRun: false };
		try {
			manager.register("task", "Helper", () => first.promise, helper);
			await flagged.promise;
			expect(queue.hasDeliverable(PROCESS_WATCH_MESSAGE_TYPE)).toBe(true);

			const ended = manager.getJob("Helper")!;
			first.resolve("done");
			await ended.promise;
			manager.evictCompletedJobs();
			expect(manager.register("task", "Helper", () => second.promise, helper)).toBe("Helper");

			// Before the watch has looked at the new job.
			expect(queue.hasDeliverable(PROCESS_WATCH_MESSAGE_TYPE)).toBe(false);
			expect(drain(queue)).toHaveLength(0);
		} finally {
			second.resolve("done");
			vi.restoreAllMocks();
			await session.dispose();
			await manager.dispose();
			auth.close();
		}
	});
});
