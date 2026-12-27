import { expect, test } from "bun:test";
import { type PaintEnvironment, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { evalPresenter } from "../../../src/ui/tools/eval";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

test("names the changed files a cell lists no card for", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "cell",
		name: "eval",
		presenter: evalPresenter,
		args: { language: "py", code: "shutil.rmtree('build')" },
	});
	call.updateResult(
		{
			content: [{ type: "text", text: "(no output)" }],
			details: {
				cells: [{ index: 0, code: "shutil.rmtree('build')", output: "", status: "complete" }],
				changesOmitted: 1,
			},
		},
		false,
	);
	expect(plainToolRows(call, env).join("\n")).toContain("+1 more file changed");
});

test("a cell backgrounded while running stops spinning once its call returns", () => {
	const theme = loadThemeSync("dark");
	const base = staticEnvironment(theme);
	// The backend keeps its animation tick alive for as long as painters read the clock.
	let clockReads = 0;
	const env: PaintEnvironment = {
		...base,
		clock: smooth => {
			clockReads++;
			return base.clock(smooth);
		},
	};
	const code = "await build()";
	const call = new ToolCall({ id: "cell", name: "eval", presenter: evalPresenter, args: { language: "js", code } });
	call.setExecutionStarted();
	const cells = [{ index: 0, code, language: "js", output: "", status: "running" }];
	const still = `${theme.symbols.symbol("status.running")} running`;

	call.updateResult({ content: [{ type: "text", text: "" }], details: { cells } }, true);
	expect(plainToolRows(call, env).join("\n")).not.toContain(still);
	expect(clockReads).toBeGreaterThan(0);

	clockReads = 0;
	call.updateResult(
		{
			content: [{ type: "text", text: "Backgrounded as build-1" }],
			details: { cells, async: { state: "running", jobId: "build-1", type: "eval" } },
		},
		false,
	);
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).toContain(still);
	expect(rows).toContain("Backgrounded: build-1");
	expect(clockReads).toBe(0);
});
