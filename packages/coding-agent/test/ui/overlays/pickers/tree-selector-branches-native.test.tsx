/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { type NativeNode, nativeShell } from "../../../helpers/native-shell";
import { messageChain, messageNode, treeNode } from "../../../helpers/ucodingagen12";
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

test("in Tern the entry list is one path whose fork row switches branches with Left/Right or a strip chip", async () => {
	await using ui = await nativeShell(new Shell());
	const root = messageNode("user", "refactor");
	const fork = messageNode("assistant", "ok", root);
	const current = messageChain(fork, ["user", "add tests"], ["assistant", "added tests"]);
	const table = messageChain(fork, ["user", "table-driven"], ["assistant", "rewrote as a table"]);
	const [currentHead, tableHead] = fork.children;
	const picked = vi.fn();
	ui.shell.overlays.show(
		() => (
			<TreeSelector
				roots={[root]}
				currentLeafId={current.entry.id}
				terminalHeight={40}
				onSelect={picked}
				onCancel={() => {}}
			/>
		),
		{ focus: sessionSelectorFocus },
	);
	type Strip = { items: readonly { id: string; label: TspPickerItem["label"]; on?: boolean }[] } | null | undefined;
	const picker = () =>
		ui.node("picker").p as { order: readonly string[]; items: readonly TspPickerItem[]; strip?: Strip };
	const itemOf = (id: string) => picker().items.find(item => item.id === id)!;
	const spans = (id: string) => itemOf(id).label as readonly { t: string; s?: string }[];
	/** A fork row's counter: the opening bracket, the branch's number, the count with the closing bracket. */
	const counterOf = (id: string) => spans(id).slice(0, 3);
	const plain = (label: TspPickerItem["label"]) =>
		typeof label === "string" ? label : label.map(span => span.t).join("");
	// The other branch stays off the list: a regression nests both under the fork.
	expect(picker().order).toEqual([root.entry.id, fork.entry.id, currentHead!.entry.id, current.entry.id]);
	// A fork's row keeps its role icon and leads its text with its place (a long prompt cuts its end, never the
	// counter): the number bold in the accent, brackets and count gray (`mono` keeps digits even; `num` would recolor).
	expect([itemOf(currentHead!.entry.id).icon, counterOf(currentHead!.entry.id)]).toEqual([
		"user",
		[
			{ t: "[", s: "muted mono" },
			{ t: "1", s: "accent mono strong" },
			{ t: "/2]", s: "muted mono" },
		],
	]);
	// Roles ride on Tern's icon slot, not on the text: a prefix glyph's width varies by font and skews the text.
	expect([root, current].map(node => [itemOf(node.entry.id).icon, spans(node.entry.id).at(-1)])).toEqual([
		["user", { t: "refactor", s: "accent strong" }],
		["app-omp", { t: "added tests" }],
	]);
	// The row's tooltip tells the branches apart by prompt and first reply.
	expect(itemOf(currentHead!.entry.id).title).toBe("1. add tests → added tests\n2. table-driven → rewrote as a table");
	// The strip shows only on the fork's own row.
	expect(picker().strip ?? null).toBeNull();
	ui.type("\x1b[A");
	// Selected, the whole counter turns bold; the strip offers both branches as chips, the shown one on.
	expect(counterOf(currentHead!.entry.id)).toEqual([
		{ t: "[", s: "muted mono strong" },
		{ t: "1", s: "accent mono strong" },
		{ t: "/2]", s: "muted mono strong" },
	]);
	expect(picker().strip?.items.map(chip => [chip.id, chip.on ?? false, plain(chip.label)])).toEqual([
		[currentHead!.entry.id, true, "1 · add tests → added tests"],
		[tableHead!.entry.id, false, "2 · table-driven → rewrote as a table"],
	]);
	ui.type("\x1b[C");
	expect(picker().order).toEqual([root.entry.id, fork.entry.id, tableHead!.entry.id, table.entry.id]);
	// The other branch's prompt reads in the accent all the same.
	expect(counterOf(tableHead!.entry.id).map(span => span.t)).toEqual(["[", "2", "/2]"]);
	expect(spans(tableHead!.entry.id).at(-1)).toEqual({ t: "table-driven", s: "accent strong" });
	// Right on the last branch stays put; Enter switches to the shown branch's head.
	ui.type("\x1b[C");
	ui.type("\r");
	expect(picked).toHaveBeenLastCalledWith(tableHead!.entry.id, { summarize: false });
	// A click on a strip chip takes that branch.
	ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: "strip", value: currentHead!.entry.id });
	expect(picker().order).toEqual([root.entry.id, fork.entry.id, currentHead!.entry.id, current.entry.id]);
});

