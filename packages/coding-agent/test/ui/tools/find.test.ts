import { expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/index";
import "../../../src/ui/tools/index";
import { findPresenter } from "../../../src/ui/tools/find";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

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

test.each(["partial", "unavailable"])("find's %s fallback sends selectable source with its indentation", coverage => {
	const snippet = "\t  return\trefreshToken(); \t";
	const call = new ToolCall({ id: "fallback", name: "find", presenter: findPresenter, args: { query: "refresh" } });
	call.updateResult(
		{
			content: [{ type: "text", text: `find ${coverage}\nauth.ts:7  ${snippet}` }],
			details: { coverage, hits: [], lexicalFallback: [{ rel: "auth.ts", line: 7, snippet }] },
			isError: coverage === "unavailable",
		},
		false,
	);
	createRoot(dispose => {
		try {
			const root = ToolBlock({ call });
			if (!isUiNode(root)) throw new Error("Missing find result");
			const nodes = [root];
			for (const node of nodes) nodes.push(...node.children());
			expect(nodes.filter(node => node.kind === "code").map(node => node.props())).toEqual([
				expect.objectContaining({ path: "auth.ts", start: 7, text: snippet }),
			]);
		} finally {
			dispose();
			call.dispose();
		}
	});
});

test("a file list from when glob was named find stays out of the card", () => {
	const files = Array.from({ length: 300 }, (_, i) => `src/file${i}.ts`);
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({ id: "old-find", name: "find", presenter: findPresenter, args: { pattern: "*.ts" } });
	call.updateResult(
		{ content: [{ type: "text", text: files.join("\n") }], details: { fileCount: 300, files } },
		false,
	);
	const rows = plainToolRows(call, env).filter(row => row.trim() !== "");
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain("Find");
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
