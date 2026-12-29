/** A bash call's shell presentation across its result frames. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createRoot, effect, isSettled, jsx } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RunTrace, ShellVisualization } from "@oh-my-pi/pi-natives";
import { isShellTrace, type ShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import {
	attachedShellVisualization,
	decodeShellPresentation,
	defaultShellVizPreferences,
	persistedShellTrace,
	shellPresentationOptions,
} from "../../../src/tools/shell-viz";
import "../../../src/ui/tools";
import { Shell } from "../../../src/ui/shell/shell";
import { presentShellTrace } from "../../../src/ui/tools/shell-viz";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { liveAfterGc } from "../../helpers/gc";
import { nativeShell } from "../../helpers/native-shell";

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

	async function archivedRun() {
		const command = "printf 'first\\n'; printf 'second\\n'";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		if (!run.trace) throw new Error("Expected a run trace");
		const trace: unknown = JSON.parse(JSON.stringify(persistedShellTrace(run.trace)));
		if (!isShellTrace(trace)) throw new Error("Expected a persisted trace");
		return { command, trace };
	}

	it("waits for the archived shell frame before retiring a folded card on fallback to rows", async () => {
		const { command, trace } = await archivedRun();
		const shell = new Shell();
		const term = memoryTerminal({ columns: 100, rows: 8, env: { TERM_PROGRAM: "tern" } });
		// Hold the startup probes until the optimistic host has drawn the folded card.
		let probes = "";
		const sink = term.options.sink!;
		const driver = {
			...term.options,
			sink: {
				write(data: string) {
					probes += data;
				},
				flush: () => Promise.resolve(),
			},
		};
		await shell.start({ theme: currentTheme, driver });
		try {
			expect(shell.native()).toBe(true);
			const call = new ToolCall({ id: "fallback", name: "bash", args: { command }, native: shell.native });
			call.setArgsComplete();
			call.updateResult({ content: [{ type: "text", text: "first\nsecond\n" }], details: { trace } }, false);
			const block = shell.transcript.append(() => ToolBlock({ call }));
			shell.transcript.settle(block);
			for (let i = 0; i < 10; i++) {
				shell.transcript.settle(shell.transcript.append(() => jsx("text", { spans: [{ t: `line ${i}` }] })));
			}
			const host = shell.host!;
			host.presentNow();
			driver.sink.write = data => sink.write(data);
			sink.write(probes);
			await Promise.resolve();
			expect(shell.native()).toBe(false);
			host.presentNow();
			expect(call.facts.shellPending?.()).toBe(true);
			expect(isSettled(block.node)).toBe(false);
			expect(host.contentInHistory(block.node)).toBe(false);

			const frame = await nextPresentation(call, current => current.timeline.length > 0);
			expect(frame.rows.some(row => row.state === "ok")).toBe(true);
			host.presentNow();
			expect(host.contentInHistory(block.node)).toBe(true);
		} finally {
			await shell.stop();
		}
	});

	it("settles a folded native run with its plain preview and opens the latest trace without a stale frame", async () => {
		const { command, trace } = await archivedRun();
		await using ui = await nativeShell();
		const call = new ToolCall({ id: "native", name: "bash", args: { command }, native: ui.shell.native });
		const block = ui.shell.transcript.append(() => ToolBlock({ call }));
		const toggle = (collapsed: boolean) => ui.send({ ev: "toggle", sf: ui.sf, id: ui.node("tool").id, collapsed });
		expect(ui.node("code", "input").p.text).toBe(command);
		call.setExecutionStarted();
		toggle(false);
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("shell").id, act: "shell-viz", value: "view:raw" });
		toggle(true);
		call.updateResult({ content: [{ type: "text", text: "first\nsecond\n" }], details: { trace } }, false);
		ui.shell.transcript.settle(block);
		expect(isSettled(block.node)).toBe(true);
		expect(ui.children(ui.node("col", "run")).map(node => node.k)).not.toContain("shell");
		expect(ui.node("ansi", "output").p).toMatchObject({ text: "first\nsecond", preview: { lines: 10 } });

		toggle(false);
		expect(call.facts.shellPending?.()).toBe(true);
		expect(ui.node("code", "input").p.text).toBe(command);
		toggle(true);
		expect(call.facts.shellPending?.()).toBe(false);
		toggle(false);
		const frame = await nextPresentation(call, current => current.timeline.length > 0);
		expect(ui.node("shell").p.presentation).toMatchObject({
			preferences: { view: "raw" },
			output: "first\nsecond\n",
			timeline: { length: frame.timeline.length },
		});
	});

	it("paints a reconstructed command before its archived frame is ready and replays journal output", async () => {
		const { command, trace } = await archivedRun();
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

	it("advances live output without rebuilding the rows, but replays the requested journal position", async () => {
		const command = "echo hello";
		const run = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, onTrace: () => {} });
		const trace = run.trace;
		if (!trace?.history) throw new Error("Missing execution journal");
		const index = trace.history.findIndex(event => event.kind === "Output");
		const output = trace.history[index];
		if (!output || index < 1) throw new Error("Missing output after command start");

		// Replay two successive snapshots deterministically, without racing a native poll timer.
		const prev = trace.history[index - 1]!;
		const before: ShellTrace = {
			...trace,
			status: undefined,
			seq: prev.seq,
			t_ns: prev.t_ns,
			history: trace.history.slice(0, index),
		};
		const after: ShellTrace = {
			...before,
			seq: output.seq,
			t_ns: output.t_ns,
			history: trace.history.slice(0, index + 1),
		};
		const live = new RunTrace(command);
		let current = before;
		let source = await ShellVisualization.restore(JSON.stringify(current));
		const version = vi.spyOn(live, "version").mockImplementation(() => current.seq);
		const present = vi.spyOn(live, "present").mockImplementation(options => source.present(options));
		try {
			const prefs = defaultShellVizPreferences();
			const previous = source;
			const latest = await ShellVisualization.restore(JSON.stringify(after));
			for (const options of [prefs, { ...prefs, cursor: index }]) {
				current = before;
				source = previous;
				const initial = presentShellTrace(before, options, true, live);
				current = after;
				source = latest;
				const updated = presentShellTrace(after, options, true, live);
				expect(updated).toEqual(
					decodeShellPresentation(latest.present(shellPresentationOptions(options, after, true))),
				);
				if (options.cursor === undefined) expect(updated?.rows).toBe(initial?.rows);
				else expect(updated?.timeline.cursor).toBe(index);
			}
		} finally {
			present.mockRestore();
			version.mockRestore();
		}
	});
});
