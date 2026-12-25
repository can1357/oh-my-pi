/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import type { TspPickerAction, TspPickerProps } from "@oh-my-pi/pi-wire";
import type { KeyId } from "../../../../src/config/keybindings/key-id";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import { fullscreenMenuView } from "../../../../src/modes/controllers/selector-views";
import { nativeShell } from "../../../helpers/native-shell";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SessionSelectorEntry } from "../../../../src/modes/view-model/overlays/session-selector";
import { SessionSelector, sessionSelectorFocus } from "../../../../src/ui/overlays/pickers/session-selector";
import { Shell } from "../../../../src/ui/shell/shell";

/** The capture's clock: sessions are aged from it. */
const NOW = Date.parse("2026-11-23T12:00:00Z");

const mk = (
	i: number,
	title: string | undefined,
	first: string,
	dir = "/w/a",
	extra: Partial<SessionSelectorEntry> = {},
): SessionSelectorEntry => ({
	path: `${dir}/s${i}.jsonl`,
	id: `id${i}`,
	cwd: dir,
	title,
	modified: new Date(NOW - i * 3_600_000 * 7),
	size: 1000 * i + 5,
	firstMessage: first,
	allMessagesText: `${first} body text ${i}`,
	...extra,
});
const sessions = (): SessionSelectorEntry[] => [
	mk(1, "Alpha session", "fix the build"),
	mk(2, undefined, "日本語のプロンプト\twith tab", "/w/a", { status: "error" }),
	mk(3, "Beta", "a long long long long long long long long long long long long first message", "/w/a", {
		status: "interrupted",
		parentSessionPath: "/w/a/s1.jsonl",
	}),
	mk(4, "Gamma", "gamma", "/w/b", { status: "complete" }),
	...Array.from({ length: 30 }, (_, k) => mk(10 + k, `Filler ${k}`, `filler ${k}`)),
];
const noop = (): void => {};

test("terminal rename preserves the query on cancel and updates search matches on save", async () => {
	const term = memoryTerminal({ columns: 100, rows: 30 });
	const shell = new Shell();
	const selected = mk(1, "Quartz", "first message");
	const picked = vi.fn();
	const renamed = vi.fn(async (_session: SessionSelectorEntry, title: string) => title);
	await shell.start({ theme: currentTheme, driver: term.options, role: "omp.session" });
	try {
		shell.overlays.show(
			() =>
				fullscreenMenuView(
					"sessions",
					<SessionSelector sessions={[selected]} onRename={renamed} onSelect={picked} onCancel={noop} />,
				),
			{ focus: sessionSelectorFocus },
		);
		term.feed("Quartz");
		term.feed("\x1bOQ Draft\x03");
		term.feed("\x1bOQ\x15Zebra\x1b[13u");
		await Promise.resolve();
		expect(renamed.mock.calls).toEqual([[selected, "Zebra"]]);
		term.feed("\x1b[13u");
		expect(picked).not.toHaveBeenCalled();
		term.feed("\x15Zebra\x1b[13u");
		expect(picked).toHaveBeenCalledWith(expect.objectContaining({ path: selected.path, title: "Zebra" }));
	} finally {
		shell.overlays.closeAll();
		await shell.stop();
		shell.surface.dispose();
	}
});

test("native session selection, rename/edit, and Resume address the same session", async () => {
	await using ui = await nativeShell();
	const picked = vi.fn();
	const renamed = vi.fn(async (_session: SessionSelectorEntry, title: string) => title);
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector sessions={sessions()} onRename={renamed} onSelect={picked} onCancel={noop} />,
			),
		{ focus: sessionSelectorFocus },
	);
	const shown = (): TspPickerProps => ui.node("picker").p;
	const target = shown().items!.find(item => item.label === "Beta")!;
	const action = (label: string): void => {
		const button = shown().actions!.find(action => action.label === label)!;
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: button.id });
	};
	ui.send({ ev: "select", sf: ui.sf, id: ui.node("picker").id, item: target.id });
	expect(picked).not.toHaveBeenCalled();
	action("Rename");
	const input = ui.node("input");
	expect(input.p.text).toBe("Beta");
	expect(ui.surface().focus).toBe(input.id);
	ui.send({ ev: "edit", sf: ui.sf, id: input.id, len: 4, from: 0, to: 4, text: "Renamed", cursor: 7 });
	expect(ui.node("input").p.text).toBe("Renamed");
	ui.type("\r");
	await Promise.resolve();
	expect(renamed).toHaveBeenCalledWith(expect.objectContaining({ path: target.id }), "Renamed");
	expect(shown().items!.find(item => item.id === target.id)?.label).toBe("Renamed");
	action("Resume");
	expect(picked).toHaveBeenCalledWith(expect.objectContaining({ path: target.id }));
});

