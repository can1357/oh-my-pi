/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import type { ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { ColdStore } from "../../../../src/session/cold-store";
import { nativeShell } from "../../../helpers/native-shell";
import { assistantMessage, messageChain, messageNode, treeNode } from "../../../helpers/ucodingagen12";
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
	// A double click on a branch end switches to it; a split takes clicks too, switching to where it parts.
	ui.click("el", `session-${table.entry.id}`, "dblclick");
	expect(picked).toHaveBeenLastCalledWith(table.entry.id, { summarize: false });
	ui.click("el", `session-${fork.entry.id}`, "dblclick");
	expect(picked).toHaveBeenLastCalledWith(fork.entry.id, { summarize: false });
	// The entry tabs keep the graph beside their list: a regression shows it on Branches only.
	ui.type("\x1bd");
	expect(ui.node("picker").p.tab).toBe("default");
	expect(ui.children(ui.node("el", "graph-rows"))).toHaveLength(3);
});

test("the tree labels, searches and previews stowed turns without restoring them to the session", async () => {
	using dir = TempDir.createSync("omp-tree-");
	const store = ColdStore.open(dir.path())!;
	const body = "x".repeat(4096);
	const user: UserMessage = { role: "user", content: `save this ${body}`, timestamp: 1 };
	const assistant = assistantMessage(
		[{ type: "toolCall", id: "write1", name: "write", arguments: { path: "notes.txt", content: body } }],
		{ stopReason: "toolUse", providerPayload: { type: "openaiResponsesHistory", items: [{ id: body }] } },
	);
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "write1",
		toolName: "write",
		content: [{ type: "text", text: `receipt\n${body}\n` }],
		details: { diff: body },
		isError: false,
		timestamp: 2,
	};
	for (const message of [user, assistant, result]) store.stow(message, "content");
	store.stow(assistant, "providerPayload");
	store.stow(result, "details");
	const load = Object.getOwnPropertyDescriptor(result, "content")!.get!;
	let reads = 0;
	Object.defineProperty(result, "content", {
		get() {
			reads++;
			return load.call(this);
		},
	});
	const root = treeNode({ type: "message", message: user });
	const call = treeNode({ type: "message", message: assistant }, root);
	const output = treeNode({ type: "message", message: result }, call);
	const current = messageNode("user", "continue", output);
	await using ui = await nativeShell();
	ui.shell.overlays.show(
		() => (
			<TreeSelector
				roots={[root]}
				currentLeafId={current.entry.id}
				terminalHeight={40}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		),
		{ focus: sessionSelectorFocus },
	);
	const sheet = ui.node("picker").p as TspPickerProps;
	expect(sheet.items!.find(item => item.id === output.entry.id)?.label).toMatchObject([{ t: "[write: notes.txt]" }]);
	expect(reads).toBe(0);
	ui.type("\x1b[A");
	expect(ui.node("code").p.text).toBe(`receipt\n${body}`);
	expect(reads).toBe(1);
	ui.type("receipt");
	expect(ui.node("picker").p.order).toEqual([output.entry.id]);
	for (const message of [user, assistant, result]) {
		expect(Object.getOwnPropertyDescriptor(message, "content")?.get).toBeDefined();
	}
	expect(Object.getOwnPropertyDescriptor(assistant, "providerPayload")?.get).toBeDefined();
	expect(Object.getOwnPropertyDescriptor(result, "details")?.get).toBeDefined();
});
