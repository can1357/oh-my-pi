/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import { nativeShell } from "../../../helpers/native-shell";
import { messageChain, messageNode } from "../../../helpers/ucodingagen12";
import { sessionSelectorFocus } from "../../../../src/ui/overlays/pickers/session-selector";
import { TreeSelector } from "../../../../src/ui/overlays/pickers/tree-selector";
import { Shell } from "../../../../src/ui/shell/shell";

test("in a Tern with program stylesheets, the Branches tab draws the conversation's lane graph beside the list", async () => {
	await using ui = await nativeShell(new Shell(), { features: ["styles"] });
	const root = messageNode("user", "refactor");
	const fork = messageNode("assistant", "ok", root);
	const current = messageChain(fork, ["user", "add tests"], ["assistant", "added tests"]);
	const table = messageChain(fork, ["user", "table-driven"], ["assistant", "rewrote as a table"]);
	const picked = vi.fn();
	ui.shell.overlays.show(
		() => (
			<TreeSelector
				roots={[root]}
				currentLeafId={current.entry.id}
				initialFilterMode="branches"
				terminalHeight={40}
				onSelect={picked}
				onCancel={() => {}}
			/>
		),
		{ focus: sessionSelectorFocus },
	);
	// One graph row per split and branch end: a regression shows only the picker's own tree rails.
	expect(ui.children(ui.node("el", "graph-rows"))).toHaveLength(3);
	// A double click on a branch end switches to it.
	ui.click("el", `session-${table.entry.id}`, "dblclick");
	expect(picked).toHaveBeenLastCalledWith(table.entry.id, { summarize: false });
});
