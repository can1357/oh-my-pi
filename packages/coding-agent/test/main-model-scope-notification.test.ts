import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentState } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { ScopedModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { buildModelScopeNotification, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import { stopPendingStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { isInteractiveHost, setAgentDir, setInteractiveHost, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { disableStartupChrome } from "./helpers/Ucodingagen27";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { createTestSession, type TestSessionContext } from "./utilities";
import { initTheme } from "../src/ui/theme/service";

function scopedModel(id: string): ScopedModel {
	const base = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!base) throw new Error("expected bundled Anthropic model");
	return { model: { ...base, id }, explicitThinkingLevel: false };
}

function setSessionModel(session: TestSessionContext["session"], model: Model | undefined): void {
	const agentState: Partial<AgentState> = session.agent.state;
	agentState.model = model;
}

describe("buildModelScopeNotification", () => {
	it("does not emit startup model scope chrome while suppressed", () => {
		expect(buildModelScopeNotification([scopedModel("claude-sonnet-4-5")], true)).toBeNull();
	});
});

const NO_MODEL_WARNING = "No default model selected. Use /login.";
const FALLBACK_NOTICE = "Model claude-missing not found. Using anthropic/claude-3-5-haiku";

// The startup model fallback notice is computed before the first-run setup runs; the setup
// may select a model before the startup notices are shown (issue #8053).
describe("startup model fallback notice after first-run setup", () => {
	let tmp: TempDir;
	let settings: Settings;
	let testSession: TestSessionContext;
	let mode: InteractiveMode | undefined;
	let original: SettingsTestState;
	let savedInteractiveHost: boolean;

	beforeEach(async () => {
		original = beginSettingsTest();
		savedInteractiveHost = isInteractiveHost();
		tmp = TempDir.createSync("@omp-startup-warning-");
		setAgentDir(tmp.join("agent"));
		setProjectDir(tmp.path());
		initTheme();
		settings = await Settings.init({ inMemory: true, cwd: tmp.path() });
		disableStartupChrome(settings);
		testSession = await createTestSession({ inMemory: true });
		// The launch has no default model: sdk.ts starts its agent with an undefined initial model.
		setSessionModel(testSession.session, undefined);
	});

	afterEach(async () => {
		mode?.stop();
		mode = undefined;
		stopPendingStartupComposer();
		await testSession.cleanup();
		clearOmpExtensionCliRoots();
		restoreSettingsTestState(original);
		setInteractiveHost(savedInteractiveHost);
		// The startup opened process-wide agent, history, session-index and model databases under tmp.
		AgentStorage.close();
		// startup-composer.test.ts leaves the process-wide history database open on its deleted
		// directory, and closing that handle fails its checkpoint. close() has already dropped it.
		try {
			HistoryStorage.close();
		} catch (err) {
			// The stale handle left by startup-composer.test.ts; see above.
			if (err instanceof Error && err.message.includes("disk I/O error")) return;
			if ((err as { code?: string })?.code?.startsWith("SQLITE_IOERR")) return;
			throw err;
		}
		closeSessionIndex();
		closeModelCache();
		await tmp.remove();
	});

	async function startupWarnings(fallbackMessage: string, setupModelId?: string): Promise<string[]> {
		const interrupted = new Error("stop at the first prompt");
		const shown: string[] = [];
		const showWarning = InteractiveMode.prototype.showWarning;
		spyOn(InteractiveMode.prototype, "showWarning").mockImplementation(function (
			this: InteractiveMode,
			message,
			...rest
		) {
			shown.push(message);
			return showWarning.call(this, message, ...rest);
		});
		const renderInitialMessages = InteractiveMode.prototype.renderInitialMessages;
		spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function (
			this: InteractiveMode,
			options,
		) {
			// Stubbed setup step: runs before the startup notices are shown.
			if (setupModelId) {
				const model = scopedModel(setupModelId).model;
				// Sign-in stores a credential for the provider before the model it selects.
				this.session.modelRegistry.authStorage.keys.setRuntime(model.provider, "setup-test-key");
				await this.session.setModel(model, "default", { persist: false });
			}
			await renderInitialMessages.call(this, options);
		});
		spyOn(InteractiveMode.prototype, "getUserInput").mockImplementation(async function (this: InteractiveMode) {
			mode = this;
			throw interrupted;
		});
		spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		beginStartupComposer({
			driver: memoryTerminal({ columns: 80, rows: 24 }).options,
			version: "test",
			cache: false,
		});
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const authStorage = await AuthStorage.create(tmp.join("auth.db"));
		try {
			const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
			await expect(
				runRootCommand(parseArgs(rawArgs), rawArgs, {
					settings,
					discoverAuthStorage: async () => authStorage,
					createAgentSession: async options => {
						if (!options?.preloadedExtensions || !options.eventBus) throw new Error("Missing startup context");
						await options.sessionManager?.close();
						return {
							session: testSession.session,
							setToolUIContext: () => {},
							extensionsResult: options.preloadedExtensions,
							eventBus: options.eventBus,
							modelFallbackMessage: fallbackMessage,
						};
					},
				}),
			).rejects.toBe(interrupted);
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
			authStorage.close();
		}
		return shown;
	}

	it.each([
		["no model chosen", NO_MODEL_WARNING, undefined, undefined, true],
		["setup chose the first model", NO_MODEL_WARNING, undefined, "claude-sonnet-4-5", false],
		["fallback unchanged", FALLBACK_NOTICE, "claude-3-5-haiku", undefined, true],
		["setup replaced fallback", FALLBACK_NOTICE, "claude-3-5-haiku", "claude-sonnet-4-5", false],
	] as const)("shows only current notices: %s", async (_name, warning, initial, selected, visible) => {
		if (initial) setSessionModel(testSession.session, scopedModel(initial).model);
		expect((await startupWarnings(warning, selected)).includes(warning)).toBe(visible);
	});
});
