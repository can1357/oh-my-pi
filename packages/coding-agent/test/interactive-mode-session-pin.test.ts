import { afterEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgComposerShape } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionPins from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createModeTerminal } from "./helpers/mode-terminal";

describe("InteractiveMode session pin indicator", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	/** An SDK session plus a mode on an in-memory terminal; `band` puts the composer in band shape. */
	async function pinnedMode(band: boolean) {
		initTheme();
		resetSettingsForTest();
		const dir = TempDir.createSync("omp-session-pin-");
		cleanups.push(() => dir.removeSync());
		await Settings.init({ inMemory: true, cwd: dir.path() });
		if (band) cfgComposerShape.set(settings, "band");
		const registry = new ModelRegistry(createInMemoryAuthStorage(), undefined, { cacheDbPath: ":memory:" });
		cleanups.push(() => registry.authStorage.close());
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({ "compaction.enabled": false, ...(band && { "composer.shape": "band" }) }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			cacheWarming: "off",
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		cleanups.push(() => session.dispose());
		const term = createModeTerminal({ columns: 80, rows: 24, settings });
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		cleanups.push(async () => {
			mode.stop();
			await mode.shell.stop();
			term.dispose();
		});
		return { session, mode, term, sessionId: session.sessionManager.getSessionId() };
	}

	it("keeps a direct pin change when a pins-file reload started earlier resolves later", async () => {
		const { mode, sessionId } = await pinnedMode(false);
		// The startup reload reads the pins file before `/pin` writes it, and resolves after.
		const staleRead = Promise.withResolvers<Set<string>>();
		vi.spyOn(sessionPins, "loadPinnedSessionIds").mockReturnValue(staleRead.promise);
		await mode.init();

		mode.applySessionPin(sessionId, true);
		staleRead.resolve(new Set());
		// The reload's continuation was queued on this promise first, so it has run once this await returns.
		await staleRead.promise;

		expect(mode.statusLine.facts().pinned).toBe(true);
	});

	it("renders the session pin indicator with theme accent in band mode trailer", async () => {
		const { session, mode, term, sessionId } = await pinnedMode(true);
		await session.sessionManager.setSessionName("CHROME: Audit Outreach Leads Status");
		await mode.init();

		mode.applySessionPin(sessionId, true);

		const title = `${currentTheme().symbols.symbol("icon.pin")} CHROME: Audit Outreach Leads Status`;
		await term.waitFor(screen => screen.some(row => row.trimEnd().endsWith(title)), 2000);
	});
});
