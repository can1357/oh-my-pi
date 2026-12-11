import { afterAll, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { renderTreeSelector } from "../../helpers/tree-selector";
import { treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

it.each([
	[
		"with severity",
		{ note: "Check error handling.", severity: "concern" },
		"advisor (concern): Check error handling.",
	],
	[
		"named, before the severity",
		{ note: "Nitpick.", severity: "nit", advisor: "sec" },
		"advisor (sec, nit): Nitpick.",
	],
	[
		"unqualified for a default advisor without severity",
		{ note: "Continue.", advisor: "default" },
		"advisor: Continue.",
	],
	// A WATCHDOG-supplied name's tabs/newlines fold into a single-line qualifier.
	[
		"with a multi-line name folded",
		{ note: "Careful.", severity: "blocker", advisor: "sec\tteam\nlead" },
		"advisor (sec team lead, blocker): Careful.",
	],
])("shows an advisor note %s and without its model-facing XML wrapper", (_, note, shown) => {
	const root = treeNode({
		type: "custom_message",
		customType: "advisor",
		content: `<advisory severity="${"severity" in note ? note.severity : ""}">\n${note.note}\n</advisory>`,
		details: { notes: [note] },
		display: true,
	});
	const rendered = renderTreeSelector({ roots: [root], currentLeafId: root.entry.id }, { rows: 60 });
	expect(rendered).toContain(shown);
	expect(rendered.split("\n").filter(line => line.includes("advisor"))).toHaveLength(1);
	for (const hidden of ["[advisor]", "<advisory", "</advisory>", "\t"]) expect(rendered).not.toContain(hidden);
});
