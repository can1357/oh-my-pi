import { afterAll, describe, expect, it } from "bun:test";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mountTreeSelector } from "../../helpers/tree-selector";
import { treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const customMessage = (customType: string, content: unknown): SessionTreeNode =>
	treeNode({ type: "custom_message", customType, content, display: true });

/** The tree's plain screen over `root`, after typing `query`. */
function screen(root: SessionTreeNode, query = ""): string {
	const term = mountTreeSelector({ roots: [root], currentLeafId: root.entry.id }, { rows: 60 });
	try {
		term.type(query);
		return term.screen().join("\n");
	} finally {
		term.dispose();
	}
}

describe("TreeSelectorComponent system-wrapper message rendering", () => {
	it.each([
		[
			"a <system-reminder> wrapper",
			"mid-run-todo-nudge",
			"<system-reminder>\n2 todo items still open. Keep working.\n</system-reminder>",
			"[mid-run-todo-nudge]: 2 todo items still open. Keep working.",
			["<system-reminder>", "</system-reminder>"],
		],
		[
			"a multi-line <system-notice> wrapper",
			"async-result",
			"<system-notice>\nBackground job bg_1 has completed.\nDone.\n</system-notice>",
			"[async-result]: Background job bg_1 has completed. Done.",
			["<system-notice>", "</system-notice>"],
		],
		[
			"a wrapper that carries attributes",
			"background-tan-dispatch",
			'<system-notice reason="background_task_dispatched" job="bg_9">\nDispatched.\n</system-notice>',
			"[background-tan-dispatch]: Dispatched.",
			["<system-notice", "reason="],
		],
		[
			"a wrapper whose quoted attributes contain greater-than signs",
			"ttsr-interrupt",
			'<system-interrupt reason="rule_violation" rule="coverage > 80%" path="rules/watch>dog.md">\nOutput interrupted.\n</system-interrupt>',
			"[ttsr-interrupt]: Output interrupted.",
			["coverage > 80%", "watch>dog.md"],
		],
		[
			"only the outer wrapper, preserving system tags in the payload",
			"async-result",
			"<system-notice>\nResult: <system-reminder>literal payload</system-reminder>\n</system-notice>",
			"[async-result]: Result: <system-reminder>literal payload</system-reminder>",
			["<system-notice>"],
		],
	])("strips %s", (_, customType, content, shown, hidden) => {
		const rendered = screen(customMessage(customType, content));
		expect(rendered).toContain(shown);
		for (const text of hidden) expect(rendered).not.toContain(text);
	});

	it("leaves a long unterminated system-looking message unchanged without stalling", () => {
		expect(screen(customMessage("async-result", `<system-notice>${" ".repeat(5_000)}`))).toContain(
			"[async-result]: <system-notice>",
		);
	});

	it("keeps the outer wrapper out of the search index for a long array-valued message", () => {
		const body = `Background job bg_1 completed. ${"detail ".repeat(60)}`.trim();
		const root = customMessage("async-result", [
			{ type: "text", text: `<system-notice>\n${body}\n</system-notice>` },
		]);
		expect(screen(root, "system-notice")).toContain("No entries match");
		expect(screen(root, "Background")).not.toContain("No entries match");
	});
});
