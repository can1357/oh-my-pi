/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { fullscreenMenuView } from "../../../../src/modes/controllers/selector-views";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { withPainted } from "../../../helpers/codingagen-11";
import { nativeShell } from "../../../helpers/native-shell";
import { keyFromRaw } from "../harness";
import type { TranscriptEntryLike } from "../../../../src/session/transcript/transcript-entry";
import type { CopyPickSource } from "../../../../src/modes/view-model/overlays/copy-selector";
import { CopySelector } from "../../../../src/ui/overlays/pickers/copy-selector";

const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const entry = (id: string, parentId: string | null, message: unknown): TranscriptEntryLike =>
	({ type: "message", id, parentId, timestamp: "2024-01-01T10:20:00Z", message }) as unknown as TranscriptEntryLike;
const assistant = (content: unknown[]) => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "anthropic",
	model: "m",
	stopReason: "stop",
	usage,
	timestamp: 2,
});
const MANY: TranscriptEntryLike[] = [];
for (let i = 0, parent: string | null = null; i < 330; i++) {
	MANY.push(entry(`u${i}`, parent, { role: "user", content: `question ${i}`, timestamp: i }));
	MANY.push(entry(`a${i}`, `u${i}`, assistant([{ type: "text", text: `answer ${i} \`code\`` }])));
	parent = `a${i}`;
}
const noop = (): void => {};

/** A native shell showing a CopySelector over `entries` in the `menu` fullscreen menu. */
async function showCopy(menu: string, entries: TranscriptEntryLike[]) {
	const ui = await nativeShell();
	const picked: { content: string; source: CopyPickSource }[] = [];
	ui.shell.overlays.show(() =>
		fullscreenMenuView(
			menu,
			<CopySelector
				entries={entries}
				onPick={(content, _label, source) => picked.push({ content, source })}
				onCancel={noop}
			/>,
		),
	);
	const send = (ev: "action" | "activate" | "select", value: string, id = ui.node("picker").id) =>
		ui.send(ev === "action" ? { ev, sf: ui.sf, id, act: value } : { ev, sf: ui.sf, id, item: value });
	return {
		ui,
		picked,
		contents: () => picked.map(({ content }) => content),
		send,
		picker: () => ui.node("picker").p as TspPickerProps,
		[Symbol.asyncDispose]: () => ui[Symbol.asyncDispose](),
	};
}

test("the Copy picker accepts the whole turn or copies the raw text of the clicked preview", async () => {
	const text = "more\n```py\nprint(1)\n```";
	await using copy = await showCopy("copy", [entry("u", null, { role: "user", content: text, timestamp: 1 })]);
	const { ui, contents, send } = copy;
	send("action", "pick");
	const preview = ui.node("section", "b0");
	// Tern handles the reserved `copy` action locally, bypassing the shared handoff.
	expect(preview.p.actions).toMatchObject({ click: "pick" });
	send("action", "pick", preview.id);
	expect(contents()).toEqual([text, "print(1)"]);
});

test("the native transcript picker previews the selected code block and hands off its language separately", async () => {
	const second = "second\nsecond line";
	const text = `\`\`\`ts\nfirst\n\`\`\`\n\n\`\`\`py\n${second}\n\`\`\``;
	await using copy = await showCopy("annotate", [
		entry("turn", null, { role: "user", content: text, timestamp: 1 }),
		entry("other", "turn", assistant([{ type: "text", text: "other turn" }])),
	]);
	const { ui, picked, contents, send, picker } = copy;
	const turn = picker().items![0]!;
	send("activate", turn.id);
	expect(picker().selected).toBe(turn.id);
	expect(picked).toEqual([]);

	send("action", picker().actions!.find(action => action.label === "Blocks")!.id);
	const secondRow = picker().items![1]!;
	send("select", secondRow.id);
	const preview = ui.node("section");
	expect(preview.p.role).toBe("omp.picker.block.focused");
	const code = ui.children(preview).find(child => child.k === "code")!;
	expect(code.p).toMatchObject({ text: second, lang: "py" });

	send("activate", secondRow.id);
	expect(contents()).toEqual([second]);
	expect(picked[0]?.source.block?.language).toBe("py");

	// Tern binds bar actions by keycap: Esc must back out of the blocks, not close the picker.
	const back = picker().actions!.find(action => action.id === "back")!;
	expect(back.keys).toContain("esc");
	send("action", back.id);
	expect(picker().items!.map(item => item.id)).toEqual(["turn", "other"]);
});

test("Tern's Clear search button brings every turn back when the filter matches nothing", () => {
	const entries = [
		entry("one", null, { role: "user", content: "first", timestamp: 1 }),
		entry("two", "one", { role: "user", content: "second", timestamp: 2 }),
	];
	withPainted(
		() => <CopySelector entries={entries} onPick={noop} onCancel={noop} />,
		(_paint, node) => {
			const picker = () => node.props() as unknown as TspPickerProps;
			for (const raw of ["f", "z"]) bubbleKey([node], keyFromRaw(raw));
			expect(picker()).toMatchObject({ query: "z", items: [], selected: null });
			node.handlers.onAction?.("clear", { type: "action", key: "", act: "clear", mods: [] });
			expect(picker().items!.map(item => item.id)).toEqual(["one", "two"]);
			expect(picker()).toMatchObject({ query: "", selected: "two" });
		},
	);
});

test("activating a turn without blocks accepts it at once", async () => {
	await using copy = await showCopy("annotate", [
		entry("plain", null, { role: "user", content: "plain prose", timestamp: 1 }),
	]);
	copy.send("activate", "plain");
	expect(copy.contents()).toEqual(["plain prose"]);
});
