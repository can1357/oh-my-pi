import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { toolSession } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const BROWSER_OVERRIDES = [
	"PI_BROWSER_RELAY",
	"PI_BROWSER_TERN",
	"PI_BROWSER_CMUX",
	"PI_BROWSER_WEBKIT",
	"PI_BROWSER_WEBKIT_PATH",
];

const RELAY_SKIPPED = 'relay skipped (subagent default); pass app: "relay" to drive the user\'s Chrome';

function openText(settings: Record<string, unknown>, taskDepth: number) {
	const session = toolSession(process.cwd(), {
		taskDepth,
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
	});
	const prelude = createBrowserPrelude(session);
	return async (name: string) => {
		const result = await prelude.invoke(
			{ action: "open", name },
			{ session, toolCallId: `browser-subagent-open-${crypto.randomUUID()}` },
		);
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};
}

afterAll(async () => {
	await releaseAllTabs({ kill: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser open result, read by the model that opened the tab", () => {
	// Inherited browser-selection overrides beat the settings these opens set (PI_BROWSER_TERN=1 opens Tern
	// even with browser.tern false), so clear them for these opens and restore them after.
	const saved = Object.fromEntries(BROWSER_OVERRIDES.map(key => [key, process.env[key]]));
	beforeEach(() => {
		for (const key of BROWSER_OVERRIDES) delete process.env[key];
	});
	afterEach(() => {
		for (const key of BROWSER_OVERRIDES) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it("tells a subagent which browser its open without app used and that the relay was skipped", async () => {
		const text = await openText({ "browser.relay": true }, 1)(`sub-${crypto.randomUUID()}`);
		expect(text).toContain("on omp's headless Chromium");
		expect(text).toContain(RELAY_SKIPPED);
	});

	it("adds no relay-skipped note to a parent's open, which uses the browser it names", async () => {
		const text = await openText({ "browser.relay": false }, 0)(`parent-${crypto.randomUUID()}`);
		expect(text).toContain("on omp's headless Chromium");
		expect(text).not.toContain("relay skipped");
	});

	it("says the relay was skipped only on a subagent's first open of a tab, not when it reuses the tab", async () => {
		const open = openText({ "browser.relay": true }, 1);
		const name = `sub-${crypto.randomUUID()}`;
		expect(await open(name)).toContain(RELAY_SKIPPED);
		const again = await open(name);
		expect(again).toContain("Reused tab");
		expect(again).not.toContain("relay skipped");
	});
});
