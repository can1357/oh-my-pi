import { expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { FleetView, JobRun } from "../../../src/ui/fleet/types";
import type { ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { shellVizRows } from "../../../src/ui/styles/tools/shell-viz";
import { type BashArgs, bashPresenter } from "../../../src/ui/tools/bash";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

test("service results paint the preset's compact PID marker in the footer", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({
		id: "bash-1",
		name: "bash",
		presenter: bashPresenter,
		args: { name: "web", command: "echo ready" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [{ type: "text", text: "listening" }],
			details: { service: { name: "web", state: "ready", ready: true, timedOut: false, pid: 51234 } },
		},
		false,
	);
	expect(plainToolRows(call, env).findLast(Boolean)).toContain("51234");
});

test("shows the SSH destination before and after a remote command completes", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const remoteCwd = "ssh://buildbox/srv/api";
	const call = new ToolCall({
		id: "remote",
		name: "bash",
		presenter: bashPresenter,
		args: { command: "bun test", remoteCwd },
	});
	expect(plainToolRows(call, env, 100).join("\n")).toContain(`[${remoteCwd}]`);
	call.updateResult({ content: [{ type: "text", text: "pass" }], details: { cwd: remoteCwd } }, false);
	expect(plainToolRows(call, env, 100).join("\n")).toContain(`[${remoteCwd}]`);
});

test("folded output counts wrapped and blank rows above its visible tail", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({ id: "fold", name: "bash", presenter: bashPresenter, args: { command: "my-report" } });
	const tail = Array.from({ length: 10 }, (_, i) => `visible row ${i}`);
	const text = ["界".repeat(80), "", ...tail].join("\n");
	call.updateResult({ content: [{ type: "text", text }] }, false);
	const rows = plainToolRows(call, env, 100).join("\n");
	expect(rows).toContain("3 earlier lines, showing 10 of 13");
	expect(rows).toContain(tail[0]!);
	expect(rows).not.toContain("界");
});

test.each(["local://7.log", "local://7.log:raw"])("moves a persisted %s spill notice into the footer", url => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({ id: "bash-1", name: "bash", presenter: bashPresenter, args: { command: "ls" } });
	call.updateResult({ content: [{ type: "text", text: `output\n[raw output: ${url}]` }] }, false);
	const rows = plainToolRows(call, env);
	expect(rows.join("\n")).not.toContain("[raw output:");
	expect(rows.findLast(Boolean)).toContain("local://7.log");
});

test("a run's card shows the log its job writes under the file's name, else its own output", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const log: JobRun = { status: "running", output: "tofu: rollout verified", source: "/tmp/ship.log", durationMs: 1 };
	const card = (details: Record<string, unknown>, text: string, run: JobRun, partial: boolean): string => {
		const fleet: FleetView = {
			status: () => undefined,
			thread: () => undefined,
			mentions: () => undefined,
			openMention() {},
			job: id => (id === "bg_1" ? run : undefined),
		};
		const call = new ToolCall({ id: "ship", name: "bash", presenter: bashPresenter, args: { command: "ship.py" } });
		call.setRenderContext({ fleet });
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text }], details }, partial);
		return plainToolRows(call, env).join("\n");
	};
	// While the call still waits on its run, and once its backgrounded job settled without printing.
	for (const rows of [
		card({ job: "bg_1" }, "", log, true),
		card({ async: { state: "completed", jobId: "bg_1" } }, "(no output, exit code 0)", log, false),
	]) {
		expect(rows).toContain("/tmp/ship.log");
		expect(rows).toContain("tofu: rollout verified");
		expect(rows).not.toContain("(no output");
	}
	const own = card(
		{ job: "bg_1" },
		"retrying push",
		{ status: "running", output: "retrying push", durationMs: 1 },
		true,
	);
	expect(own).toContain("Output");
	expect(own).toContain("retrying push");
	expect(own).not.toContain("/tmp/ship.log");
});

/** The `cwd` the card's `shell` node hands a native host (Tern), which draws the prefix itself. */
function shellNodeCwd(call: ToolCall): unknown {
	const find = (node: UiNode): UiNode | undefined =>
		node.kind === "shell" ? node : node.children().reduce<UiNode | undefined>((hit, c) => hit ?? find(c), undefined);
	return createRoot(dispose => {
		try {
			const block = ToolBlock({ call });
			if (!isUiNode(block)) throw new Error("Expected a transcript tool node");
			return (find(block)?.props() as { cwd?: unknown } | undefined)?.cwd;
		} finally {
			dispose();
		}
	});
}

