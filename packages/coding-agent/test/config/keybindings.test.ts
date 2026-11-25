import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getDefaultPasteImageKeys,
	type Keybinding,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/app-keybindings";
import type { KeybindingsConfig } from "@oh-my-pi/pi-coding-agent/config/keybindings/config-file";
import { canonicalKeyId, type KeyId } from "@oh-my-pi/pi-coding-agent/config/keybindings/key-id";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { appFollowUpKeys, matchesAnyKey } from "@oh-my-pi/pi-coding-agent/config/keybindings/matchers";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import {
	__resetDirsFromEnvForTests,
	getAgentDir,
	getProfileRootDir,
	removeWithRetries,
	setProfile,
} from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

/** The key event a terminal sends for `raw`, as the pi-tui driver decodes it. */
function key(raw: string, kitty = false): KeyEvent {
	const event = decodeKey(raw, { kitty, backspaceIsCtrl: false });
	if (!event) throw new Error(`${JSON.stringify(raw)} decodes to no key`);
	return event;
}

const ctrl = (letter: string): KeyEvent => key(String.fromCharCode(letter.charCodeAt(0) & 31));
const inMemory = KeybindingsManager.inMemory;

function expectKeys(manager: KeybindingsManager, expected: Partial<Record<Keybinding, KeyId[]>>): void {
	for (const action in expected)
		expect(manager.keysFor(action as Keybinding)).toEqual(expected[action as Keybinding]!);
}

/** Whether each event matches `action`. */
const matchesEach = (manager: KeybindingsManager, action: Keybinding, ...events: KeyEvent[]) =>
	events.map(event => manager.matches(event, action));

describe("canonicalKeyId", () => {
	it("maps config chords onto the key event ids the driver decodes", () => {
		const cases: [string, string, string?, boolean?][] = [
			["shift+ctrl+p", "ctrl+shift+p", "\x1b[112;6u", true],
			["Super+Shift+Alt+K", "alt+shift+super+k"],
			["esc", "escape", "\x1b"],
			["return", "enter", "\r"],
			["ctrl+return", "ctrl+enter"],
			["PageUp", "pageUp", "\x1b[5~"],
			["A", "shift+a", "A"],
			["shift+?", "?", "?"],
			["ctrl++", "ctrl++"],
			["+", "+"],
		];
		for (const [spelling, id, raw, kitty] of cases) {
			expect(canonicalKeyId(spelling)).toBe(id);
			if (raw) expect(key(raw, kitty).id).toBe(id);
		}
	});
});

describe("KeybindingsManager", () => {
	it("does not evict other actions' defaults when a rebind reuses their key", () => {
		const keybindings = inMemory({ "tui.input.submit": ["enter", "ctrl+enter"], "tui.select.up": ["up", "ctrl+p"] });
		expectKeys(keybindings, {
			"tui.input.submit": ["enter", "ctrl+enter"],
			"tui.select.confirm": ["enter"],
			"tui.editor.cursorUp": ["up"],
		});
		expect(keybindings.matches(ctrl("p"), "tui.select.up")).toBe(true);
		expect(keybindings.matches(key("\x1b[A"), "tui.editor.cursorUp")).toBe(true);
	});

	it("reads chords case-insensitively and in any modifier order, listing them lowercased and deduplicated", () => {
		const keybindings = inMemory({ "app.plan.toggle": ["Alt+Shift+P" as KeyId, "alt+shift+p"] });
		expectKeys(keybindings, { "app.plan.toggle": ["alt+shift+p"], "app.model.cycleBackward": ["shift+ctrl+p"] });
		expect(keybindings.matches(key("\x1b[112;4u", true), "app.plan.toggle")).toBe(true);
		const cycle = matchesEach(keybindings, "app.model.cycleBackward", key("\x1b[112;6u", true), ctrl("p"));
		expect(cycle).toEqual([true, false]);
	});

	it("matches presses and repeats but never releases", () => {
		const events = ["\x1b[27u", "\x1b[27;1:2u", "\x1b[27;1:3u"].map(raw => key(raw, true));
		expect(matchesEach(inMemory(), "app.interrupt", ...events)).toEqual([true, true, false]);
	});

	it("reports direct user binding conflicts, ignoring unknown actions, without evicting defaults", () => {
		const keybindings = inMemory({
			"tui.input.submit": "ctrl+x",
			"tui.select.confirm": "ctrl+x",
			"unknown.action": "ctrl+x",
		});
		expect(keybindings.conflicts()).toEqual([
			{ key: "ctrl+x", keybindings: ["tui.input.submit", "tui.select.confirm"] },
		]);
		expect(keybindings.resolvedBindings()).not.toHaveProperty("unknown.action");
		expectKeys(keybindings, { "tui.editor.cursorLeft": ["left", "ctrl+b"] });
	});

	it("applies new user bindings on setUserBindings, unbinding an action set to an empty list", () => {
		const keybindings = inMemory();
		keybindings.setUserBindings({ "app.retry": "f6", "app.history.search": [] });
		expectKeys(keybindings, { "app.retry": ["f6"], "app.history.search": [] });
		expect(matchesEach(keybindings, "app.retry", key("\x1b[17~"), key("\x1b[15~"))).toEqual([true, false]);
		expect(keybindings.matches(ctrl("r"), "app.history.search")).toBe(false);
		expect(keybindings.resolvedBindings()["app.history.search"]).toEqual([]);
	});
});

