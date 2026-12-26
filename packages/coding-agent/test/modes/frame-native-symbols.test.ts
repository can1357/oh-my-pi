/**
 * Tern draws omp's icons with its own Nerd Font, so a natively rendered frame shows `nerd` symbols
 * whatever `symbolPreset` says. The prepainted frame goes native before settings load: startup
 * re-applying the setting must not undo that.
 */
import { afterEach, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { AppFrame } from "../../src/modes/interactive/frame";
import { initTheme, setSymbolPreset, setTerminalSymbolPreset } from "../../src/ui/theme/service";
import { nativeShell } from "../helpers/native-shell";

afterEach(async () => {
	await setTerminalSymbolPreset(undefined);
	await setSymbolPreset(undefined);
});

it("keeps Tern's nerd symbols when startup re-applies the symbolPreset setting", async () => {
	initTheme({ symbolPreset: "unicode" });
	const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
	await using _ui = await nativeShell(frame.shell, {
		start: driver => frame.start({ resizeScrollback: "rebuild", driver }),
	});
	// What `main` and the `symbolPreset` effect do once settings load.
	initTheme({ symbolPreset: "unicode" });
	await setSymbolPreset("unicode");
	expect(currentTheme().symbols.preset).toBe("nerd");
});
