import { beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("/mcp add <name> wizard", () => {
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true }) }),
	});

	beforeEach(() => h.mode.init({ suppressWelcomeIntro: true }));

	it("keeps taking keys after a step replaces its focused choice list", async () => {
		// A preset name opens on the transport choice, whose list takes focus.
		await h.mode.handleMCPCommand("/mcp add drawio");
		await h.term.waitFor(screen => screen.some(row => row.includes("How does omp reach it?")));

		h.term.press("down");
		h.term.press("enter");
		await h.term.waitFor(screen => screen.some(row => row.includes("Server URL")));
		h.term.type("https://mcp.example.com/mcp");
		await h.term.settle();

		expect(h.term.screen().join("\n")).toContain("> https://mcp.example.com/mcp");
	});
});
