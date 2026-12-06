import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/index";
import "../../../src/ui/tools/index";
import { findPresenter } from "../../../src/ui/tools/find";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { toolScreenSuite } from "./presenter-corpus";
import { plainToolRows } from "./screens";

toolScreenSuite("find", "find", findPresenter);

test("find previews keep rendering the query while keywords are malformed", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({ id: "find-preview", name: "find" });
	for (const grepKeywords of ["timeout", ["timeout", 42]]) {
		call.updateArgs({ query: "network", grep_keywords: grepKeywords });
		const malformed = plainToolRows(call, env).join("\n");
		expect(malformed).toContain("network");
		expect(malformed).not.toContain("timeout");
	}

	call.updateArgs({ query: "network", grep_keywords: ["timeout", "retry"] });
	expect(plainToolRows(call, env).join("\n")).toContain("timeout retry");
});

test("previews of any tool fall back to the generic card when args have the wrong types", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const cases: readonly [string, Record<string, unknown>, string][] = [
		// The presenter throws reading the args.
		["edit", { path: "a.ts", edits: "x" }, 'edits="x"'],
		["vibe_wait", { sessions: "a" }, 'sessions="a"'],
		// The presenter puts a non-text arg in the head.
		["ast_grep", { pat: 42 }, "pat=42"],
		// The tool's look throws painting the arg.
		["lsp", { new_name: 42 }, "new_name=42"],
	];
	for (const [name, args, summary] of cases) {
		const call = new ToolCall({ id: `${name}-preview`, name });
		call.updateArgs(args);
		expect(plainToolRows(call, env).join("\n")).toContain(summary);
	}
});

test("find failures use one error prefix", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({ id: "find-1", name: "find", presenter: findPresenter, args: { query: "network" } });
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "Error: index unavailable" }], isError: true }, false);
	expect(
		plainToolRows(call, env)
			.map(row => row.trimStart())
			.filter(Boolean),
	).toEqual(["[-] Error: index unavailable"]);
});
