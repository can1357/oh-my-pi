/**
 * Corpus parity of the advisor-config overlay (`overlays/advisor-config`):
 * every case, both themes, replayed through keys, pointer reports, pastes,
 * native page events and the editor sheet's picker events.
 */
import { expect, test } from "bun:test";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { WatchdogConfigDoc } from "../../../src/advisor/advisor-config-types";
import { loadWatchdogConfigFile, saveWatchdogConfigFile } from "../../../src/advisor/config";
import { fullscreenMenuView } from "../../../src/modes/controllers/selector-views";
import { nativeShell } from "../../helpers/native-shell";
import { sendInput } from "../settings/harness";
import { buildAdvisorConfig } from "./fixture";

const HEIGHT = 40;

test("prefs actions under the advisor sheet open, edit and save shared instructions", async () => {
	await using ui = await nativeShell();
	let saved: string | undefined;
	const overlay = ui.shell.overlays.show(() => {
		const { root } = buildAdvisorConfig("native-prefs", "dark", {
			save: async (_scope, doc) => {
				saved = doc.instructions;
			},
			close: () => ui.shell.overlays.closeAll(),
		});
		return fullscreenMenuView("advisor-config", root);
	});
	const sf = ui.sf;
	const id = ui.node("prefs").id;
	ui.send({ ev: "action", sf, id, act: "page", value: "shared" });
	const editor = ui.node("editor");
	const len = String(editor.p.text).length;
	ui.send({ ev: "edit", sf, id: editor.id, len, from: 0, to: len, text: "New policy", cursor: 10 });
	ui.send({ ev: "action", sf, id: ui.node("button", "submit").id, act: "submit" });
	ui.send({ ev: "action", sf, id, act: "save" });
	await Promise.resolve();
	expect(saved).toBe("New policy");
	ui.send({ ev: "action", sf, id, act: "close" });
	expect(overlay.closed).toBe(true);
});

