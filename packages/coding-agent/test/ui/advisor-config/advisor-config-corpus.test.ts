/**
 * Corpus parity of the advisor-config overlay (`overlays/advisor-config`):
 * every case, both themes, replayed through keys, pointer reports, pastes,
 * native page events and the editor sheet's picker events.
 */
import { expect, test } from "bun:test";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadWatchdogConfigFile, saveWatchdogConfigFile } from "../../../src/advisor/config";
import { fullscreenMenuView } from "../../../src/modes/controllers/selector-views";
import { nativeShell } from "../../helpers/native-shell";
import { sendInput } from "../settings/harness";
import { buildAdvisorConfig } from "./fixture";

const HEIGHT = 40;

test("the session switch starts and stops advisors without changing a saved advisor", async () => {
	await using ui = await nativeShell();
	let enabled = true;
	const calls: boolean[] = [];
	const { root } = buildAdvisorConfig(
		"native-prefs",
		"dark",
		{},
		{
			sessionEnabled: () => enabled,
			setSessionEnabled: next => {
				enabled = next;
				calls.push(next);
				return next;
			},
		},
	);
	ui.shell.overlays.show(() => fullscreenMenuView("advisor-config", root));
	const id = ui.node("prefs").id;
	const row = (item: string) => {
		const sections = ui.tree(id).p.sections as {
			rows: { id: string; control: { k: string; on?: boolean } }[];
		}[];
		return sections.flatMap(section => section.rows).find(entry => entry.id === item);
	};
	expect(row("session")?.control).toEqual({ k: "switch", on: true });
	ui.send({ ev: "change", sf: ui.sf, id, item: "session", value: false });
	expect(calls).toEqual([false]);
	expect(row("session")?.control).toEqual({ k: "switch", on: false });
	ui.send({ ev: "change", sf: ui.sf, id, item: "session", value: false });
	expect(calls).toEqual([false]);
	expect(row("toggleEnabled")?.control).toEqual({ k: "switch", on: true });
	ui.send({ ev: "change", sf: ui.sf, id, item: "toggleEnabled", value: false });
	expect(row("toggleEnabled")?.control).toEqual({ k: "switch", on: false });
	expect(calls).toEqual([false]);
	ui.send({ ev: "change", sf: ui.sf, id, item: "session", value: true });
	expect(calls).toEqual([false, true]);
	expect(row("session")?.control).toEqual({ k: "switch", on: true });
	expect(row("toggleEnabled")?.control).toEqual({ k: "switch", on: false });
});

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