test.each([
	// The prefix leads on its own row above the traced script, not the raw command line.
	[";", /\$ cd \S*hoisted-target;(?! *echo)/],
	[undefined, /\$ cd \S*hoisted-target &&(?! *echo)/],
] as const)(
	"a traced script keeps the leading cd (%s) the executor hoisted into its cwd",
	async (separator, prefix) => {
		const env = staticEnvironment(loadThemeSync("dark"));
		// The executor ran only `echo built` after hoisting the cd; the raw args still carry it.
		const run = await executeBash("echo built", { cwd: os.tmpdir(), timeout: 5000, onTrace: () => {} });
		const ranIn = path.join(os.tmpdir(), "hoisted-target");
		const call = new ToolCall({
			id: "bash-1",
			name: "bash",
			presenter: bashPresenter,
			args: { command: `cd ${ranIn}${separator ?? " &&"} echo built` },
		});
		call.setExecutionStarted();
		const hoisted = { cwd: ranIn, ...(separator ? { cdSeparator: separator } : {}) };
		// Before the first trace the card presents the raw command, which still carries the cd: no second one.
		call.updateResult({ content: [{ type: "text", text: "" }], details: hoisted }, true);
		expect(plainToolRows(call, env).join("\n")).not.toMatch(/\$ cd /);
		expect(shellNodeCwd(call)).toBeUndefined();
		call.updateResult(
			{ content: [{ type: "text", text: "built" }], details: { ...hoisted, trace: run.trace } },
			true,
		);
		expect(plainToolRows(call, env).join("\n")).toMatch(prefix);
		expect(shellNodeCwd(call)).toContain("hoisted-target");
		// An aborted run's error result carries no details; the card keeps the trace and where it ran.
		call.updateResult({ content: [{ type: "text", text: "Command aborted" }], isError: true }, false);
		expect(plainToolRows(call, env).join("\n")).toMatch(prefix);
		expect(shellNodeCwd(call)).toContain("hoisted-target");
	},
);

export type { BashArgs };

test("counts the tool commands a running loop made before those its card lists", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({ id: "loop", name: "bash", presenter: bashPresenter, args: { command: "./watch.sh" } });
	const toolCommands = [{ tool: "status", mode: "execute", exitCode: 0, args: {} }];
	call.updateResult(
		{ content: [{ type: "text", text: "" }], details: { toolCommands, toolCommandsOmitted: 126 } },
		true,
	);
	expect(plainToolRows(call, env).join("\n")).toContain("+126 earlier tool commands");
});

test("names the changed files a run lists no card for", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({ id: "rm", name: "bash", presenter: bashPresenter, args: { command: "rm -rf build" } });
	call.updateResult(
		{ content: [{ type: "text", text: "" }], details: { access: "write", changesOmitted: 1968 } },
		false,
	);
	expect(plainToolRows(call, env).join("\n")).toContain("+1968 more files changed");
});

test("repeated commands share a mounted tool lookup only within the current frame", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const calls: string[] = [];
	let label = "Alpha Tool";
	const call = new ToolCall({
		id: "cmds",
		name: "bash",
		presenter: bashPresenter,
		args: { command: "alpha first && beta --help && alpha second" },
		resolveToolCommand(name) {
			calls.push(name);
			return { label: name === "alpha" ? label : "Beta Tool" };
		},
		shellVisualization: false,
	});
	const toolCommands = [
		{ tool: "alpha", mode: "execute", exitCode: 0, args: { q: "first" } },
		{ tool: "beta", mode: "help", exitCode: 0 },
		{ tool: "alpha", mode: "execute", exitCode: 2, args: { q: "second" } },
	];
	try {
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text: "run output" }], details: { toolCommands } }, true);
		const rows = plainToolRows(call, env).join("\n");
		expect(calls).toEqual(["alpha", "beta"]);
		expect(rows).toContain("Alpha Tool");
		expect(rows).toContain("Beta Tool");
		expect(rows).toContain("--help");
		expect(rows).not.toContain("(no output)");

		label = "Alpha Renamed";
		call.updateResult({ content: [{ type: "text", text: "done" }], details: { toolCommands } }, false);
		expect(plainToolRows(call, env).join("\n")).toContain("Alpha Renamed");
	} finally {
		call.dispose();
	}
});

test("shell visualization rows align flush left and place effect and status icons on the right", () => {
	const theme = loadThemeSync("dark");
	const base: Omit<ShellVizPresentation, "rows" | "running" | "preferences"> = {
		original: [],
		output: "",
		executing: true,
		watches: [],
		timeline: { length: 0, cursor: 0, elapsedNs: 0, durationNs: 0 },
	};
	const preferences: ShellVizPresentation["preferences"] = {
		view: "pseudo",
		layers: { color: true, inline: true, idioms: true, effects: true, unwrap: true },
		split: false,
		playing: false,
		speed: 1,
		selectedNode: "n-sel",
		expandedNodes: [],
	};
	const presentation: ShellVizPresentation = {
		...base,
		running: true,
		preferences,
		rows: [
			{ id: "r1", depth: 0, segments: [{ text: "cat a" }], effects: [] },
			{
				id: "r2",
				depth: 1,
				active: true,
				segments: [{ text: "curl https://example.com", active: true }],
				effects: [{ kind: "network", glyph: "⇅", label: "network", why: "fetches" }],
				meta: "12ms",
			},
			{
				id: "r3",
				depth: 0,
				node: "n-sel",
				segments: [{ text: "echo ok" }],
				effects: [],
			},
			{
				id: "r4",
				depth: 0,
				state: "fail",
				role: "stmt",
				segments: [{ text: "(exit 2)" }],
				effects: [],
				meta: "exit 2",
			},
		],
	};
	const rows = shellVizRows(presentation, theme, 80, false).map(row => Bun.stripANSI(row));
	expect(rows).toEqual(["cat a", "  curl https://example.com  12ms  ⇅ ▶", "echo ok  ◀", "(exit 2)  exit 2  ×"]);
});
