import { expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type BashArgs, bashPresenter, shellPresenter } from "../../../src/ui/tools/bash";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows, toolScreenSuite } from "./screens";

/** The corpus drove a shell renderer titled "Shell" whose command is `args.cmd`. */

toolScreenSuite({ dir: "tools/bash", name: "bash", presenter: bashPresenter });
toolScreenSuite({
	dir: "tools/shell",
	name: "shell",
	presenter: shellPresenter<{ cmd?: string }>({
		title: () => "Shell",
		command: args => args?.cmd,
		header: true,
	}),
});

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

// The edit tags end the model-facing text after the raw-output notice; left in, they hide that notice from the
// footer fold (losing the raw-output link) and fill the preview with tag lines.
test("strips edit tags so the raw output notice still folds into the footer", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const tag = "[src/a.ts#AB12] lines 1-2";
	const call = new ToolCall({
		id: "bash-1",
		name: "bash",
		presenter: bashPresenter,
		args: { command: "grep -rn x src" },
	});
	call.updateResult(
		{
			content: [{ type: "text", text: `a.ts:1:x\na.ts:2:y\n[raw output: local://13.log]\n\n${tag}` }],
			details: { timeoutSeconds: 300, editTags: [tag] },
		},
		false,
	);
	const rows = plainToolRows(call, env);
	const rendered = rows.join("\n");
	expect(rendered).toContain("a.ts:2:y");
	expect(rendered).not.toContain("[src/a.ts#AB12]");
	expect(rendered).not.toContain("[raw output:");
	expect(rows.findLast(Boolean)).toContain("local://13.log");
});

export type { BashArgs };
