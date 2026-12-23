import { expect, it, spyOn } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { commandUsage } from "@oh-my-pi/pi-coding-agent/utils/usage-counter";

const CWD = "/tmp/input-controller-command-frecency";

it("ranks slash-command ties by frecency, not count, without outranking an exact match", async () => {
	// `deploy` was used often long ago; `deploy-docs` rarely but recently.
	const load = spyOn(commandUsage, "load").mockResolvedValue();
	const get = spyOn(commandUsage, "get").mockImplementation(name => (name === "deploy" ? 20 : 2));
	const frecency = spyOn(commandUsage, "frecency").mockImplementation(name => (name === "deploy" ? 1 : 5));
	try {
		const session = {
			sessionManager: { getCwd: () => CWD, getSessionId: () => "frecency", getSessionFile: () => undefined },
			settings: Settings.isolated(),
		} as unknown as AgentSession;
		const ctx = {
			viewSession: session,
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			keybindings: KeybindingsManager.inMemory(),
		} as unknown as InteractiveModeContext;
		const provider = new InputController(ctx).createAutocompleteProvider(
			[{ name: "deploy" }, { name: "deploy-docs" }],
			CWD,
		);
		const values = async (text: string) =>
			(await provider.getSuggestions([text], 0, text.length))?.items.map(item => item.value);

		expect(await values("/dep")).toEqual(["deploy-docs", "deploy"]);
		expect(await values("/deploy")).toEqual(["deploy", "deploy-docs"]);
	} finally {
		load.mockRestore();
		get.mockRestore();
		frecency.mockRestore();
	}
});