const tool = (toolName: string, parent: Parameters<typeof treeNode>[1]) =>
	treeNode(
		{
			type: "message",
			message: { role: "toolResult", toolCallId: `call-${toolName}`, toolName, content: [], timestamp: 0 },
		},
		parent,
	);

function toolTurn() {
	const root = messageNode("user", "look around");
	const read = tool("read", root);
	const bash = tool("bash", read);
	const reply = messageNode("assistant", "## Done\n\n| tool | result |\n|---|---|\n| `read` | **ok** |", bash);
	return { root, read, bash, reply };
}

test("in Tern consecutive tool calls fold into one row that Enter opens and Left closes; rows read as plain text", async () => {
	await using ui = await nativeShell(new Shell());
	const { root, read, bash, reply } = toolTurn();
	ui.shell.overlays.show(
		() => (
			<TreeSelector
				roots={[root]}
				currentLeafId={reply.entry.id}
				terminalHeight={40}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		),
		{ focus: sessionSelectorFocus },
	);
	const picker = () =>
		ui.node("picker").p as { order: readonly string[]; items: readonly TspPickerItem[]; selected: string };
	const itemOf = (id: string) => picker().items.find(item => item.id === id)!;
	const group = `tools:${read.entry.id}`;
	const text = (id: string) => {
		const label = itemOf(id).label;
		return typeof label === "string" ? label : label.map(span => span.t).join("");
	};
	// Folded: one row names the run by its tools, its chevron closed. Markdown reads as its text: no heading marks,
	// table rules or code ticks, the cells joined.
	expect(picker().order).toEqual([root.entry.id, group, reply.entry.id]);
	expect([text(group), itemOf(group).open]).toEqual(["2 tool calls  ·  read · bash", false]);
	expect(text(reply.entry.id)).toBe("Done tool · result read · ok");
	ui.type("\x1b[A");
	ui.type("\r");
	// Enter opens the run in place, its calls one level in; it switches nowhere.
	expect(picker().order).toEqual([root.entry.id, group, read.entry.id, bash.entry.id, reply.entry.id]);
	expect([itemOf(group).open, itemOf(read.entry.id).depth, itemOf(reply.entry.id).depth]).toEqual([true, 1, 0]);
	ui.type("\x1b[B");
	ui.type("\x1b[D");
	// Left inside the run closes it and selects its row.
	expect([picker().order, picker().selected]).toEqual([[root.entry.id, group, reply.entry.id], group]);
});

test("in Tern a tool run holding the current leaf starts closed, selected in the leaf's place", async () => {
	await using ui = await nativeShell(new Shell());
	const { root, read, bash, reply } = toolTurn();
	ui.shell.overlays.show(
		() => (
			<TreeSelector
				roots={[root]}
				currentLeafId={bash.entry.id}
				terminalHeight={40}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		),
		{ focus: sessionSelectorFocus },
	);
	const picker = () => ui.node("picker").p as { order: readonly string[]; selected: string };
	const group = `tools:${read.entry.id}`;
	expect([picker().order, picker().selected]).toEqual([[root.entry.id, group, reply.entry.id], group]);
	// Opened, the run lists the leaf's call like any other.
	ui.type("\r");
	expect(picker().order).toEqual([root.entry.id, group, read.entry.id, bash.entry.id, reply.entry.id]);
});

/** Mount a selector over `roots` at `leaf` in `ui`; returns the picker's order with each row's counter (`n/m`) when it heads a fork. */
function forkedPath(
	ui: { readonly shell: Shell; node(kind: string): NativeNode },
	roots: Parameters<typeof treeNode>[1][],
	leaf: string,
) {
	ui.shell.overlays.show(
		() => (
			<TreeSelector
				roots={roots as never}
				currentLeafId={leaf}
				terminalHeight={40}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		),
		{ focus: sessionSelectorFocus },
	);
	const rows = () => {
		const p = ui.node("picker").p as { order: readonly string[]; items: readonly TspPickerItem[] };
		return p.order.map(id => {
			const label = p.items.find(item => item.id === id)!.label;
			const spans = typeof label === "string" ? [] : label;
			return spans[0]?.t === "[" ? [id, `${spans[1]!.t}${spans[2]!.t.slice(0, -1)}`] : [id];
		});
	};
	const selected = () => (ui.node("picker").p as { selected: string }).selected;
	return { rows, selected };
}

