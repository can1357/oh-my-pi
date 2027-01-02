import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import {
	disposeProgramStatus,
	holdBlockedStatus,
	initProgramStatus,
	promptZonesEnabled,
	resendProgramStatus,
	setProgramStatusEnabled,
	setProgramStatusJobs,
	setProgramStatusSupported,
	setRunActivity,
	setRunStatus,
	setScheduledWorkDue,
	settleStartupRun,
} from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { captureTerminalWrites } from "./helpers/Ucodingagen27";

// OSC 7501 Program Status Protocol reports, as the terminal parses them:
// https://mitchellh.com/writing/program-status-osc7501
const report = (body: string) => `\x1b]7501;${body}\x1b\\`;
const CLEAR = report("state=clear");
const status = (state: string, msg?: string, kind?: string) =>
	report(
		[
			`state=${state}`,
			...(kind ? [`kind=${kind}`] : []),
			"app=omp",
			...(msg ? [`msg=${Buffer.from(msg).toString("base64")}`] : []),
		].join(":"),
	);
const question = (msg: string) => holdBlockedStatus({ state: "blocked", kind: "question", msg });
const jobRecord = (id: string, title: string, progress?: number) =>
	report(
		[
			"state=working",
			`id=jobs/${id}`,
			"app=omp",
			...(progress === undefined ? [] : [`progress=${progress}`]),
			`title=${Buffer.from(title).toString("base64")}`,
		].join(":"),
	);
/** The `key=value` pairs of a report, as the terminal splits them. */
function reportFields(sequence: string): Map<string, string> {
	const body = /^\x1b\]7501;(.*)\x1b\\$/.exec(sequence)?.[1];
	if (body === undefined) throw new Error(`not a report: ${JSON.stringify(sequence)}`);
	return new Map(
		body.split(":").map(pair => {
			const separator = pair.indexOf("=");
			return [pair.slice(0, separator), pair.slice(separator + 1)];
		}),
	);
}

/** Decode the `msg` value of a report back into the text a terminal would show. */
function decodedMsg(sequence: string): Uint8Array {
	const value = /:msg=([A-Za-z0-9+/=]+)\x1b\\$/.exec(sequence)?.[1];
	if (!value) throw new Error(`no msg in ${JSON.stringify(sequence)}`);
	return Buffer.from(value, "base64");
}

