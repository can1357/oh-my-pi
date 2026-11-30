import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { disableStartupChrome } from "./helpers/Ucodingagen27";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { initTheme } from "../src/ui/theme/service";
import { createTestSession, type TestSessionContext } from "./utilities";

const originalEnv = {
	agentDir: process.env.PI_CODING_AGENT_DIR,
	omp: process.env.OMP_PROFILE,
	pi: process.env.PI_PROFILE,
};

function restoreEnv(name: "OMP_PROFILE" | "PI_PROFILE", value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

describe("Ctrl+R over an editor-area dialog", () => {
	let agentRoot: TempDir;
	let testSession: TestSessionContext | undefined;
	let term: ModeTerminal;
	let mode: InteractiveMode;

	beforeEach(async () => {
		agentRoot = TempDir.createSync("@omp-history-dialog-");
		delete process.env.OMP_PROFILE;
		delete process.env.PI_PROFILE;
		setAgentDir(agentRoot.path());
		HistoryStorage.close();
		closeSessionIndex();
		resetSettingsForTest();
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
		mode.stop();
		term.dispose();
		await testSession?.cleanup();
		testSession = undefined;
		resetSettingsForTest();
		AgentStorage.close();
		HistoryStorage.close();
		closeSessionIndex();
		closeModelCache();
		if (originalEnv.agentDir) setAgentDir(originalEnv.agentDir);
		else {
			setAgentDir(`${getConfigRootDir()}/agent`);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		restoreEnv("OMP_PROFILE", originalEnv.omp);
		restoreEnv("PI_PROFILE", originalEnv.pi);
		agentRoot.removeSync();
	});

	it("opens the history search when no dialog holds the composer's place", async () => {
		expect(mode.editorAreaDialogOpen()).toBe(false);
		term.press("ctrl+r");
		await term.settle();
		expect(mode.editorAreaDialogOpen()).toBe(true);
	});

	it("leaves an extension input open and its promise settleable", async () => {
		const result = mode.showHookInput("Type something");
		await term.settle();
		expect(mode.editorAreaDialogOpen()).toBe(true);
		const before = term.screen();

		term.press("ctrl+r");
		await term.settle();
		expect(term.screen()).toEqual(before);

		term.type("hello");
		term.press("enter");
		expect(await result).toBe("hello");
		expect(mode.editorAreaDialogOpen()).toBe(false);
	});

	it("leaves a picker opened in the editor area open", async () => {
		mode.showThinkingSelector();
		await term.settle();
		expect(mode.editorAreaDialogOpen()).toBe(true);
		const before = term.screen();

		term.press("ctrl+r");
		await term.settle();
		expect(mode.editorAreaDialogOpen()).toBe(true);
		expect(term.screen()).toEqual(before);
	});
});