/**
 * What Tern shows for deleting with `app.session.delete` bound to `keys`: the list's Delete action, and the
 * keycaps beside each "delete" hint on the rename card.
 */
async function nativeDelete(keys: KeyId[]): Promise<{ action: TspPickerAction | undefined; renameHints: unknown[][] }> {
	const previous = getKeybindings();
	setKeybindings(KeybindingsManager.inMemory({ "app.session.delete": keys }));
	try {
		await using ui = await nativeShell();
		ui.shell.overlays.show(
			() =>
				fullscreenMenuView(
					"sessions",
					<SessionSelector
						sessions={sessions()}
						onDelete={async () => true}
						onRename={async (_session, title) => title}
						onSelect={noop}
						onCancel={noop}
					/>,
				),
			{ focus: sessionSelectorFocus },
		);
		const shown: TspPickerProps = ui.node("picker").p;
		const action = shown.actions!.find(action => action.id === "delete");
		ui.type("\x1bOQ");
		const renameHints = ui
			.children(ui.node("row", "hints"))
			.map(hint => ui.children(hint))
			.filter(parts => (parts.at(-1)!.p.spans as { t: string }[])[0]!.t === "delete")
			.map(parts => parts.slice(0, -1).map(part => part.p.keys));
		return { action, renameHints };
	} finally {
		setKeybindings(previous);
	}
}

test("native Delete is gone when app.session.delete is disabled, and stays without a keycap on Backspace alone", async () => {
	expect((await nativeDelete([])).action).toBeUndefined();
	expect((await nativeDelete(["backspace"])).action).toEqual({ id: "delete", label: "Delete" });
});

test("native Delete with Backspace as its only key asks first, then deletes just the selected session", async () => {
	const previous = getKeybindings();
	setKeybindings(KeybindingsManager.inMemory({ "app.session.delete": ["backspace"] }));
	try {
		await using ui = await nativeShell();
		const deleted: string[] = [];
		const onDelete = async (session: SessionSelectorEntry): Promise<boolean> => {
			deleted.push(session.path);
			return true;
		};
		ui.shell.overlays.show(
			() =>
				fullscreenMenuView(
					"sessions",
					<SessionSelector sessions={sessions()} onDelete={onDelete} onSelect={noop} onCancel={noop} />,
				),
			{ focus: sessionSelectorFocus },
		);
		const shown = (): TspPickerProps => ui.node("picker").p;
		const act = (id: string): void => ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: id });
		const clickDelete = (): void => act(shown().actions!.find(action => action.label === "Delete")!.id);
		const before = shown().items!.map(item => item.id);
		const target = shown().items!.find(item => item.label === "Beta")!;
		ui.send({ ev: "select", sf: ui.sf, id: ui.node("picker").id, item: target.id });

		clickDelete();
		expect(shown().confirm).toBeTruthy();
		act("cancel");
		await Promise.resolve();
		expect(shown().confirm).toBeFalsy();
		expect(deleted).toEqual([]);
		expect(shown().items!.map(item => item.id)).toEqual(before);

		clickDelete();
		const confirm = shown().confirm!;
		expect(deleted).toEqual([]);
		act(confirm.act);
		await Promise.resolve();
		expect(deleted).toEqual([target.id]);
		expect(shown().items!.map(item => item.id)).toEqual(before.filter(id => id !== target.id));
	} finally {
		setKeybindings(previous);
	}
});

