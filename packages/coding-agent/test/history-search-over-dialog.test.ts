import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { disableStartupChrome } from "./helpers/Ucodingagen27";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { initTheme } from "../src/ui/theme/service";
import { createTestSession, type TestSessionContext } from "./utilities";

describe("Ctrl+R over an editor-area dialog", () => {
	let agentRoot: TempDir | undefined;
	let state: SettingsTestState | undefined;
	let testSession: TestSessionContext | undefined;
	let term: ModeTerminal | undefined;
	let mode: InteractiveMode | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		agentRoot = TempDir.createSync("@omp-history-dialog-");
		delete process.env.OMP_PROFILE;
		delete process.env.PI_PROFILE;
		setAgentDir(agentRoot.path());
		HistoryStorage.close();
		closeSessionIndex();
		await initTheme();
		await Settings.init({ inMemory: true, cwd: agentRoot.path() });
		testSession = await createTestSession();
		disableStartupChrome(testSession.session.settings);
		term = createModeTerminal({ columns: 120, rows: 40 });
		mode = new InteractiveMode(testSession.session, "test", undefined, undefined, undefined, undefined, term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		await term.settle();
	});

	afterEach(async () => {
		await mode?.shell.stop();
		mode?.stop();
		term?.dispose();
		mode = undefined;
		term = undefined;
		await testSession?.cleanup();
		testSession = undefined;
		AgentStorage.close();
		HistoryStorage.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(state);
		__resetDirsFromEnvForTests();
		state = undefined;
		agentRoot?.removeSync();
		agentRoot = undefined;
	});

	const screenText = (): string => term!.screen().join("\n");

	it("opens the history search when no dialog holds the composer's place", async () => {
		expect(mode!.editorAreaDialogOpen()).toBe(false);
		term!.press("ctrl+r");
		await term!.settle();
		expect(screenText()).toContain("─ History ─");
	});

	it("leaves an extension input open and its promise settleable", async () => {
		const result = mode!.showHookInput("Type something");
		await term!.settle();
		const before = term!.screen();

		term!.press("ctrl+r");
		await term!.settle();
		expect(term!.screen()).toEqual(before);
		expect(screenText()).not.toContain("─ History ─");

		term!.type("hello");
		term!.press("enter");
		expect(await result).toBe("hello");
		expect(mode!.editorAreaDialogOpen()).toBe(false);
	});

	it("leaves an extension select open and its promise settleable", async () => {
		const result = mode!.showHookSelector("Pick one", ["alpha", "beta"]);
		await term!.settle();
		const before = term!.screen();

		term!.press("ctrl+r");
		await term!.settle();
		expect(term!.screen()).toEqual(before);
		expect(screenText()).not.toContain("─ History ─");

		term!.press("enter");
		expect(await result).toBe("alpha");
		expect(mode!.editorAreaDialogOpen()).toBe(false);
	});

	it("leaves a picker opened in the editor area open", async () => {
		mode!.showThinkingSelector();
		await term!.settle();
		expect(mode!.editorAreaDialogOpen()).toBe(true);
		const before = term!.screen();

		term!.press("ctrl+r");
		await term!.settle();
		expect(mode!.editorAreaDialogOpen()).toBe(true);
		expect(term!.screen()).toEqual(before);
	});

	it("does not reopen the search from inside it", async () => {
		term!.press("ctrl+r");
		await term!.settle();
		term!.type("needle");
		await term!.settle();
		expect(screenText()).toContain("needle");
		term!.press("ctrl+r");
		await term!.settle();
		expect(screenText()).toContain("needle");
	});

	it("ignores the composer's own history-search hook (Vim / and ?) while a dialog is open", async () => {
		const result = mode!.showHookInput("Type something");
		await term!.settle();
		const before = term!.screen();

		mode!.composer.onHistorySearch?.();
		await term!.settle();
		expect(term!.screen()).toEqual(before);

		term!.type("ok");
		term!.press("enter");
		expect(await result).toBe("ok");
	});
});
