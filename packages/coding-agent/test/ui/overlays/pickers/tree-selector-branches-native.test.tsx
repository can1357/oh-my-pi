/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import { nativeShell } from "../../../helpers/native-shell";
import { messageChain, messageNode, treeNode } from "../../../helpers/ucodingagen12";
import { sessionSelectorFocus } from "../../../../src/ui/overlays/pickers/session-selector";
import { TreeSelector } from "../../../../src/ui/overlays/pickers/tree-selector";
import { Shell } from "../../../../src/ui/shell/shell";

test("in a Tern with program stylesheets, the Branches tab draws the conversation's lane graph beside the list", async () => {
	await using ui = await nativeShell(new Shell(), { features: ["styles"] });
	const root = messageNode("user", "refactor");
	const fork = messageNode("assistant", "ok", root);
	const current = messageChain(fork, ["user", "add tests"], ["assistant", "added tests"]);
	const tablePrompt = messageNode("user", "table-driven", fork);
	treeNode({ type: "model_usage", purpose: "composer-prediction" }, tablePrompt);
	const table = messageNode("assistant", "rewrote as a table", tablePrompt);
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
	// A double click on a branch end switches to it; a split takes clicks too, switching to where it parts.
	ui.click("el", `session-${table.entry.id}`, "dblclick");
	expect(picked).toHaveBeenLastCalledWith(table.entry.id, { summarize: false });
	ui.click("el", `session-${fork.entry.id}`, "dblclick");
	expect(picked).toHaveBeenLastCalledWith(fork.entry.id, { summarize: false });
	// The entry tabs keep the graph beside their list: a regression shows it on Branches only.
	ui.type("\x1bd");
	expect(ui.node("picker").p.tab).toBe("default");
	expect(ui.children(ui.node("el", "graph-rows"))).toHaveLength(3);
	ui.send({ ev: "select", sf: ui.sf, id: ui.node("picker").id, item: tablePrompt.entry.id });
	expect(ui.node("el", `session-${table.entry.id}`).p.class).toMatch(/\bsel\b/);
});
