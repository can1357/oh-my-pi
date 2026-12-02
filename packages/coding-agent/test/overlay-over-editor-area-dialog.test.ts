import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { jsx } from "@oh-my-pi/pi-tui";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { disableStartupChrome } from "./helpers/Ucodingagen27";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { createTestSession, type TestSessionContext } from "./utilities";

// An extension dialog that opens in the composer's place while an overlay covers it must not take
// the keys from that overlay: they used to answer the hidden dialog and leave the overlay stuck.
describe("an extension dialog opened under an overlay", () => {
	let agentRoot: TempDir | undefined;
	let state: SettingsTestState | undefined;
	let testSession: TestSessionContext | undefined;
	let term: ModeTerminal | undefined;
	let mode: InteractiveMode | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		agentRoot = TempDir.createSync("@omp-overlay-dialog-");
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

	/** Open BTW history (full size in the terminal) and wait until it holds the keys. */
	async function openBtwHistory(): Promise<void> {
		await mode!.handleBtwCommand("");
		await term!.waitFor(() => mode!.shell.overlays.open());
	}

	/**
	 * Press Esc and wait for the overlay to close: a lone ESC may wait for the terminal-report timeout
	 * before it decodes as the key, longer than `settle()` waits.
	 */
	async function escapeOverlay(): Promise<void> {
		term!.press("escape");
		await term!.waitFor(() => !mode!.shell.overlays.open());
	}

	it("leaves Esc to BTW history, then gives the keys to the confirm it covered", async () => {
		await openBtwHistory();
		const answer = mode!.showHookConfirm("Delete the build folder?", "rm -rf build");
		await term!.settle();

		await escapeOverlay();
		await term!.settle();
		expect(mode!.editorAreaDialogOpen()).toBe(true);
		expect(term!.screen().join("\n")).toContain("Delete the build folder?");
		term!.press("enter");
		expect(await answer).toBe(true);
	});

	it("lets typing reach an input's field once the BTW history over it closes", async () => {
		await openBtwHistory();
		const answer = mode!.showHookInput("Branch name");
		await term!.settle();

		await escapeOverlay();
		term!.type("fix-focus");
		term!.press("enter");
		expect(await answer).toBe("fix-focus");
	});

	it("gives the keys to a select that opened under /settings once settings closes", async () => {
		mode!.showSettingsSelector();
		await term!.waitFor(() => mode!.shell.overlays.open());
		const choice = mode!.showHookSelector("Pick one", ["alpha", "beta"]);
		await term!.settle();

		await escapeOverlay();
		term!.press("down");
		term!.press("enter");
		expect(await choice).toBe("beta");
	});

	it("still gives the keys at once to a dialog under an overlay that leaves the screen visible", async () => {
		const sheet = mode!.shell.overlays.show(() =>
			jsx("overlay", { anchor: "bottom", children: jsx("text", { text: "a bottom sheet" }) }),
		);
		const answer = mode!.showHookConfirm("Keep going?", "The sheet stays open");
		await term!.settle();
		term!.press("enter");
		expect(await answer).toBe(true);
		expect(sheet.closed).toBe(false);
		sheet.close();
	});

	it("shows a confirm that a full-screen custom view waits on above it, then gives the keys back", async () => {
		let asked: Promise<boolean | undefined> | undefined;
		let answer: boolean | undefined;
		const result = mode!.showHookCustom<boolean | undefined>(
			(_ui, _theme, _keybindings, done) => ({
				render: () => ["An extension's full-screen view"],
				handleInput: () => {
					// The first key asks; the next one, after the answer, closes the view with it.
					if (!asked) {
						asked = mode!.showHookConfirm("Apply the plan?", "The view waits for this answer");
						void asked.then(ok => {
							answer = ok;
						});
					} else if (answer !== undefined) {
						done(answer);
					}
				},
			}),
			{ overlay: true, fullscreen: true },
		);
		await term!.waitFor(screen => screen.join("\n").includes("An extension's full-screen view"));

		term!.press("a");
		await term!.waitFor(screen => screen.join("\n").includes("Apply the plan?"));
		term!.press("enter");
		expect(await asked).toBe(true);
		term!.press("q");
		expect(await result).toBe(true);
		expect(mode!.shell.overlays.open()).toBe(false);
	});
});
