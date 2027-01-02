import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { toolSession } from "../helpers/Ucodingagen5";

const ENV_KEYS = [
	"PI_BROWSER_RELAY",
	"PI_BROWSER_TERN",
	"PI_BROWSER_CMUX",
	"TERN_PANE_SOCKET",
	"TERN_PANE",
	"CMUX_SOCKET_PATH",
	// Inherited from an interactive omp when the tests run from its bash tool.
	"PI_TERMINAL_OWNER_PID",
] as const;

describe("browser relay guidance a parent model reads before delegating", () => {
	const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	beforeEach(() => {
		for (const key of ENV_KEYS) delete process.env[key];
	});
	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	const parentGuidance = (settings: Record<string, unknown>) =>
		createBrowserPrelude(toolSession(process.cwd(), { settings: Settings.isolated(settings), taskDepth: 0 }))
			.guidance ?? "";

	it("tells the parent model which app to pass a delegated browser subagent, with Tern configured", () => {
		process.env.TERN_PANE_SOCKET = "/tmp/tern.sock";
		process.env.TERN_PANE = "1";
		const relayBlock = parentGuidance({ "browser.relay": true }).split("# Browser Relay")[1] ?? "";
		expect(relayBlock).toMatch(/subagent[^\n]*app: "relay"/);
		expect(relayBlock).toContain('app: "tern"');
	});

	it("tells the parent model which app to pass a delegated browser subagent, with no Tern fallback", () => {
		const relayBlock = parentGuidance({ "browser.relay": true }).split("# Browser Relay")[1] ?? "";
		expect(relayBlock).toMatch(/subagent[^\n]*app: "relay"/);
		expect(relayBlock).not.toContain('app: "tern"');
	});

	it("leaves the relay block and its subagent app line out of a main session with the relay off", () => {
		const guidance = parentGuidance({ "browser.relay": false });
		expect(guidance).not.toContain("# Browser Relay");
		expect(guidance).not.toMatch(/subagent[^\n]*app: "relay"/);
	});
});
