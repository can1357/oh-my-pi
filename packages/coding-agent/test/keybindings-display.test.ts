import { expect, it } from "bun:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { keyText } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import { setKeyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";

it("formats the active binding for legacy extensions", () => {
	const previous = getKeybindings();
	setKeyHintPlatform("linux");
	try {
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "alt+e" }));
		expect(keyText("app.tools.expand")).toBe("Alt+E");
	} finally {
		setKeybindings(previous);
		setKeyHintPlatform(undefined);
	}
});