describe("run status OSC 7501 reporting", () => {
	let writes: string[];
	let restoreTerminal: () => void;
	let shownByTerminal: Mock<typeof titleGenerator.setTerminalTitleStateShownByTerminal>;

	beforeEach(() => {
		// The title is a separate surface with its own suite; keep its writes and spinner out of these.
		vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
		shownByTerminal = vi.spyOn(titleGenerator, "setTerminalTitleStateShownByTerminal").mockImplementation(() => {});
		({ writes, restore: restoreTerminal } = captureTerminalWrites());
		// Order-independent baseline: the UI owns the terminal, reporting on, idle reported.
		initProgramStatus();
		setProgramStatusEnabled(true);
		setRunStatus({ state: "idle" });
		writes.length = 0;
	});

	afterEach(() => {
		disposeProgramStatus();
		restoreTerminal();
		vi.restoreAllMocks();
	});

	it("writes each transition as a whole root record, once, with kind only when blocked and msg as one clean line", () => {
		setRunStatus({ state: "working" });
		setRunStatus({ state: "working" });
		question("\x1b[1mWhich branch?\x1b[0m\n\tmain or dev?")();
		setRunStatus({ state: "done" });
		setRunStatus({ state: "error", msg: "boom" });
		setRunStatus({ state: "error", msg: " \n " });

		expect(writes).toEqual([
			status("working"),
			status("blocked", "Which branch? main or dev?", "question"),
			status("working"),
			status("done"),
			status("error", "boom"),
			status("error"),
		]);
	});

	it("says what the working run does as msg, re-reading a live activity, and drops it once the run stops working", () => {
		setRunStatus({ state: "working" });
		setRunActivity("Reading the config");
		setRunActivity("Reading the config");
		let waitedOn = "Waiting for background job build";
		setRunActivity(() => waitedOn);
		waitedOn = "Waiting for 2 background jobs: build, test";
		// Any job change re-reads the live label.
		setProgramStatusJobs([]);
		question("Deploy now?")();
		setRunStatus({ state: "done" });
		// Activity outside a working run is dropped, not stored for the next one.
		setRunActivity("Late intent");
		setRunStatus({ state: "working" });

		expect(writes).toEqual([
			status("working"),
			status("working", "Reading the config"),
			status("working", "Waiting for background job build"),
			status("working", "Waiting for 2 background jobs: build, test"),
			status("blocked", "Deploy now?", "question"),
			status("working", "Waiting for 2 background jobs: build, test"),
			status("done"),
			status("working"),
		]);
	});

	it("keeps one working child record per background job, writing only changes and clearing ended jobs", () => {
		const build = { id: "bun-build", title: "Build the binary" };
		setProgramStatusJobs([build, { id: "Scout", title: "Map the repo", progress: 40.4 }]);
		setProgramStatusJobs([build, { id: "Scout", title: "Map the repo", progress: 40.4 }]);
		setProgramStatusJobs([{ id: "Scout", title: "Map the repo", progress: 75 }]);
		// A shell prompt drops working records, so a resume re-sends the jobs with the root.
		resendProgramStatus();
		setProgramStatusEnabled(false);
		setProgramStatusJobs([build]);

		expect(writes).toEqual([
			jobRecord("bun-build", "Build the binary"),
			jobRecord("Scout", "Map the repo", 40),
			report("state=clear:id=jobs/bun-build"),
			jobRecord("Scout", "Map the repo", 75),
			status("idle"),
			jobRecord("Scout", "Map the repo", 75),
			CLEAR,
		]);
	});

	it("gives every job a distinct id the protocol accepts, bounds titles, and caps the job records", () => {
		const longTitle = "x".repeat(400);
		setProgramStatusJobs([
			{ id: "a/b", title: longTitle },
			{ id: "a b", title: "space" },
			{ id: "j".repeat(40), title: "long id" },
			...Array.from({ length: 40 }, (_, index) => ({ id: `job-${index}`, title: `Job ${index}` })),
		]);

		const ids = writes.map(sequence => reportFields(sequence).get("id")!);
		expect(ids).toHaveLength(32);
		expect(new Set(ids).size).toBe(32);
		for (const id of ids) expect(id).toMatch(/^jobs\/[A-Za-z0-9_.+-]{1,32}$/);
		const title = Buffer.from(reportFields(writes[0]!).get("title")!, "base64");
		expect(title.length).toBeLessThanOrEqual(192);
	});

	it("keeps prompt marks off while a job record outlives the run, and brings them back when the last job ends", () => {
		// An OSC 133 prompt mark drops every `working` record, children included.
		setProgramStatusSupported(true);
		setRunStatus({ state: "working" });
		setProgramStatusJobs([{ id: "bun-build", title: "Build the binary" }]);
		setRunStatus({ state: "done" });
		expect(promptZonesEnabled()).toBe(false);
		setProgramStatusJobs([]);
		expect(promptZonesEnabled()).toBe(true);
	});

	it("hands the run state to a terminal only while it confirmed OSC 7501 and reporting is on", () => {
		setProgramStatusSupported(true);
		expect(shownByTerminal).toHaveBeenLastCalledWith(true);
		setProgramStatusEnabled(false);
		expect(shownByTerminal).toHaveBeenLastCalledWith(false);
		setProgramStatusEnabled(true);
		expect(shownByTerminal).toHaveBeenLastCalledWith(true);
		// A new UI claim starts unconfirmed: its probe has not been answered yet.
		initProgramStatus();
		expect(shownByTerminal).toHaveBeenLastCalledWith(false);
	});

	it("cuts a long msg on a character boundary within the protocol's 2048-byte decoded limit", () => {
		setRunStatus({ state: "error", msg: `a${"😀".repeat(1000)}` });

		expect(writes).toHaveLength(1);
		const text = decodedMsg(writes[0]!);
		expect(text.length).toBeLessThanOrEqual(2048);
		expect(new TextDecoder("utf-8", { fatal: true }).decode(text)).toMatch(/^a😀+…$/u);
		expect(Buffer.byteLength(writes[0]!)).toBeLessThanOrEqual(4096);
	});

	it("clears the record at teardown and writes nothing more until the UI claims the terminal again", () => {
		setRunStatus({ state: "done" });
		writes.length = 0;

		disposeProgramStatus();
		setRunStatus({ state: "working" });
		resendProgramStatus();
		expect(writes).toEqual([CLEAR]);

		writes.length = 0;
		initProgramStatus();
		setRunStatus({ state: "idle" });
		expect(writes).toEqual([status("idle")]);
	});

	it("clears the record when turned off and reports the current status when turned back on", () => {
		setRunStatus({ state: "working" });
		writes.length = 0;

		setProgramStatusEnabled(false);
		holdBlockedStatus({ state: "blocked", kind: "permission" });
		setProgramStatusEnabled(true);

		expect(writes).toEqual([CLEAR, status("blocked", undefined, "permission")]);
	});

	it("reports the next scheduled time once per change, beside any status, and withdraws it when it no longer holds", () => {
		const due = (at: number) => `\x1b]7578;${at}\x1b\\`;
		setScheduledWorkDue(undefined);
		setScheduledWorkDue(5_000.4);
		setScheduledWorkDue(5_001);
		setRunStatus({ state: "done" });
		// The shell command line that brought omp back dropped it, but not the `done`.
		resendProgramStatus();
		setScheduledWorkDue(9_000);
		setProgramStatusEnabled(false);
		setScheduledWorkDue(8_000);
		setProgramStatusEnabled(true);
		setScheduledWorkDue(undefined);
		setScheduledWorkDue(7_000);
		disposeProgramStatus();
		setScheduledWorkDue(6_000);

		expect(writes).toEqual([
			due(5_001),
			status("done"),
			due(5_001),
			due(9_000),
			due(0),
			CLEAR,
			status("done"),
			due(8_000),
			due(0),
			due(7_000),
			due(0),
			CLEAR,
		]);
	});

	it("re-sends prompt-invalidated working and blocked records but never repeats a done result", () => {
		setRunStatus({ state: "working" });
		resendProgramStatus();
		const release = holdBlockedStatus({
			state: "blocked",
			kind: "permission",
			msg: "Approve the command?",
		});
		resendProgramStatus();
		release();
		setRunStatus({ state: "done" });
		resendProgramStatus();

		expect(writes).toEqual([
			status("working"),
			status("working"),
			status("blocked", "Approve the command?", "permission"),
			status("blocked", "Approve the command?", "permission"),
			status("working"),
			status("done"),
		]);
	});

	it("reports the newest open wait over the run's own transitions, then the run's current status", () => {
		setRunStatus({ state: "working" });
		const first = question("Use Postgres?");
		// The run ends under the open wait: the user is still being asked.
		setRunStatus({ state: "done" });
		const second = question("Deploy now?");
		second();
		first();

		expect(writes).toEqual([
			status("working"),
			status("blocked", "Use Postgres?", "question"),
			status("blocked", "Deploy now?", "question"),
			status("blocked", "Use Postgres?", "question"),
			status("done"),
		]);
	});

	it.each([false, true])("holds startup as working until settlement (turn ran=%s)", ran => {
		disposeProgramStatus();
		writes.length = 0;
		initProgramStatus({ startupRun: true });
		expect(titleGenerator.setTerminalTitleState).toHaveBeenLastCalledWith("working");
		setProgramStatusEnabled(true);
		if (ran) {
			setRunStatus({ state: "working" });
			setRunStatus({ state: "done" });
		}
		settleStartupRun();
		expect(writes).toEqual([status("working"), status(ran ? "done" : "idle")]);
	});

	it("drops a previous UI's activity when a new UI claims the terminal", () => {
		setRunStatus({ state: "working" });
		setRunActivity("Reading the old file");
		disposeProgramStatus();
		writes.length = 0;
		initProgramStatus({ startupRun: true });
		setProgramStatusEnabled(true);

		expect(writes).toEqual([status("working")]);
	});

	it("keeps prompt navigation before negotiation and suppresses prompt marks only after confirmation", () => {
		// User messages can mark their scrollback rows while this reads true.
		const marked = () => promptZonesEnabled();

		// An unknown terminal may ignore OSC 7501; `agent_start` reports
		// working before the bubble reaches scrollback.
		setRunStatus({ state: "working" });
		expect(marked()).toBe(true);
		setProgramStatusSupported(true);
		expect(marked()).toBe(false);
		const release = holdBlockedStatus({ state: "blocked", kind: "question" });
		expect(marked()).toBe(false);
		setProgramStatusSupported(false);
		expect(marked()).toBe(true);
		release();

		setProgramStatusSupported(true);
		setProgramStatusEnabled(false);
		expect(marked()).toBe(true);
		setProgramStatusEnabled(true);
		expect(marked()).toBe(false);
		setRunStatus({ state: "done" });
		expect(marked()).toBe(true);
		// A dialog opened after the run settled holds a droppable `blocked` record too.
		const releaseIdle = holdBlockedStatus({
			state: "blocked",
			kind: "permission",
		});
		expect(marked()).toBe(false);
		releaseIdle();
		expect(marked()).toBe(true);
		setRunStatus({ state: "working" });
		disposeProgramStatus();
		expect(marked()).toBe(true);
		initProgramStatus();
		setRunStatus({ state: "working" });
		expect(marked()).toBe(true);
	});
});
