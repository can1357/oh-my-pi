import { afterEach, beforeAll, beforeEach } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "./mode-terminal";

export interface ModeHarness {
	dir: TempDir;
	session: AgentSession;
	mode: InteractiveMode;
	term: ModeTerminal;
}

/**
 * Registers hooks that give each test an `InteractiveMode` over a fresh persisted Claude session,
 * painting into a 120-column memory terminal. Git lookups are off so no async branch repaint races
 * the frames under test. Read the returned object's fields inside tests.
 */
export function useModeHarness(prefix: string, rows: number, overrides: Record<string, unknown> = {}): ModeHarness {
	const harness = {} as ModeHarness;
	let cleanup: (() => Promise<void>) | undefined;
	beforeAll(() => initTheme());
	beforeEach(async () => {
		resetSettingsForTest();
		harness.dir = TempDir.createSync(prefix);
		await Settings.init({
			inMemory: true,
			cwd: harness.dir.path(),
			overrides: { "git.enabled": false, ...overrides },
		});
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		harness.session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(harness.dir.path(), harness.dir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		harness.term = createModeTerminal({ columns: 120, rows });
		harness.mode = new InteractiveMode(
			harness.session,
			"test",
			() => {},
			undefined,
			undefined,
			undefined,
			harness.term.frame,
		);
		cleanup = async () => {
			harness.mode.stop();
			await harness.mode.shell.stop();
			harness.term.dispose();
			await harness.session.dispose();
			authStorage.close();
			harness.dir.removeSync();
		};
	});
	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		resetSettingsForTest();
	});
	return harness;
}
