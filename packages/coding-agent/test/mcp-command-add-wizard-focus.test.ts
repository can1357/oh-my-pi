import { describe, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("/mcp add with an inline name", () => {
	const h = useModeHarness({
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true, "tui.screen": "inline" }) }),
	});

	it("accepts and submits a command after the transport list is removed", async () => {
		const { mode, term } = h;
		await mode.init({ suppressWelcomeIntro: true });
		term.paste("/mcp add example-mcp-name");
		term.press("enter");
		await term.waitFor(screen => screen.some(row => row.includes("Local command (stdio)")));

		term.press("enter");
		await term.waitFor(screen => screen.some(row => row.includes("The program omp starts for this server.")));
		term.type("fixture-mcp");
		term.press("enter");
		await term.waitFor(screen => screen.some(row => row.includes("Passed to fixture-mcp")));
	});
});