describe("default keymap", () => {
	afterEach(() => setKeybindings(inMemory()));

	it("drops a default a user remap claims, except the Ctrl+L live toggle, explicit assignments and unknown actions", () => {
		expectKeys(inMemory({ "app.model.select": "ctrl+l" }), { "app.live.toggle": ["ctrl+l"] });
		expectKeys(inMemory({ "app.session.new": "shift+up" }), { "app.message.dequeue": ["alt+up"] });
		// #1903
		expectKeys(inMemory({ "unknown.action": "ctrl+q" }), { "app.message.followUp": ["ctrl+q", "ctrl+enter"] });
		expectKeys(inMemory({ "app.message.followUp": "ctrl+q" }), { "app.message.followUp": ["ctrl+q"] });
	});

	it("removes the Ctrl+Q follow-up default when a user remap already claims it (#1903)", () => {
		const manager = inMemory({ "app.plan.toggle": "ctrl+q" });
		setKeybindings(manager);
		expectKeys(manager, { "app.message.followUp": ["ctrl+enter"] });
		expect(manager.resolvedBindings()["app.message.followUp"]).toBe("ctrl+enter");
		expect(manager.matches(ctrl("q"), "app.message.followUp")).toBe(false);
		expect(matchesAnyKey(ctrl("q"), appFollowUpKeys())).toBe(false);
		expect(matchesAnyKey(key("\x1b[13;5u", true), appFollowUpKeys())).toBe(true);
	});

	it("falls back to Ctrl+Enter and Ctrl+Q for follow-up when the user unbinds it", () => {
		const manager = inMemory({ "app.message.followUp": [] });
		expect(appFollowUpKeys(manager)).toEqual(["ctrl+enter", "ctrl+q"]);
		expect(matchesAnyKey(ctrl("q"), appFollowUpKeys(manager))).toBe(true);
	});
	it("keeps the default Hub chord off Ctrl+S", () => {
		const manager = KeybindingsManager.inMemory();

		expect(manager.keysFor("app.agents.hub")).toEqual(["alt+a"]);
		expect(manager.keysFor("app.editor.stash")).toEqual(["ctrl+s"]);
		expect(manager.resolvedBindings()).not.toHaveProperty("app.session.observe");
	});

	it("preserves an explicit Hub Ctrl+S remap instead of silently binding stash over it", () => {
		const manager = KeybindingsManager.inMemory({ "app.agents.hub": "ctrl+s" });

		expect(manager.keysFor("app.agents.hub")).toEqual(["ctrl+s"]);
		expect(manager.keysFor("app.editor.stash")).toEqual([]);
		expect(manager.resolvedBindings()["app.editor.stash"]).toEqual([]);
	});

	it("keeps the editor stash despite a configured session-selector sort shortcut", () => {
		const manager = KeybindingsManager.inMemory({ "app.session.toggleSort": "ctrl+s" });

		expect(manager.keysFor("app.editor.stash")).toEqual(["ctrl+s"]);
		expect(manager.keysFor("app.session.toggleSort")).toEqual(["ctrl+s"]);
		expect(manager.resolvedBindings()["app.editor.stash"]).toBe("ctrl+s");
	});

	it("still gives an explicit Hub remap precedence when selector sort shares the chord", () => {
		const manager = KeybindingsManager.inMemory({
			"app.session.toggleSort": "ctrl+s",
			"app.agents.hub": "ctrl+s",
		});

		expect(manager.keysFor("app.editor.stash")).toEqual([]);
		expect(manager.keysFor("app.agents.hub")).toEqual(["ctrl+s"]);
	});

	it("registers Ctrl+V image paste per platform, with the terminal-safe and Command fallbacks", () => {
		expect(getDefaultPasteImageKeys("win32")).toEqual(["ctrl+v", "alt+v"]);
		expect(getDefaultPasteImageKeys("linux")).toEqual(["ctrl+v"]);
		expect(getDefaultPasteImageKeys("darwin")).toEqual(["ctrl+v", "super+v"]);
	});
});

