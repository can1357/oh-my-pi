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

// `/mcp add <name>` starts the wizard on the Command step, where the transport picker has already been replaced.
// The dialog keeps its own focus there, so the terminal that drives it is the only honest way to see whether keys
// still arrive: a controller-level assertion that the `focus` option is absent would also reject `focus: true`,
// which the editor-area dialog treats as equivalent.
describe("/mcp add keeps taking keys after the transport picker is replaced", () => {
	let agentRoot: TempDir | undefined;
	let state: SettingsTestState | undefined;
	let testSession: TestSessionContext | undefined;
	let term: ModeTerminal | undefined;
	let mode: InteractiveMode | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		agentRoot = TempDir.createSync("omp-mcp-add-focus-");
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
		mode?.stop();
		await mode?.shell.stop();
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

	// The step's lead shows "e.g. npx", so the fixture text cannot be the whole of what is looked for: the input
	// line itself has to carry it, otherwise the assertion holds even when no key reaches the field.
	const commandLine = (): string | undefined => term!.screen().find(line => line.includes("> npx"));

	it("types into the Command field with an inline name", async () => {
		await mode!.handleMCPCommand("/mcp add example-mcp-name");
		await term!.settle();
		expect(mode!.editorAreaDialogOpen()).toBe(true);

		// Confirm the transport step, which is where the picker is replaced by the Command input.
		term!.press("enter");
		await term!.settle();

		term!.type("npx");
		await term!.settle();

		expect(commandLine()).toBeDefined();
	});

	it("keeps taking keys on the name step", async () => {
		await mode!.handleMCPCommand("/mcp add");
		await term!.settle();
		expect(mode!.editorAreaDialogOpen()).toBe(true);

		term!.type("example-mcp-name");
		await term!.settle();

		expect(screenText()).toContain("> example-mcp-name");
	});
});
