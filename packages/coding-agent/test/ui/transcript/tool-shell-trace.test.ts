/** A bash call's shell presentation across its result frames. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { persistedShellTrace } from "../../../src/tools/shell-viz";
import "../../../src/ui/tools";
import { ToolCall } from "../../../src/ui/transcript/tool-block";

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
		tempDir = TempDir.createSync("@pi-tool-shell-trace-");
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
});
