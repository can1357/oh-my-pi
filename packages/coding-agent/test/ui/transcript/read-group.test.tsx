/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Corpus checks for grouped reads (`transcript/read-group`): a {@link ReadGroup}
 * driven through the recorded steps (args, results, usage, toggles, renames,
 * presenters), its block described against each stage's native tree and
 * painted against its rows.
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRoot, isUiNode, type JSXNode, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { firstCellDiff } from "@oh-my-pi/pi-tui/testing/cells";
import {
	CORPUS_DIR,
	type CorpusCase,
	corpusEnvironment,
	describeTree,
	firstDiff,
	stageNative,
} from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/read-group";
import { ReadGroup, ReadGroupBlock, type ReadPresenter, type ReadResult } from "../../../src/ui/transcript/read-group";
import { USAGE_ITEMS } from "../../../src/modes/view-model/overlays/usage-row";

const ALL_USAGE = new Set(USAGE_ITEMS);
import { nativeShell } from "../../helpers/native-shell";

// This file publishes corpus themes as the active theme; put the previous one back for later files.
const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const SCREEN = "transcript/read-group";
const CODE = Array.from({ length: 30 }, (_, i) => `const v${i} = "ünï 日本 ${i}";`).join("\n");
const USAGE = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 };

function result(text: string, details?: unknown, isError = false): ReadResult {
	return { content: [{ type: "text", text }], details, isError };
}

/** The recorded presenter: read `a` compact with a label and rows, read `c` hidden, others full. */
const PRESENTER: ReadPresenter = block =>
	block.id === "a"
		? { compact: { label: "A compact", rows: ["row 1", "row 2"] } }
		: block.id === "c"
			? "hidden"
			: undefined;

const STEPS: Record<string, (group: ReadGroup) => void> = {
	initial: () => {},
	"read a args": group => group.updateArgs({ path: "src/a.ts:1-20" }, "a"),
	"read a result": group =>
		group.updateResult(result(CODE, { displayContent: { text: CODE, startLine: 1 } }), false, "a"),
	"read b args": group => group.updateArgs({ path: "/abs/README.md" }, "b"),
	"read c args": group => group.updateArgs({ path: "src/a.ts:40-50" }, "c"),
	"usage attached": group => {
		if (group.entries().some(entry => entry.id === "x"))
			group.attachUsage(["x"], { usage: USAGE, durationMs: 100, items: ALL_USAGE });
		else
			group.attachUsage(["a", "c"], {
				usage: USAGE,
				durationMs: 1200,
				ttftMs: 300,
				timestamp: 0,
				turnElapsedMs: 5000,
				items: ALL_USAGE,
			});
	},
	"read b markdown result": group =>
		group.updateResult(result("# Title\n\nbody text", { contentType: "text/markdown" }), false, "b"),
	"read c error": group => group.updateResult(result("Error: ENOENT no such file", undefined, true), false, "c"),
	expanded: group => group.setExpanded(true),
	"native toggle full": group => group.toggle("full", true),
	"native toggle preview a": group => group.toggle("pa", false),
	"native fold root": group => group.toggle("", true),
	"entry b renamed": group => group.renameEntry("b", "b2"),
	"activity hidden": group => group.setActivityVisible(false),
	"activity shown": group => group.setActivityVisible(true),
	sealed: group => group.seal(),
	"entry a removed": group => group.removeEntry("a"),
	"read args": group => group.updateArgs({ path: "lib/x.py?q=foo" }, "x"),
	"result with suffix resolution and conflicts": group =>
		group.updateResult(
			result("ok", { suffixResolution: { from: "lib/y.py", to: "lib/x.py" }, conflictCount: 2 }),
			false,
			"x",
		),
	"presentation refreshed": group => group.refreshPresentation(),
	"presenters removed": group => group.setPresenter(undefined),
	"presenters restored": group => group.setPresenter(PRESENTER),
	"native open compact a": group => group.toggle("ca", false),
};

