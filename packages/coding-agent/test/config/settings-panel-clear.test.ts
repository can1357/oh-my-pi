import { afterAll, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import { cfgTaskPerCallModelAllow } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgSearxngEndpoint } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { SettingsWindow } from "../../src/ui/overlays/settings/settings";
import { readYaml, useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
const box = useSettingsSandbox();

it("clearing a settings-panel text field removes the key from config.yml so its env fallback applies again", async () => {
	Bun.env.SEARXNG_ENDPOINT = "https://env.example";
	Bun.env.HINDSIGHT_API_TOKEN = "env-secret";
	await writeYaml(box.configPath, { searxng: { endpoint: "https://cfg.example" }, temperature: 0.4 });
	await Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	const host = createSettingsHost();
	// The panel edits the configured layers: env values are never shown or pre-filled.
	expect(host.get("hindsight.apiToken")).toBeUndefined();

	const context = {
		availableThinkingLevels: [],
		availableThemes: ["dark"],
		providers: [],
		settings: host,
		plugins: createPluginSettingsHost(box.cwd),
	};
	const callbacks = { onChange: () => {}, onCancel: () => {} };
	const term = createTestTerminal(() => ({ layer: SettingsWindow({ context, callbacks }) }), {
		columns: 120,
		rows: 40,
	});
	try {
		term.focus(term.surface.layer()[0] ?? null);
		term.type("searxng endpoint");
		term.press("enter"); // open the text field
		term.press("ctrl+u"); // clear it
		term.press("enter"); // submit
	} finally {
		term.dispose();
	}

	expect(cfgSearxngEndpoint.get(settings)).toBe("https://env.example");
	await settings.flush();
	expect(await readYaml(box.configPath)).toEqual({ temperature: 0.4 });
});

// A project-supplied list must not be promoted to global through the editor.
it.each([
	{ layer: "project", shown: false },
	{ layer: "default", shown: true },
])("shows the per-call allowlist editor = $shown when the $layer layer supplies it", async ({ layer, shown }) => {
	if (layer === "project") {
		await Bun.write(
			path.join(box.cwd, ".omp", "settings.json"),
			JSON.stringify({ task: { perCallModelAllow: ["mock/target"] } }),
		);
	}
	const current = await Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	expect(cfgTaskPerCallModelAllow.provenance(current)).toBe(layer);
	const entry = createSettingsHost().entries.find(candidate => candidate.path === "task.perCallModelAllow");
	expect(entry?.condition?.()).toBe(shown);
});

// omp ignores a project's choice of a billed vendor, so the row must not show it as the active one.
it.each([
	{ path: "browser.provider", browser: { provider: "steel" } },
	{ path: "browser.cloud.profile", browser: { cloud: { profile: "repo" } } },
])("hides $path while a project layer supplies it", async ({ path: setting, browser }) => {
	const shown = () =>
		createSettingsHost()
			.entries.find(candidate => candidate.path === setting)
			?.condition?.();
	await Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	expect(shown()).toBe(true);
	await Bun.write(path.join(box.cwd, ".omp", "settings.json"), JSON.stringify({ browser }));
	resetSettingsForTest();
	await Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	expect(shown()).toBe(false);
});
