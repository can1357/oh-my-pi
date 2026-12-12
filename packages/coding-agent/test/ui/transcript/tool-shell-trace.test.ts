/** A bash call's shell presentation across its result frames. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { attachedShellVisualization, persistedShellTrace } from "../../../src/tools/shell-viz";
import "../../../src/ui/tools";
import { shellFrameOwner } from "../../../src/ui/tools/shell-viz";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { liveAfterGc } from "../../helpers/gc";

/**
 * Run `command` and give its final result to a card, as a session does: the persisted trace is what
 * the transcript keeps. Returns that trace, the card, and a weak handle on the run itself.
 */
async function settledRun(command: string, cwd: string, id: string) {
	const run = await executeBash(command, { cwd, timeout: 5000, onTrace: () => {} });
	const trace = run.trace && persistedShellTrace(run.trace);
	const live = trace && attachedShellVisualization(trace);
	if (!trace || !live) throw new Error("Expected a persisted trace bound to its run");
	const call = new ToolCall({ id, name: "bash", args: { command } });
	call.setArgsComplete();
	call.updateResult({ content: [{ type: "text", text: "done\n" }], details: { trace } }, false);
	return { trace, call, run: new WeakRef<object>(live) };
}

function presentationOf(call: ToolCall): ShellVizPresentation | undefined {
	return call.state().renderContext?.shellPresentation as ShellVizPresentation | undefined;
}

async function nextPresentation(
	call: ToolCall,
	match: (frame: ShellVizPresentation) => boolean,
): Promise<ShellVizPresentation> {
	const { promise, resolve } = Promise.withResolvers<ShellVizPresentation>();
	const dispose = createRoot(dispose => {
		effect(() => {
			const frame = presentationOf(call);
			if (frame && match(frame)) resolve(frame);
		});
		return dispose;
	});
	try {
		return await promise;
	} finally {
		dispose();
	}
}

