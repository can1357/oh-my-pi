import { afterAll, afterEach, expect, it, vi } from "bun:test";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import * as toolTimeouts from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import { toolSession } from "../helpers/tcodingagen12";

const makeTool = () => new EvalTool(toolSession({ cwd: process.cwd(), getSessionSpawns: () => null }));

async function run(tool: EvalTool, code: string, timeout = 30) {
	const result = await tool.execute("call", { language: "js", code, timeout });
	const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	return { text, cell: result.details?.cells?.[0] };
}

afterAll(async () => {
	await disposeAllVmContexts();
});
afterEach(() => {
	vi.restoreAllMocks();
});

// Fake timers cannot drive the worker's clock; shrink the clamp so a wrongly armed timeout fails fast.
it("disables the cell timeout when timeout is zero", async () => {
	vi.spyOn(toolTimeouts, "clampTimeout").mockReturnValue(0.05);
	const { text, cell } = await run(makeTool(), "await Bun.sleep(100); print('completed');", 0);
	expect(text).toContain("completed");
	expect(cell?.status).toBe("complete");
});

// #21164: `timeout: 0` bypassed `tools.maxTimeout`. Real 1s deadline: the clamp is under test, 1s is the eval minimum.
it("caps a zero cell timeout at tools.maxTimeout", async () => {
	const tool = new EvalTool(
		toolSession({
			cwd: process.cwd(),
			getSessionSpawns: () => null,
			settings: Settings.isolated({ "tools.maxTimeout": 1 }),
		}),
	);
	const { text } = await run(tool, "await Bun.sleep(3000); return 'never';", 0);
	expect(text).toContain("timed out after 1s");
	expect(text).not.toContain("never");
});

// Regression: the activity watchdog killed plain compute cells with a misleading "of inactivity" message.
it("bounds a compute cell (no agent/completion) by a plain wall-clock timeout", async () => {
	vi.spyOn(toolTimeouts, "clampTimeout").mockReturnValue(0.05);
	const { text, cell } = await run(makeTool(), "await Bun.sleep(2000); return 'never';", 1);
	expect(text).toContain("timed out after 1s");
	expect(text).not.toContain("inactivity");
	expect(text).not.toContain("never");
	expect(cell?.exitCode).toBeUndefined();
});

it("reports a dead JS worker instead of waiting for the cell timeout", async () => {
	const { text, cell } = await run(makeTool(), "process.exit(0);", 1);
	expect(text).toContain("JS eval worker exited");
	expect(text).not.toContain("timed out");
	expect(cell?.status).toBe("error");
	expect(cell?.exitCode).toBe(1);
});

// Functions are not structured-cloneable: the clone failure must reject the awaiting call, not kill the kernel.
it("fails a tool call with non-serializable args inside the cell and keeps kernel state alive", async () => {
	const tool = makeTool();
	expect((await run(tool, "globalThis.__cloneProbe = 41; console.log('seeded');")).text).toContain("seeded");
	const bad = await run(
		tool,
		'try { await __omp_call_tool__("read", { path: () => "x" }); } catch (error) { console.log("caught " + error.name); }',
	);
	expect(bad.text).toContain("caught DataCloneError");
	expect(bad.text).not.toContain("JS eval worker exited");
	expect((await run(tool, "console.log('probe=' + (globalThis.__cloneProbe + 1));")).text).toContain("probe=42");
});