/** Drive a case through its stages; every native or row mismatch, labelled. */
function caseFailures(corpusCase: CorpusCase): string[] {
	const env = corpusEnvironment(corpusCase.theme);
	setCurrentTheme(loadThemeSync(corpusCase.theme));
	const inputs = corpusCase.inputs as { readonly component: string; readonly presenter?: string };
	const group = new ReadGroup({ showContentPreview: /showContentPreview: true/.test(inputs.component) });
	if (inputs.presenter) group.setPresenter(PRESENTER);
	const mounted = mountBlock(group);
	const failures: string[] = [];
	corpusCase.stages.forEach((stage, index) => {
		const step = STEPS[stage.label];
		if (!step) throw new Error(`read group: unknown step ${JSON.stringify(stage.label)}`);
		step(group);
		const block = mounted();
		const native = firstDiff(stageNative(corpusCase, index), describeTree(block, env));
		if (native) failures.push(`${stage.label} native: ${native}`);
		for (const width of corpusCase.widths) {
			const diff = firstCellDiff(stage.rows[String(width)] ?? [], paintNode(env, block, width).rows);
			if (diff) failures.push(`${stage.label} rows@${width}: ${diff}`);
		}
	});
	return failures;
}

const CASE_DIR = path.join(CORPUS_DIR, SCREEN);

/** The block's top node, mounted under a column. */
function mountBlock(group: ReadGroup): () => UiNode {
	const holder = createRoot(() => (<col>{ReadGroupBlock({ group }) as unknown as JSXNode}</col>) as unknown) as UiNode;
	return () => {
		const block = holder.children()[0];
		if (!isUiNode(block)) throw new Error("read group: block must be one node");
		return block;
	};
}

function propsOf(node: UiNode): Record<string, unknown> {
	return untrack(() => node.props() as Record<string, unknown>);
}

if (!Bun.env.PI_UI_SCREEN_RUNNER) {
	// A new node per delta made the native transcript re-send the whole block on every streamed argument.
	test("streaming a read redraws the group's node in place", () => {
		const group = new ReadGroup();
		const block = mountBlock(group);
		group.updateArgs({ path: "src/a" }, "a");
		const first = block();
		group.updateArgs({ path: "src/a.ts:1-20" }, "a");
		group.updateArgs({ path: "src/b.ts" }, "b");
		group.updateResult(result("ok"), false, "a");
		expect(block()).toBe(first);
		expect(propsOf(first).target).toBe("a.ts, b.ts");
		group.updateResult(result("ok"), false, "b");
		expect(propsOf(block()).status).toBe("done");
	});

	test("streaming a compact read redraws its row in place", () => {
		const group = new ReadGroup();
		group.setPresenter(block => ({ compact: { label: block.isPartial ? "Reading" : "Read" } }));
		const block = mountBlock(group);
		group.updateArgs({ path: "src/a" }, "a");
		const row = block().children()[0] as UiNode;
		group.updateArgs({ path: "src/a.ts" }, "a");
		group.updateResult(result("ok"), false, "a");
		expect(block().children()[0]).toBe(row);
		expect(propsOf(row).target).toBe("Read");
	});

	test("opening a grouped Markdown preview leaves the other read folded", async () => {
		const group = new ReadGroup({ showContentPreview: true });
		for (const id of ["a", "b"]) {
			group.updateArgs({ path: `${id}.md` }, id);
			group.updateResult(result(`# ${id}\n\nContents`, { contentType: "text/markdown" }), false, id);
		}
		group.seal();
		await using ui = await nativeShell();
		const block = ui.shell.transcript.append(() => ReadGroupBlock({ group }));
		ui.shell.transcript.settle(block);
		const second = ui.node("card", "mb");
		ui.send({ ev: "toggle", sf: ui.sf, id: second.id, collapsed: false });
		expect(ui.node("card", "mb").p.collapsed).toBe(false);
		expect(ui.node("card", "ma").p.collapsed).toBe(true);
	});

	const files = fs.existsSync(CASE_DIR)
		? fs
				.readdirSync(CASE_DIR)
				.filter(file => file.endsWith(".json"))
				.sort()
		: [];
	describe.skipIf(files.length === 0)(`${SCREEN} corpus`, () => {
		for (const file of files) {
			test(file, () => {
				const corpusCase = JSON.parse(fs.readFileSync(path.join(CASE_DIR, file), "utf8")) as CorpusCase;
				expect(caseFailures(corpusCase)).toEqual([]);
			});
		}
	});
}
