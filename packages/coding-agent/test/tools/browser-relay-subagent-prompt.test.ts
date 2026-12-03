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

// The user-session block that precedes the relay block; it is the same whether or not the relay is on.
const SESSION_BLOCK = [
	"# Browser user sessions",
	"",
	"- Relay and CDP actions operate on real user sessions.",
	"- `target` borrows the user's own tab or Tern block: NEVER navigate it (`url`, `goto`) without authorization.",
	'- A prompt opening with `<chrome-tab target="…" url="…" title="…"/>` tags comes from omp\'s Chrome panel: each tag is a tab the user attached, and the line after it authorizes acting in it.',
	'  Do the request in that tab, not a new one: `browser.open({ name, app: "relay", target })` with the tag\'s `target` (its `url` when `target` is empty), navigating it as the request needs.',
	"  Open another tab only when the user asks for one.",
	"- Report a step as done only when the page did it. NEVER alter the page with scripts to make a step look done",
	"  (inserting controls, writing app state, revealing hidden elements); when a step cannot be done through the page, say so.",
	"  When the user asks you to change the page with a script, do it.",
].join("\n");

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
		createBrowserPrelude(toolSession(process.cwd(), { settings: Settings.isolated(settings), taskDepth: 0 })).guidance ?? "";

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

	it("reads the same as before for a main session with the relay off", () => {
		expect(parentGuidance({ "browser.relay": false })).toBe(SESSION_BLOCK);
	});
});