test("in Tern a tool call's fork stays switchable when the next message heads a fork of its own", async () => {
	const root = messageNode("user", "ask me");
	const reply = messageNode("assistant", "asking", root);
	const first = tool("ask", reply);
	messageNode("user", "older", first);
	const current = messageNode("user", "newer", first);
	const second = tool("ask", reply);
	messageNode("user", "other answer", second);
	await using ui = await nativeShell(new Shell());
	const shown = forkedPath(ui, [root], current.entry.id);
	// Both forks show: the tool call's on its own row, the message's on the message (a regression drops the first).
	expect(shown.rows()).toEqual([
		[root.entry.id],
		[reply.entry.id],
		[first.entry.id, "1/2"],
		[current.entry.id, "2/2"],
	]);
	ui.type("\x1b[A");
	ui.type("\x1b[C");
	// Right switches it; on that branch the next message heads no fork, so the counter moves on to it as usual.
	const answer = second.children[0]!.entry.id;
	expect([shown.rows(), shown.selected()]).toEqual([
		[[root.entry.id], [reply.entry.id], [second.entry.id], [answer, "2/2"]],
		answer,
	]);
});

test("in Tern Left/Right on a tool group's row heading a fork switch the branch; Enter still opens it", async () => {
	const root = messageNode("user", "look around");
	const reply = messageNode("assistant", "on it", root);
	const read = tool("read", reply);
	const first = tool("grep", read);
	tool("find", first);
	const second = tool("bash", read);
	const done = messageNode("assistant", "done", tool("glob", second));
	await using ui = await nativeShell(new Shell());
	const shown = forkedPath(ui, [root], done.entry.id);
	const firstGroup = `tools:${read.entry.id}`;
	expect(shown.rows()).toEqual([[root.entry.id], [reply.entry.id], [firstGroup], [done.entry.id, "2/2"]]);
	// The first branch ends in tool calls: its fork rides on the group's row, which Right switches back from.
	ui.type("\x1b[D");
	expect([shown.rows(), shown.selected()]).toEqual([
		[[root.entry.id], [reply.entry.id], [firstGroup, "1/2"]],
		firstGroup,
	]);
	ui.type("\x1b[C");
	expect(shown.rows()).toEqual([[root.entry.id], [reply.entry.id], [firstGroup], [done.entry.id, "2/2"]]);
	ui.type("\x1b[D");
	ui.type("\r");
	expect(shown.rows().map(([id]) => id)).toEqual([
		root.entry.id,
		reply.entry.id,
		firstGroup,
		read.entry.id,
		first.entry.id,
		first.children[0]!.entry.id,
	]);
});

test("in Tern a tool group holding two forks shows both: the first on its row, the last on the next message", async () => {
	const root = messageNode("user", "look around");
	const reply = messageNode("assistant", "on it", root);
	const read = tool("read", reply);
	const stop = messageNode("user", "stop", reply);
	const bash = tool("bash", read);
	const grep = tool("grep", bash);
	messageNode("user", "wait", bash);
	const done = messageNode("assistant", "done", grep);
	await using ui = await nativeShell(new Shell());
	const shown = forkedPath(ui, [root], done.entry.id);
	const group = `tools:${read.entry.id}`;
	// Closed: a regression drops the first fork, the group carrying only one.
	expect(shown.rows()).toEqual([[root.entry.id], [reply.entry.id], [group, "1/2"], [done.entry.id, "1/2"]]);
	ui.type("\x1b[A");
	ui.type("\x1b[C");
	expect([shown.rows(), shown.selected()]).toEqual([
		[[root.entry.id], [reply.entry.id], [stop.entry.id, "2/2"]],
		stop.entry.id,
	]);
	ui.type("\x1b[D");
	ui.type("\r");
	// Open: each fork on its own call (the last still on the next message); Right on a call heading one switches
	// the branch instead of leaving the group alone.
	expect(shown.rows()).toEqual([
		[root.entry.id],
		[reply.entry.id],
		[group],
		[read.entry.id, "1/2"],
		[bash.entry.id],
		[grep.entry.id],
		[done.entry.id, "1/2"],
	]);
	ui.type("\x1b[B");
	ui.type("\x1b[C");
	expect(shown.selected()).toBe(stop.entry.id);
});
