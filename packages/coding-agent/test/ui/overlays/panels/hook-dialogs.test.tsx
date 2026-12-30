/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { HookEditor } from "../../../../src/ui/overlays/panels/hook-dialogs";
import { nativeShell } from "../../../helpers/native-shell";
import { mountOverlay } from "../../../helpers/overlay-terminal";

const noop = (): void => {};

test("Other answer: native Undo restores the replaced range and its caret, ignoring a later caret-only edit", async () => {
	await using ui = await nativeShell();
	ui.shell.overlays.show(() => (
		<HookEditor title="Other" options={{ promptStyle: true }} prefill="draft" onSubmit={noop} onCancel={noop} />
	));
	const { id } = ui.node("editor");
	const sf = ui.sf;
	ui.send({ ev: "edit", sf, id, from: 0, to: 0, text: "", len: 5, cursor: 2 });
	ui.send({ ev: "edit", sf, id, from: 1, to: 4, text: "one", len: 5, cursor: 4 });
	expect(ui.node("editor").p).toMatchObject({ text: "donet", cursor: 4 });
	ui.send({ ev: "edit", sf, id, from: 0, to: 0, text: "", len: 5, cursor: 0 });
	ui.send({ ev: "undo", sf, id });
	expect(ui.node("editor").p).toMatchObject({ text: "draft", cursor: 2 });
});

test("the terminal prompt undoes a typed word as one unit, then the preceding paste", () => {
	let submitted: string | undefined;
	const terminal = mountOverlay(
		() => (
			<HookEditor
				title="Other"
				options={{ promptStyle: true }}
				prefill="draft"
				onSubmit={answer => {
					submitted = answer;
				}}
				onCancel={noop}
			/>
		),
		{ focusKind: "editor" },
	);
	try {
		terminal.paste(" answer: ");
		terminal.type("hello");
		terminal.press("ctrl+-");
		expect(terminal.surface.focused()?.props()).toMatchObject({ text: "draft answer: " });
		terminal.press("ctrl+-");
		terminal.press("enter");
		expect(submitted).toBe("draft");
	} finally {
		terminal.dispose();
	}
});