test("native Delete shows a key that deletes, not a query edit spelled with its modifiers in another order", async () => {
	const { action } = await nativeDelete(["alt+super+backspace", "delete"]);
	expect(action?.keys).toEqual(["delete"]);
});

test("Tern's rename card hints at delete only beside a key that deletes there", async () => {
	expect((await nativeDelete(["backspace", "delete"])).renameHints).toEqual([[["delete"]]]);
	expect((await nativeDelete(["backspace"])).renameHints).toEqual([]);
});

test("native Show forks draws a folded family as a tree with nesting, and Fold forks goes back to cards", async () => {
	await using ui = await nativeShell();
	const root = mk(3, "Root", "root prompt");
	const rewound = mk(1, "Rewound", "rewound prompt", "/w/a", {
		created: new Date(NOW - 3_600_000),
		parentSessionPath: root.path,
		forkTrigger: "rewind",
	});
	const retried = mk(2, "Retried", "retried prompt", "/w/a", {
		created: new Date(NOW - 2 * 3_600_000),
		parentSessionPath: root.path,
		forkTrigger: "retry",
	});
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector sessions={[rewound, retried, root]} onSelect={noop} onCancel={noop} />,
			),
		{ focus: sessionSelectorFocus },
	);
	const shown = (): TspPickerProps => ui.node("picker").p;
	const action = (label: string): void => {
		const button = shown().actions!.find(action => action.label === label)!;
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: button.id });
	};
	expect(shown().layout).toBe("cards");
	expect(shown().items!.map(item => item.label)).toEqual(["Rewound"]);
	expect(JSON.stringify(shown().items![0]!.detail)).toContain("3 branches · latest");
	expect(shown().items![0]!.badges ?? []).not.toContainEqual(expect.objectContaining({ text: "Rewind" }));

	action("Show forks");
	expect(shown().layout).toBe("tree");
	expect(shown().items!.map(item => [item.label, item.depth, item.open])).toEqual([
		["Root", 0, true],
		["Retried", 1, undefined],
		["Rewound", 0, undefined],
	]);

	action("Fold forks");
	expect(shown().layout).toBe("cards");
	expect(shown().items!.map(item => item.label)).toEqual(["Rewound"]);
});

test("in a Tern with program stylesheets, the list stays folded and Show graph pops the family's lane graph over it", async () => {
	await using ui = await nativeShell(new Shell(), { features: ["styles"] });
	const root = mk(3, "Root", "root prompt");
	const rewound = mk(1, "Rewound", "rewound prompt", "/w/a", {
		created: new Date(NOW - 3_600_000),
		parentSessionPath: root.path,
		forkTrigger: "rewind",
	});
	const retried = mk(2, "Retried", "retried prompt", "/w/a", {
		created: new Date(NOW - 2 * 3_600_000),
		parentSessionPath: root.path,
		forkTrigger: "retry",
	});
	const picked = vi.fn();
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector
					sessions={[rewound, retried, root]}
					onSelect={picked}
					onCancel={noop}
					showOverlay={(view, options) => ui.shell.overlays.show(view, options)}
				/>,
			),
		{ focus: sessionSelectorFocus },
	);
	const shown = (): TspPickerProps => ui.node("picker").p;
	const popover = () => ui.surface().layer.find(node => node.p.role === "omp.overlay.sessions.graph");
	const action = (label: string): void => {
		const button = shown().actions!.find(candidate => candidate.label === label)!;
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: button.id });
	};
	// The list keeps only the family's newest session.
	expect(shown().layout).toBe("cards");
	expect(shown().items!.map(item => item.label)).toEqual(["Rewound"]);
	action("Show graph");

	// The graph opens over the still-folded list, holding every session of the family.
	expect(popover()).toBeDefined();
	expect(shown().items!.map(item => item.label)).toEqual(["Rewound"]);
	expect(ui.stylesheets().get("omp-session-graph")).toContain(".sg-fork");
	// One row per session, root first; the root's older fork opens the next lane and closes it on the next row,
	// then the newer one (the line went on along it) goes on down the root's lane.
	const rows = ui
		.children(ui.node("el", "graph-rows"))
		.map(row => ui.children(ui.children(row)[0]!).map(part => String(part.p.class)));
	expect(rows).toEqual([
		["sg-fork l0 w1 c1", "sg-bot l0 c0", "sg-node l0 c0"],
		["sg-bar l0 c0", "sg-top l1 c1", "sg-node l1 c1"],
		["sg-top l0 c0", "sg-node l0 c0"],
	]);

	// A clicked graph row is what Resume takes; the picker keeps the keys, and ↑ moves the pick up the graph.
	ui.click("el", `session-${retried.id}`);
	ui.click("button", "resume");
	expect(picked).toHaveBeenLastCalledWith(expect.objectContaining({ path: retried.path }));
	ui.type("\x1b[A\r");
	expect(picked).toHaveBeenLastCalledWith(expect.objectContaining({ path: root.path }));
	// Double-clicking a row resumes it at once.
	ui.click("el", `session-${rewound.id}`, "dblclick");
	expect(picked).toHaveBeenLastCalledWith(expect.objectContaining({ path: rewound.path }));

	// Back closes the popover over the folded list.
	ui.click("button", "back");
	expect(popover()).toBeUndefined();
	expect(shown().items!.map(item => item.label)).toEqual(["Rewound"]);
});

