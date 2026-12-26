import { afterEach, beforeAll, beforeEach } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./mode-terminal";

export function interactiveFixture(prefix: string, dimensions?: { columns: number; rows: number }) {
	let dir: TempDir;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	beforeAll(() => {
		initTheme();
	});
	beforeEach(async () => {
		resetSettingsForTest();
		dir = TempDir.createSync(prefix);
		await Settings.init({ inMemory: true, cwd: dir.path() });
		auth = await AuthStorage.create(dir.join("testauth.db"));
		const modelRegistry = new ModelRegistry(auth);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			// Ghost words come from an n-gram model of the machine's prompt history (served by the user's daemon).
			settings: Settings.isolated({ "spelling.autocomplete": "off" }),
			modelRegistry,
		});
		start(dimensions);
	});
	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		auth?.close();
		dir?.removeSync();
		resetSettingsForTest();
	});
	function start(size = dimensions) {
		mode?.stop();
		term?.dispose();
		term = createModeTerminal(size ? { ...size, settings: session.settings } : undefined);
		mode = new InteractiveMode(
			session,
			"test",
			size ? () => {} : undefined,
			undefined,
			undefined,
			undefined,
			term.frame,
		);
	}
	return {
		get dir() {
			return dir;
		},
		get session() {
			return session;
		},
		get term() {
			return term;
		},
		get mode() {
			return mode;
		},
		start,
		useWelcomeFrame() {
			mode.stop();
			mode = new InteractiveMode(session, "test");
		},
	};
}

export const hindsightConfig = (overrides: Partial<HindsightConfig> = {}): HindsightConfig => ({
	hindsightApiUrl: "http://localhost:8888",
	hindsightApiToken: null,
	bankId: null,
	bankIdPrefix: "",
	scoping: "global",
	globalScope: false,
	bankMission: "",
	retainMission: null,
	autoRecall: true,
	autoRetain: true,
	retainMode: "full-session",
	retainEveryNTurns: 3,
	retainOverlapTurns: 2,
	retainContext: "omp",
	conversationTags: [],
	recallBudget: "mid",
	recallMaxTokens: 1024,
	recallTypes: ["world", "experience"],
	recallContextTurns: 1,
	recallMaxQueryChars: 800,
	recallPromptPreamble: "preamble",
	debug: false,
	requestTimeoutMs: 30_000,
	reflectTimeoutMs: 30_000,
	recallTimeoutMs: 30_000,
	retainTimeoutMs: 30_000,
	mentalModelsEnabled: false,
	mentalModelAutoSeed: false,
	mentalModelMaxRenderChars: 16_000,
	...overrides,
});