async function writeKeybindingsYaml(agentDir: string, config: KeybindingsConfig): Promise<void> {
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(path.join(agentDir, "keybindings.yml"), YAML.stringify(config, null, 2));
}

describe("KeybindingsManager.create", () => {
	let tempDir: string;
	let defaultAgentDir: string;
	let profileAgentDir: string;
	const ymlExists = (dir: string) => Bun.file(path.join(dir, "keybindings.yml")).exists();

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-keybindings-"));
		defaultAgentDir = path.join(tempDir, "default", "agent");
		profileAgentDir = path.join(tempDir, "profiles", "work", "agent");
	});

	afterEach(async () => {
		setKeybindings(inMemory());
		await removeWithRetries(tempDir);
	});

	it("migrates commented legacy keybinding JSON to YAML and becomes the global keymap", async () => {
		const jsonPath = path.join(tempDir, "keybindings.json");
		// Legacy files may carry comments from hand-edited examples.
		await Bun.write(
			jsonPath,
			`{ // legacy
	"fork": "ctrl+f", "selectConfirm": "enter", "cursorUp": "ctrl+p", "selectModelTemporary": "alt+y",
	"app.clipboard.copyPrompt": ["alt+c", "ctrl+shift+c"] }`,
		);
		const manager = KeybindingsManager.create(tempDir);
		expect(getKeybindings()).toBe(manager);
		const migrated: Partial<Record<Keybinding, KeyId[]>> = {
			"tui.editor.cursorUp": ["ctrl+p"],
			"tui.select.confirm": ["enter"],
			"app.model.selectTemporary": ["alt+y"],
			"app.clipboard.copyPrompt": ["alt+c", "ctrl+shift+c"],
			"app.session.fork": ["ctrl+f"],
		};
		expectKeys(manager, migrated);
		const written = YAML.parse(await Bun.file(path.join(tempDir, "keybindings.yml")).text());
		// Written in keymap order, single keys unwrapped.
		expect(Object.entries(written as object)).toEqual(
			Object.entries(migrated).map(([action, keys]) => [action, keys.length === 1 ? keys[0] : keys]),
		);
		expect(await Bun.file(jsonPath).exists()).toBe(true);
	});

	it("merges both old observer names with explicit Hub chords regardless of YAML entry order", async () => {
		const configPath = path.join(tempDir, "keybindings.yml");
		await Bun.write(
			configPath,
			YAML.stringify({
				observeSessions: ["ctrl+o", "alt+o"],
				"app.session.observe": ["ctrl+s", "ctrl+o"],
				"app.agents.hub": ["ctrl+s", "alt+h"],
			}),
		);

		const manager = KeybindingsManager.create(tempDir);
		expect(manager.keysFor("app.agents.hub")).toEqual(["ctrl+s", "alt+h", "ctrl+o", "alt+o"]);
		expect(manager.keysFor("app.editor.stash")).toEqual([]);
		expect(YAML.parse(await Bun.file(configPath).text())).toEqual({
			"app.agents.hub": ["ctrl+s", "alt+h", "ctrl+o", "alt+o"],
		});
		expect(manager.resolvedBindings()).not.toHaveProperty("app.session.observe");
		expect(manager.resolvedBindings()).not.toHaveProperty("observeSessions");
	});

	it("migrates old observer JSON remaps without a new Hub entry", async () => {
		await Bun.write(
			path.join(tempDir, "keybindings.json"),
			JSON.stringify({ observeSessions: "ctrl+o", "app.session.observe": "ctrl+s" }),
		);

		const manager = KeybindingsManager.create(tempDir);
		expect(manager.keysFor("app.agents.hub")).toEqual(["alt+a", "ctrl+s", "ctrl+o"]);
		expect(manager.keysFor("app.editor.stash")).toEqual([]);
		expect(YAML.parse(await Bun.file(path.join(tempDir, "keybindings.yml")).text())).toEqual({
			"app.agents.hub": ["alt+a", "ctrl+s", "ctrl+o"],
		});
	});

	it("loads keybindings.yml directly and reloads it", async () => {
		await writeKeybindingsYaml(tempDir, { "app.session.fork": "ctrl+f" });
		const manager = KeybindingsManager.create(tempDir);
		expectKeys(manager, { "app.session.fork": ["ctrl+f"] });
		await writeKeybindingsYaml(tempDir, { "app.session.fork": "alt+f" });
		manager.reload();
		expectKeys(manager, { "app.session.fork": ["alt+f"] });
	});

	it("accepts keybindings.yaml without writing keybindings.yml", async () => {
		await Bun.write(path.join(tempDir, "keybindings.yaml"), YAML.stringify({ "app.plan.toggle": "alt+shift+p" }));
		expectKeys(KeybindingsManager.create(tempDir), { "app.plan.toggle": ["alt+shift+p"] });
		expect(await ymlExists(tempDir)).toBe(false);
	});

	it("keeps the default F5/Alt+R retry when the config file is malformed", async () => {
		await Bun.write(path.join(tempDir, "keybindings.yml"), "app.retry: [unterminated");
		expectKeys(KeybindingsManager.create(tempDir), { "app.retry": ["f5", "alt+r"] });
	});

	it("merges default user keybindings with profile overrides for a named profile (#4867)", async () => {
		await writeKeybindingsYaml(defaultAgentDir, { "app.session.fork": "ctrl+f", "app.session.new": "ctrl+n" });
		await writeKeybindingsYaml(profileAgentDir, { "app.session.fork": "alt+f", "app.clipboard.copyLine": "alt+l" });
		expectKeys(KeybindingsManager.create(profileAgentDir, { inheritedAgentDir: defaultAgentDir }), {
			"app.session.new": ["ctrl+n"],
			"app.session.fork": ["alt+f"],
			"app.clipboard.copyLine": ["alt+l"],
		});
	});

	it("inherits a legacy default config for a profile without its own file, never migrating it in place (#4867)", async () => {
		await fs.mkdir(defaultAgentDir, { recursive: true });
		await Bun.write(path.join(defaultAgentDir, "keybindings.json"), JSON.stringify({ "app.session.fork": "ctrl+f" }));
		const manager = KeybindingsManager.create(profileAgentDir, { inheritedAgentDir: defaultAgentDir });
		expectKeys(manager, { "app.session.fork": ["ctrl+f"] });
		expect(await ymlExists(defaultAgentDir)).toBe(false);
	});

	it("merges default user keybindings when create uses the active profile with no arguments (#4867)", async () => {
		const saved = ["PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"].map(
			name => [name, process.env[name]] as const,
		);
		try {
			process.env.PI_CONFIG_DIR = path.relative(os.homedir(), tempDir);
			__resetDirsFromEnvForTests();
			const activeProfile = path.join(getProfileRootDir("work"), "agent");
			await writeKeybindingsYaml(path.join(getProfileRootDir(undefined), "agent"), {
				"app.session.fork": "ctrl+f",
				"app.session.new": "ctrl+n",
			});
			await writeKeybindingsYaml(activeProfile, { "app.session.fork": "alt+f" });
			setProfile("work");
			expect(getAgentDir()).toBe(activeProfile);
			expectKeys(KeybindingsManager.create(), { "app.session.new": ["ctrl+n"], "app.session.fork": ["alt+f"] });
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			__resetDirsFromEnvForTests();
		}
	});
});