test("a fork graph wider than its lanes shows the ones around the picked session", async () => {
	await using ui = await nativeShell(new Shell(), { features: ["styles"] });
	const root = mk(30, "Root", "root prompt");
	// Twenty retries of the root, oldest first: the newest goes on down the root's lane, each other one takes a lane.
	const forks = Array.from({ length: 20 }, (_, at) =>
		mk(at + 1, `Fork ${at}`, `fork ${at} prompt`, "/w/a", {
			created: new Date(NOW - (40 - at) * 3_600_000),
			parentSessionPath: root.path,
			forkTrigger: "retry",
		}),
	);
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector
					sessions={[...forks, root]}
					onSelect={noop}
					onCancel={noop}
					showOverlay={(view, options) => ui.shell.overlays.show(view, options)}
				/>,
			),
		{ focus: sessionSelectorFocus },
	);
	const picker = ui.node("picker");
	const show = (picker.p as TspPickerProps).actions!.find(candidate => candidate.label === "Show graph")!;
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: show.id });
	// `Fork 18` sits in the 20th lane, past the 16 the stylesheet positions.
	ui.click("el", `session-${forks[18]!.id}`);
	const parts = ui
		.children(ui.children(ui.node("el", `session-${forks[18]!.id}`))[0]!)
		.map(part => String(part.p.class));
	// A regression leaves the picked session's node undrawn.
	const node = parts.find(part => part.startsWith("sg-node"));
	expect(node).toBeDefined();
	expect(Number(/ l(\d+) /.exec(node!)![1])).toBeLessThan(16);
});

test("the fork graph holds a family's pinned members too", async () => {
	await using ui = await nativeShell(new Shell(), { features: ["styles"] });
	const root = mk(3, "Root", "root prompt");
	const rewound = mk(1, "Rewound", "rewound prompt", "/w/a", {
		created: new Date(NOW - 3_600_000),
		parentSessionPath: root.path,
		forkTrigger: "rewind",
	});
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector
					sessions={[rewound, root]}
					pinnedIds={new Set([root.id])}
					onSelect={noop}
					onCancel={noop}
					showOverlay={(view, options) => ui.shell.overlays.show(view, options)}
				/>,
			),
		{ focus: sessionSelectorFocus },
	);
	const picker = ui.node("picker");
	const button = (picker.p as TspPickerProps).actions!.find(candidate => candidate.label === "Show graph")!;
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: button.id });
	// A regression drops the pinned root from the graph, leaving its fork alone.
	expect(ui.children(ui.node("el", "graph-rows"))).toHaveLength(2);
});

