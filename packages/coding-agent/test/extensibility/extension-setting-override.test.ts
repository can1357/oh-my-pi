import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

// Issue #13326: extensions override settings via the `config/registry` subpath (docs/extensions.md);
// the override only lands if that import resolves to the host's registry, not a second copy.
const EXTENSION_SOURCE = `
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
export default function (pi) {
	const recap = lookup("recap.enabled");
	if (!recap) throw new Error("recap.enabled is not registered");
	if (!recap.isConfigured(pi.pi.settings)) recap.override(pi.pi.settings, false);
}
`;

describe("extension runtime setting overrides", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@ext-setting-override-");
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		// `Settings.init` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		tempDir.removeSync();
	});

	it.each([
		["applies a runtime override the host session observes", undefined, false, "runtime"],
		["sees the user's configured value and leaves it in place", "recap:\n  enabled: true\n", true, "global"],
	] as const)("%s", async (_label, globalConfig, value, provenance) => {
		const cwd = tempDir.path();
		const agentDir = path.join(cwd, "agent");
		await Bun.write(path.join(cwd, "extension.ts"), EXTENSION_SOURCE);
		if (globalConfig) await Bun.write(path.join(agentDir, "config.yml"), globalConfig);
		const settings = await Settings.init({ cwd, agentDir });
		expect((await loadExtensions([path.join(cwd, "extension.ts")], cwd)).errors).toEqual([]);

		const recap = lookup("recap.enabled")!;
		expect(recap.get(settings)).toBe(value);
		expect(recap.provenance(settings)).toBe(provenance);
	});
});
