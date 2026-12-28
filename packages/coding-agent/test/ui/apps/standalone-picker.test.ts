import { expect, test } from "bun:test";
import type { TspPickerAction, TspPickerItem } from "@oh-my-pi/pi-wire";
import { nativeShell } from "../../helpers/native-shell";
import { isUiNode } from "@oh-my-pi/pi-tui";
import { firstOfKind } from "../../../src/modes/controllers/selector-views";
import { StandaloneSelect, StandaloneSelectModel } from "../../../src/ui/apps";

test("the standalone sheet recovers from an empty search and selects only a visible choice", async () => {
	await using ui = await nativeShell();
	const picked: string[] = [];
	const model = new StandaloneSelectModel(
		[
			{ label: "Alpha", value: "a" },
			{ label: "Beta", value: "b" },
		],
		{ maxVisible: 1, onPick: value => picked.push(value) },
	);
	const slot = ui.shell.dock.slot("composer");
	slot.set(() => StandaloneSelect({ title: "Pick", model }));
	const root = slot.view();
	if (!isUiNode(root)) throw new Error("Expected a mounted standalone prompt");
	ui.shell.focus(firstOfKind(root, "picker"));
	const picker = ui.node("picker");
	ui.type("zzz");
	expect(ui.node("picker").p.items).toEqual([]);
	ui.send({ ev: "activate", sf: ui.sf, id: picker.id, item: "b" });
	expect(picked).toEqual([]);

	// Tern adds “Clear search” to its empty result state; it's not part of the app's action bar.
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "clear" });
	const shown = ui.node("picker");
	expect(shown.p.query).toBe("");
	const beta = (shown.p.items as TspPickerItem[]).find(item => item.label === "Beta")!;
	ui.send({ ev: "select", sf: ui.sf, id: shown.id, item: beta.id });
	expect(picked).toEqual([]);
	const confirm = (shown.p.actions as TspPickerAction[]).find(action => action.primary)!;
	ui.send({ ev: "action", sf: ui.sf, id: shown.id, act: confirm.id });
	expect(picked).toEqual(["b"]);
});
