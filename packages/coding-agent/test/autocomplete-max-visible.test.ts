import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgAutocompleteMaxVisible } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

it("reads the autocomplete limit from config.yml", async () => {
	using dir = TempDir.createSync("@omp-autocomplete-settings-");
	const state = beginSettingsTest();
	try {
		await Bun.write(dir.join("agent", "config.yml"), "autocompleteMaxVisible: 15\n");
		const settings = await Settings.init({ cwd: dir.path(), agentDir: dir.join("agent") });
		expect(cfgAutocompleteMaxVisible.get(settings)).toBe(15);
	} finally {
		AgentStorage.close();
		restoreSettingsTestState(state);
	}
});
