import { expect, spyOn, test } from "bun:test";
import * as os from "node:os";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { CORPUS_NOW, corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import "../../../src/ui/styles/tools/lsp";
import { type LspArgs, lspPresenter } from "../../../src/ui/tools/lsp";
import { toolText } from "../../helpers/tool-text";
import { bodyNodes, toolNode, toolScreenSuite } from "./presenter-corpus";

toolScreenSuite("lsp", "lsp", lspPresenter);

function paintCall(args: LspArgs): readonly string[] {
	const env = corpusEnvironment("dark");
	env.setNow(CORPUS_NOW);
	const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: false };
	return createRoot(dispose => {
		try {
			return paintNode(env, toolNode("lsp", lspPresenter.call?.(args, state), [], "pending", state), 80).rows;
		} finally {
			dispose();
		}
	});
}

// Models emit `null` for unused optional args; issue #20663 crashed the TUI painting `new_name: null`.
test("null optional args paint like omitted ones", () => {
	const omitted = paintCall({ action: "references", file: "a.ts", symbol: "foo" });
	expect(paintCall({ action: "references", file: "a.ts", symbol: "foo", line: null, new_name: null })).toEqual(
		omitted,
	);
});

test("folded hover counts surrounding docs but previews the signature; expanded keeps their order", () => {
	const hover = (text: string, expanded = false) =>
		toolText({
			name: "lsp",
			args: { action: "hover", file: "test.ts" },
			result: { content: [{ type: "text", text }] },
			expanded,
		});
	const text = "Intro\n\nDetails\n```typescript\nconst first = 1;\nconst second = 2;\n```\nAfter\n";
	const folded = hover(text);
	expect(folded).toContain("const first = 1;");
	expect(folded).toContain("5 more lines");
	expect(folded).not.toMatch(/Intro|second|After/);
	expect(hover(text, true)).toMatch(/Intro\s+Details\s+const first = 1;\s+const second = 2;\s+After/);
	const unclosed = "Heading\n```typescript\nunclosed\n";
	expect(hover(unclosed)).toMatch(/Heading\s+.*2 more lines/);
	expect(hover(unclosed, true)).toMatch(/Heading\s+```typescript\s+unclosed/);
});

test("mixed diagnostics retain the incomplete server reason in the parsed terminal view", () => {
	const text = [
		"1 error(s):",
		"a.ts:1:1 [error] [healthy] successful server finding",
		"Warning a.ts: diagnostics incomplete: biome: native process was killed",
	].join("\n");
	const painted = toolText({
		name: "lsp",
		args: { action: "diagnostics", file: "a.ts" },
		result: { content: [{ type: "text", text }] },
	});
	expect(painted).toContain("successful server finding");
	expect(painted).toContain("biome: native process was killed");
});

test.each([true, false])("shortens home paths in incomplete diagnostics on both surfaces (findings=%s)", findings => {
	const home = spyOn(os, "homedir").mockReturnValue("/home/alice");
	try {
		const text = [
			...(findings ? ["a.ts:1:1 [error] [healthy] successful server finding"] : []),
			"Warning a.ts: diagnostics incomplete: biome: bad /home/alice/p/biome.json",
		].join("\n");
		const args = { action: "diagnostics", file: "a.ts" };
		const result = { content: [{ type: "text" as const, text }] };
		const native = createRoot(dispose => {
			try {
				const view = lspPresenter.result!(
					result,
					{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
					args,
				);
				return JSON.stringify(bodyNodes(view?.body).map(node => describeTree(node, corpusEnvironment("dark"))));
			} finally {
				dispose();
			}
		});
		for (const [surface, shown] of Object.entries({
			native,
			folded: toolText({ name: "lsp", args, result }),
			expanded: toolText({ name: "lsp", args, result, expanded: true }),
		})) {
			expect({
				surface,
				shortened: shown.includes("bad ~/p/biome.json"),
				leaked: shown.includes("/home/alice"),
			}).toEqual({ surface, shortened: true, leaked: false });
		}
	} finally {
		home.mockRestore();
	}
});