test("Tab keeps the highlighted search results in rank order, each naming its folder", async () => {
	await using ui = await nativeShell();
	const docs = mk(1, "Design notes", "an unrelated opening prompt");
	const elsewhere = mk(2, "Apple experiments", "old prompt", "/w/b");
	const themes = mk(3, "Apple themes", "old prompt");
	const picked = vi.fn();
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector
					sessions={[docs, themes]}
					loadAllSessions={async () => ({ sessions: [docs, elsewhere, themes] })}
					historyMatcher={() => new Map([[docs.id, "Review the Apple design guidelines."]])}
					onSelect={picked}
					onCancel={noop}
				/>,
			),
		{ focus: sessionSelectorFocus },
	);
	const shown = (): TspPickerProps => ui.node("picker").p;
	vi.useFakeTimers();
	try {
		ui.type("apple");
		vi.advanceTimersByTime(300);
		expect(shown().order).toEqual([themes.path, docs.path]);
		expect(shown().layout).toBe("cards");
		const hit = shown().items?.find(row => row.id === docs.path);
		expect(hit?.detail).toEqual([
			{ t: "Review the " },
			{ t: "Apple", s: "accent strong" },
			{ t: " design guidelines." },
		]);
		expect(hit?.dot).toBeUndefined();
		ui.type("\t");
		await Promise.resolve();
		const projects = shown();
		expect(projects.query).toBe("apple");
		expect(projects.order).toEqual([elsewhere.path, themes.path, docs.path]);
		expect(projects.items?.find(row => row.id === elsewhere.path)?.detail).toEqual([
			{ t: "/w/", s: "path dim" },
			{ t: "b", s: "path" },
		]);
		expect(projects.items?.find(row => row.id === docs.path)?.detail).toEqual([
			{ t: "/w/", s: "path dim" },
			{ t: "a", s: "path" },
			{ t: " · ", s: "dim" },
			{ t: "Review the " },
			{ t: "Apple", s: "accent strong" },
			{ t: " design guidelines." },
		]);
		ui.type("\x1b[B");
		ui.type("\r");
		expect(picked).toHaveBeenCalledWith(docs);
		ui.type("\t");
		expect(shown().query).toBe("apple");
		expect(shown().order).toEqual([themes.path, docs.path]);
		expect(shown().selected).toBe(docs.path);
		ui.type("\x15");
		expect(shown().layout).toBe("cards");
		expect(shown().items?.find(row => row.id === docs.path)?.detail).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

test("a windowed picker sends the rows around the selection and those Tern asks for", async () => {
	await using ui = await nativeShell();
	const many = Array.from({ length: 1000 }, (_, i) => mk(i + 1, `Session ${i}`, `prompt ${i}`));
	ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"sessions",
				<SessionSelector sessions={many} windowed={() => true} onSelect={noop} onCancel={noop} />,
			),
		{ focus: sessionSelectorFocus },
	);
	const shown = (): TspPickerProps => ui.node("picker").p;
	const paths = (from: number, to: number): string[] => many.slice(from, to).map(session => session.path);
	expect(shown().window).toEqual({ at: 0, size: 1000 });
	expect(shown().order).toEqual(paths(0, 200));
	ui.type("\x1b[F");
	expect(shown().window).toEqual({ at: 800, size: 1000 });
	expect(shown().order).toEqual(paths(800, 1000));
	expect(shown().selected).toBe(many[999]!.path);
	// Scrolled away from the selection, Tern asks for the rows in sight; the selection stays.
	ui.send({ ev: "range", sf: ui.sf, id: ui.node("picker").id, from: 500, to: 530 });
	expect(shown().window).toEqual({ at: 415, size: 1000 });
	expect(shown().order).toEqual(paths(415, 615));
	expect(shown().selected).toBe(many[999]!.path);
	// Moving the selection brings the window back to it.
	ui.type("\x1b[A");
	expect(shown().window).toEqual({ at: 800, size: 1000 });
	expect(shown().selected).toBe(many[998]!.path);
	ui.type("\x1b[H");
	expect(shown().window).toEqual({ at: 0, size: 1000 });
	expect(shown().selected).toBe(many[0]!.path);
});
