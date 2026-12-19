import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgTuiResizeScrollback } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createModeTerminal } from "./helpers/mode-terminal";
import { getTestModel } from "./helpers/model-fixtures";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

it("live resize settings take effect on the next terminal resize", async () => {
	initTheme();
	using dir = TempDir.createSync("omp-resize-scrollback-");
	const state = beginSettingsTest();
	await Settings.init({ inMemory: true, cwd: dir.path() });
	const auth = createInMemoryAuthStorage();
	const settings = Settings.isolated();
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model: getTestModel("anthropic"), systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager: SessionManager.create(dir.path(), dir.path()),
		settings,
		modelRegistry: new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" }),
	});
	const term = createModeTerminal({ columns: 100, rows: 24, settings });
	const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, term.frame);
	try {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const host = mode.shell.host!;
		expect(host.driver.replaysOnResize?.()).toBe(true);
		for (const [value, expected] of [
			["preserve", false],
			["rebuild", true],
		] as const) {
			cfgTuiResizeScrollback.set(settings, value);
			await Promise.resolve(); // Let the coalesced setting listener run.
			expect(host.driver.replaysOnResize?.()).toBe(expected);
		}

		const rebuilt = Promise.withResolvers<void>();
		const off = host.onFrame(frame => {
			if (frame.reset && !frame.alt && frame.columns === 80) rebuilt.resolve();
		});
		try {
			term.resize(80, 24);
			await rebuilt.promise;
		} finally {
			off();
		}
	} finally {
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await session.dispose();
		auth.close();
		restoreSettingsTestState(state);
	}
});