describe("a bash call's shell presentation", () => {
	let tempDir: TempDir;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-tool-shell-trace-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		tempDir.removeSync();
		resetSettingsForTest();
	});

	it("keeps showing what a stopped command ran once its last result arrives without a trace", async () => {
		const command = "for n in 1 2; do echo $n; done";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		const call = new ToolCall({ id: "run1", name: "bash", args: { command } });
		const presentation = () => presentationOf(call)!;
		call.setExecutionStarted();
		// Before the first trace the engine presents the command as written: nothing ran yet.
		expect(presentation().timeline.length).toBe(0);
		call.updateResult({ content: [{ type: "text", text: "1" }], details: { trace: run.trace } }, true);
		const steps = presentation().timeline.length;
		expect(steps).toBeGreaterThan(0);
		call.updateResult({ content: [{ type: "text", text: "Command aborted" }], isError: true }, false);
		expect(presentation().timeline.length).toBe(steps);
		expect(presentation().output).toBe("Command aborted");
	});

	// A backgrounded job's card on a plain terminal takes the job's frames as settled results.
	it("follows a running job's trace and its final frame without falling back to the plain command", async () => {
		const command = "for n in 1 2 3 4; do echo $n; sleep 0.1; done";
		const call = new ToolCall({ id: "parked", name: "bash", args: { command } });
		call.setExecutionStarted();
		expect(presentationOf(call)).toBeDefined();
		const drawn: { frame: ShellVizPresentation | undefined; running: boolean; steps: number }[] = [];
		const run = await executeBash(command, {
			cwd: tempDir.path(),
			timeout: 5000,
			onTrace: trace => {
				const running = trace.status === undefined;
				const state = running ? "running" : "completed";
				const details = { trace, async: { state, jobId: "parked", type: "bash" } };
				call.updateResult({ content: [{ type: "text", text: "" }], details }, false);
				drawn.push({ frame: presentationOf(call), running, steps: trace.history?.length ?? 0 });
			},
		});
		expect(run.exitCode).toBe(0);
		expect(drawn.filter(entry => entry.running).length).toBeGreaterThan(1);
		expect(drawn.at(-1)?.running).toBe(false);
		for (const { frame, running, steps } of drawn) {
			// The finished run renders off-thread; until it lands the card keeps its last frame.
			expect(frame).toBeDefined();
			// A running one is drawn at once, from the revision just polled.
			if (running) expect(frame!.timeline.length).toBeGreaterThanOrEqual(steps);
		}
		// The finished run's frame lands.
		await nextPresentation(call, frame => !frame.executing);
	});

	it("paints a reconstructed command before its archived frame is ready and replays journal output", async () => {
		const command = "printf 'first\\n'; printf 'second\\n'";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		if (!run.trace) throw new Error("Expected a run trace");
		const trace: unknown = JSON.parse(JSON.stringify(persistedShellTrace(run.trace)));
		if (!isShellTrace(trace)) throw new Error("Expected a persisted trace");
		const firstOutput = (trace.history?.findIndex(event => event.kind === "Output") ?? -1) + 1;
		expect(firstOutput).toBeGreaterThan(0);

		const call = new ToolCall({ id: "restored", name: "bash", args: { command } });
		call.setArgsComplete();
		call.updateResult({ content: [{ type: "text", text: "Stored result\n" }], details: { trace } }, false);
		expect(call.view()?.head?.command).toBe(command);
		expect(presentationOf(call)).toBeUndefined();

		const live = await nextPresentation(call, frame => frame.timeline.length > 0);
		expect(live.rows.some(row => row.state === "ok")).toBe(true);
		expect(live.output).toBe("Stored result\n");

		const rebuilt = new ToolCall({ id: "rebuilt", name: "bash", args: { command } });
		rebuilt.setArgsComplete();
		rebuilt.updateResult({ content: [{ type: "text", text: "Rebuilt result\n" }], details: { trace } }, false);
		expect(presentationOf(rebuilt)?.output).toBe("Rebuilt result\n");

		call.shellVizAction(`seek:${firstOutput}`);
		call.shellVizAction("view:raw");
		const replay = await nextPresentation(call, frame => frame.preferences.view === "raw");
		expect(replay.timeline.cursor).toBe(firstOutput);
		expect(replay.output).toBe("first\n");
	});

	it("releases restored bash frames when their cards go away and can replay the retained archives", async () => {
		const command = "echo archived";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		if (!run.trace) throw new Error("Expected a run trace");
		const archive = JSON.stringify(persistedShellTrace(run.trace));
		const traces = Array.from({ length: 4 }, () => {
			const trace: unknown = JSON.parse(archive);
			if (!isShellTrace(trace)) throw new Error("Expected a persisted trace");
			return trace;
		});
		const show = async (index: number) => {
			const call = new ToolCall({ id: `restored-${index}`, name: "bash", args: { command } });
			call.setArgsComplete();
			const trace = traces[index]!;
			call.updateResult({ content: [], details: { trace } }, false);
			const frame = await nextPresentation(call, value => value.timeline.length > 0);
			const visualization = await shellFrameOwner(trace).restored;
			if (!visualization) throw new Error("Expected a restored shell visualization");
			return { call, rows: new WeakRef(frame.rows), restored: new WeakRef(visualization) };
		};
		const cards = await Promise.all(traces.map((_, index) => show(index)));
		const rows = cards.map(card => card.rows);
		const restored = cards.map(card => card.restored);
		for (const card of cards.splice(0)) card.call.dispose();
		expect(await liveAfterGc(rows)).toBeLessThanOrEqual(1);
		expect(await liveAfterGc(restored)).toBeLessThanOrEqual(1);

		const collected = restored.findIndex(ref => ref.deref() === undefined);
		expect(collected).toBeGreaterThanOrEqual(0);
		const { call } = await show(collected);
		expect(presentationOf(call)?.rows.some(row => row.state === "ok")).toBe(true);
		call.dispose();
	});

	// A result lives in the transcript for the whole session; the native run it was bound to must not.
	it("keeps a finished run for the card drawing it, not for the result the transcript keeps", async () => {
		const cwd = tempDir.path();
		// Several: the collector may pin the most recently dropped object (see `liveAfterGc`).
		const settled = await Promise.all([0, 1, 2, 3].map(n => settledRun(`echo run-${n}`, cwd, `run-${n}`)));
		const runs = settled.map(entry => entry.run);
		const traces = settled.map(entry => entry.trace);
		const calls = settled.map(entry => entry.call);
		settled.length = 0;

		expect(await liveAfterGc(runs)).toBe(runs.length);

		for (const call of calls.splice(0)) call.dispose();
		expect(await liveAfterGc(runs)).toBeLessThanOrEqual(1);

		// The kept result still replays, from its archive.
		const rebuilt = new ToolCall({ id: "rebuilt", name: "bash", args: { command: "echo run-0" } });
		rebuilt.setArgsComplete();
		rebuilt.updateResult({ content: [{ type: "text", text: "done\n" }], details: { trace: traces[0] } }, false);
		const replay = await nextPresentation(rebuilt, frame => frame.timeline.length > 0);
		expect(replay.output).toBe("done\n");
		rebuilt.dispose();
	});
});
