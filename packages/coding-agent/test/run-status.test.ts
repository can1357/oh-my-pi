import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	disposeProgramStatus,
	holdBlockedStatus,
	initProgramStatus,
	promptZonesEnabled,
	resendProgramStatus,
	setProgramStatusEnabled,
	setProgramStatusSupported,
	setRunStatus,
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

/** Decode the `msg` value of a report back into the text a terminal would show. */
function decodedMsg(sequence: string): Uint8Array {
	const value = /:msg=([A-Za-z0-9+/=]+)\x1b\\$/.exec(sequence)?.[1];
	if (!value) throw new Error(`no msg in ${JSON.stringify(sequence)}`);
	return Buffer.from(value, "base64");
}

describe("run status OSC 7501 reporting", () => {
	let writes: string[];
	let restoreTerminal: () => void;

	beforeEach(() => {
		// The title is a separate surface with its own suite; keep its writes and spinner out of these.
		vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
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

	it("latches without writing CLEAR_REPORT when write is false", () => {
		setRunStatus({ state: "working" });
		writes.length = 0;
		disposeProgramStatus({ write: false });
		expect(writes).toEqual([]);
		setRunStatus({ state: "done" });
		expect(writes).toEqual([]);
	});
});