/** Let a settled save run its follow-ups. */
async function settle() {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** The advisor sheet in a native shell, its saves recorded as they start. */
async function openNative(save: (doc: WatchdogConfigDoc) => Promise<void> = async () => {}, caseName = "native-prefs") {
	const ui = await nativeShell();
	const saves: (string | undefined)[] = [];
	const overlay = ui.shell.overlays.show(() => {
		const { root } = buildAdvisorConfig(caseName, "dark", {
			save: async (_scope, doc) => {
				saves.push(doc.advisors[0]?.name);
				await save(doc);
			},
			close: () => ui.shell.overlays.closeAll(),
		});
		return fullscreenMenuView("advisor-config", root);
	});
	const prefs = ui.node("prefs").id;
	const act = (name: string, value?: string) =>
		ui.send({ ev: "action", sf: ui.sf, id: prefs, act: name, ...(value === undefined ? {} : { value }) });
	const change = (item: string, value: number | string | readonly string[] | null) =>
		ui.send({ ev: "change", sf: ui.sf, id: prefs, item, value });
	return {
		ui,
		overlay,
		saves,
		change,
		rename: (value: string) => change("name", value),
		act,
		close: () => act("close"),
		openRow: (item: string) => ui.send({ ev: "activate", sf: ui.sf, id: prefs, item }),
		typeShared: (text: string) => {
			act("page", "shared");
			const editor = ui.node("editor");
			const len = String(editor.p.text).length;
			ui.send({ ev: "edit", sf: ui.sf, id: editor.id, len, from: 0, to: len, text, cursor: text.length });
		},
		highlight: (item: string) => ui.send({ ev: "select", sf: ui.sf, id: ui.node("picker").id, item }),
		choose: async (item: string) => {
			ui.send({ ev: "activate", sf: ui.sf, id: ui.node("picker").id, item });
			await settle();
		},
		[Symbol.asyncDispose]: () => ui[Symbol.asyncDispose](),
	};
}

test("closing with unsaved changes asks: save writes them, discard drops them", async () => {
	await using saved = await openNative();
	saved.rename("Reviewer");
	saved.close();
	expect(saved.overlay.closed).toBe(false);
	await saved.choose("save");
	expect(saved.saves).toEqual(["Reviewer"]);
	expect(saved.overlay.closed).toBe(true);

	await using dropped = await openNative();
	dropped.rename("Reviewer");
	dropped.close();
	await dropped.choose("discard");
	expect(dropped.saves).toEqual([]);
	expect(dropped.overlay.closed).toBe(true);
});

test("a save that fails on close leaves the sheet open", async () => {
	await using sheet = await openNative(() => Promise.reject(new Error("disk full")));
	sheet.rename("Reviewer");
	sheet.close();
	await sheet.choose("save");
	expect(sheet.overlay.closed).toBe(false);
	sheet.close();
	await sheet.choose("discard");
	expect(sheet.overlay.closed).toBe(true);
});

test("the page takes no edits while the close prompt saves", async () => {
	const write = Promise.withResolvers<void>();
	await using sheet = await openNative(() => write.promise);
	const { ui } = sheet;
	const pages = () => JSON.stringify(ui.node("prefs").p.pages);
	sheet.rename("Reviewer");
	sheet.close();
	await sheet.choose("save");
	// The file is already written without this edit, and the sheet closes once the save ends.
	sheet.rename("Auditor");
	expect(pages()).toContain("Reviewer");
	expect(pages()).not.toContain("Auditor");
	expect(sheet.overlay.closed).toBe(false);
	write.resolve();
	await settle();
	expect(sheet.saves).toEqual(["Reviewer"]);
	expect(sheet.overlay.closed).toBe(true);
});

test("closing asks about changes made while Save & apply was running", async () => {
	for (const change of ["rename", "typeShared"] as const) {
		const write = Promise.withResolvers<void>();
		await using sheet = await openNative(() => write.promise);
		sheet.rename("Reviewer");
		sheet.act("save");
		sheet[change]("Auditor");
		write.resolve();
		await settle();
		sheet.close();
		expect(sheet.overlay.closed).toBe(false);
	}
});

test("closing over the thinking levels keeps the model just picked", async () => {
	let model: string | undefined;
	await using sheet = await openNative(async doc => {
		model = doc.advisors[1]?.model;
	});
	sheet.act("page", "advisor:1");
	sheet.openRow("model");
	await sheet.choose("anthropic/claude-sonnet-4-5");
	expect(sheet.ui.node("picker").p.title).toBe("Thinking level");
	sheet.close();
	expect(sheet.overlay.closed).toBe(false);
	await sheet.choose("save");
	expect(model).toBe("anthropic/claude-sonnet-4-5");
	expect(sheet.overlay.closed).toBe(true);
});

test("closing over the thinking levels keeps a configured level the list does not show", async () => {
	for (const page of ["advisor:0", "advisor:1", "advisor:2"]) {
		await using sheet = await openNative(undefined, "unlisted-levels");
		sheet.act("page", page);
		sheet.openRow("model");
		await sheet.choose("anthropic/claude-sonnet-4-5");
		expect(sheet.ui.node("picker").p.title).toBe("Thinking level");
		sheet.close();
		expect(sheet.overlay.closed).toBe(true);
	}
});

test("picking a configured model without thinking levels again is no change, another model is", async () => {
	for (const page of ["advisor:3", "advisor:4"]) {
		await using sheet = await openNative(undefined, "unlisted-levels");
		sheet.act("page", page);
		sheet.openRow("model");
		await sheet.choose("anthropic/claude-haiku");
		// The pick leaves the picker.
		expect(() => sheet.ui.node("picker"), page).toThrow("No picker");
		sheet.close();
		expect(sheet.overlay.closed, page).toBe(true);
	}

	let model: string | undefined;
	await using picked = await openNative(async doc => {
		model = doc.advisors[3]?.model;
	}, "unlisted-levels");
	picked.act("page", "advisor:3");
	picked.openRow("model");
	await picked.choose("ollama/llama-3.1-70b");
	picked.close();
	expect(picked.overlay.closed).toBe(false);
	await picked.choose("save");
	expect(model).toBe("ollama/llama-3.1-70b");
});

for (const [index, name, pick, levels] of [
	[0, "a role alias", "anthropic/claude-haiku", false],
	[1, "a fallback list", "anthropic/claude-haiku", false],
	[2, "a partial name", "anthropic/claude-haiku", false],
	[3, "a role alias, with thinking levels", "anthropic/claude-sonnet-4-5", true],
	[4, "a fallback list, with thinking levels", "anthropic/claude-sonnet-4-5", true],
] as const) {
	test(`picking the model it resolves to replaces ${name}`, async () => {
		let model: string | undefined;
		await using sheet = await openNative(async doc => {
			model = doc.advisors[index]?.model;
		}, "indirect-models");
		sheet.act("page", `advisor:${index}`);
		sheet.openRow("model");
		// The picker opens on the pick: the selector resolves to it.
		expect(sheet.ui.node("picker").p.selected).toBe(pick);
		await sheet.choose(pick);
		if (levels) expect(sheet.ui.node("picker").p.title).toBe("Thinking level");
		sheet.close();
		expect(sheet.overlay.closed).toBe(false);
		await sheet.choose("save");
		expect(model).toBe(pick);
		expect(sheet.overlay.closed).toBe(true);
	});
}

test("closing over a highlighted option does not pick it", async () => {
	for (const [row, item] of [
		["model", "anthropic/claude-haiku"],
		["reviewMode", "agent-end"],
		["syncBacklog", "strict"],
	] as const) {
		await using sheet = await openNative(undefined, "unlisted-levels");
		sheet.openRow(row);
		sheet.highlight(item);
		sheet.close();
		expect(sheet.overlay.closed).toBe(true);
	}

	// The configured model picked again, then another level only highlighted.
	await using level = await openNative(undefined, "unlisted-levels");
	level.openRow("model");
	await level.choose("anthropic/claude-sonnet-4-5");
	level.highlight("low");
	level.close();
	expect(level.overlay.closed).toBe(true);

	// A newly picked model counts, the level highlighted for it does not.
	let model: string | undefined;
	await using picked = await openNative(async doc => {
		model = doc.advisors[1]?.model;
	});
	picked.act("page", "advisor:1");
	picked.openRow("model");
	await picked.choose("anthropic/claude-sonnet-4-5");
	picked.highlight("low");
	picked.close();
	expect(picked.overlay.closed).toBe(false);
	await picked.choose("save");
	expect(model).toBe("anthropic/claude-sonnet-4-5");
});

test("leaving an editor without changing anything closes without asking", () => {
	const env = corpusEnvironment("dark");
	const enter = "\r";
	const esc = "\x1b";
	// The first advisor's rows, each with the key that leaves its editor by applying it.
	const editors = {
		name: [0, enter],
		reviewMode: [3, enter],
		reviewInterval: [4, enter],
		syncBacklog: [5, enter],
		tools: [7, esc],
		instructions: [8, "\x11"],
	} as const;
	for (const [editor, [row, apply]] of Object.entries(editors)) {
		let closed = 0;
		const { root } = buildAdvisorConfig("roster", "dark", { close: () => closed++ });
		const driven = { root, height: HEIGHT };
		const press = (...keys: string[]) => {
			for (const key of keys) sendInput(env, driven, key, 100);
		};
		const screen = () => Bun.stripANSI(paintNode(env, root, 100, HEIGHT).rows.join("\n"));
		press(enter);
		const detail = screen();
		press(...Array<string>(row).fill("\x1b[B"), enter);
		expect(screen(), editor).not.toBe(detail);
		press(apply);
		expect(screen(), editor).toBe(detail);
		press(esc, esc);
		expect(closed, editor).toBe(1);
	}
});

test("a page control set to the value it already has is no change", async () => {
	for (const [item, value] of [
		["name", "Architect"],
		["tools", ["lsp", "read"]],
		["reviewMode", "agent-end"],
		["reviewInterval", 3],
		["syncBacklog", null],
	] as const) {
		await using sheet = await openNative();
		sheet.change(item, value);
		sheet.close();
		expect(sheet.overlay.closed, item).toBe(true);
	}
});

test("closing during Save & apply waits for it and closes without asking", async () => {
	const write = Promise.withResolvers<void>();
	await using sheet = await openNative(() => write.promise);
	sheet.rename("Reviewer");
	sheet.act("save");
	sheet.close();
	expect(sheet.overlay.closed).toBe(false);
	// The question is not up yet: neither answer does anything.
	await sheet.choose("save");
	await sheet.choose("discard");
	expect(sheet.overlay.closed).toBe(false);
	write.resolve();
	await settle();
	expect(sheet.saves).toEqual(["Reviewer"]);
	expect(sheet.overlay.closed).toBe(true);
});

test("closing during Save & apply asks when the save fails", async () => {
	const first = Promise.withResolvers<void>();
	const results = [first.promise, Promise.resolve()];
	await using sheet = await openNative(() => results.shift()!);
	sheet.rename("Reviewer");
	sheet.act("save");
	sheet.close();
	// The question is not up until the save ends: its answers do nothing.
	await sheet.choose("discard");
	expect(sheet.overlay.closed).toBe(false);
	first.reject(new Error("disk full"));
	await settle();
	expect(sheet.overlay.closed).toBe(false);
	await sheet.choose("save");
	expect(sheet.saves).toEqual(["Reviewer", "Reviewer"]);
	expect(sheet.overlay.closed).toBe(true);
});

test("closing during Save & apply asks about an edit made since it started", async () => {
	const first = Promise.withResolvers<void>();
	const results = [first.promise, Promise.resolve()];
	await using sheet = await openNative(() => results.shift()!);
	sheet.rename("Reviewer");
	sheet.act("save");
	sheet.rename("Auditor");
	sheet.close();
	// The question is not up until the save ends: its answers do nothing.
	await sheet.choose("discard");
	expect(sheet.overlay.closed).toBe(false);
	first.resolve();
	await settle();
	expect(sheet.overlay.closed).toBe(false);
	expect(sheet.saves).toEqual(["Reviewer"]);
	await sheet.choose("save");
	expect(sheet.saves).toEqual(["Reviewer", "Auditor"]);
	expect(sheet.overlay.closed).toBe(true);
});

test("saves never overlap: a repeated save joins the running one, a later edit's save follows it", async () => {
	const writes = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let started = 0;
	await using sheet = await openNative(() => writes[started++]!.promise);
	sheet.rename("Reviewer");
	sheet.act("save");
	sheet.act("save");
	sheet.rename("Auditor");
	sheet.act("save");
	await settle();
	expect(sheet.saves).toEqual(["Reviewer"]);
	writes[0]!.resolve();
	await settle();
	expect(sheet.saves).toEqual(["Reviewer", "Auditor"]);
	sheet.close();
	expect(sheet.overlay.closed).toBe(false);
	writes[1]!.resolve();
	await settle();
	expect(sheet.saves).toHaveLength(2);
	expect(sheet.overlay.closed).toBe(true);
});

test("closing over instructions still being typed asks before dropping them", async () => {
	await using sheet = await openNative();
	sheet.typeShared("New policy");
	sheet.close();
	expect(sheet.overlay.closed).toBe(false);
	expect(sheet.ui.node("picker").p.title).toBe("Unsaved changes");
});

test("Esc on the terminal roster asks about unsaved changes; Esc again keeps editing", () => {
	const env = corpusEnvironment("dark");
	let closed = 0;
	const { root } = buildAdvisorConfig("roster", "dark", { close: () => closed++ });
	const driven = { root, height: HEIGHT };
	const press = (...keys: string[]) => {
		for (const key of keys) sendInput(env, driven, key, 100);
	};
	const screen = () => Bun.stripANSI(paintNode(env, root, 100, HEIGHT).rows.join("\n"));
	// The first advisor's second row turns it off.
	press("\r", "\x1b[B", "\r", "\x1b");
	press("\x1b");
	expect(screen()).toContain("Discard changes");
	press("\x1b");
	expect(screen()).not.toContain("Discard changes");
	expect(closed).toBe(0);
	press("\x1b", "\x1b[B", "\r");
	expect(closed).toBe(1);
});

test("an unavailable advisor model survives confirmation until a replacement is selected", async () => {
	await using temp = await TempDir.create("omp-advisor-picker-");
	const file = temp.join("WATCHDOG.yml");
	const selector = "missing-provider/missing-model:high";
	await Bun.write(file, `advisors:\n  - name: Reviewer\n    model: ${selector}\n`);
	const env = corpusEnvironment("dark");
	const saves: Promise<void>[] = [];
	const { root } = buildAdvisorConfig("unavailable-model", "dark", {
		save: (_scope, doc) => {
			const save = saveWatchdogConfigFile(file, doc);
			saves.push(save);
			return save;
		},
	});
	const driven = { root, height: HEIGHT };
	const width = 100;
	const screen = () => Bun.stripANSI(paintNode(env, root, width, HEIGHT).rows.join("\n"));
	const press = (...keys: string[]) => {
		for (const key of keys) sendInput(env, driven, key, width);
	};
	const up = "\x1b[A";
	const down = "\x1b[B";
	const enter = "\r";
	const esc = "\x1b";
	const warning = `Unavailable model: ${selector}`;

	press(enter, down, down);
	expect(screen()).toContain(warning);
	press(enter, enter);
	expect(screen()).toContain(warning);

	// Filtering by the exact selector is not a choice, even when only one model matches.
	press(..."anthropic/claude-sonnet-4-5");
	expect(screen()).toContain("Anthropic/claude-sonnet-4-5");
	press(enter);
	expect(screen()).toContain(warning);
	expect(screen()).not.toContain("unsaved");
	press(esc, esc, esc, up, up, enter);
	expect(saves).toHaveLength(1);
	await saves[0];
	expect((await loadWatchdogConfigFile(file)).advisors[0]?.model).toBe(selector);

	press(enter, down, down, enter, ..."sonnet", down, enter);
	expect(screen()).toContain("Thinking effort for anthropic/claude-sonnet-4-5");
	press(down, enter);
	expect(screen()).toContain("unsaved");
	press(esc, up, up, enter);
	expect(saves).toHaveLength(2);
	await saves[1];
	expect((await loadWatchdogConfigFile(file)).advisors[0]?.model).toMatch(/^anthropic\/claude-sonnet-4-5:[a-z]+$/);
});
