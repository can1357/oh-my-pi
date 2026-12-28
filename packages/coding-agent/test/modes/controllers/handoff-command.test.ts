import { afterEach, beforeAll, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../../src/ui/theme/service";
import { createModeTerminal } from "../../helpers/mode-terminal";

beforeAll(() => initTheme());
/** The started harness's teardown. A test that times out is abandoned mid-body, so afterEach runs it. */
let stopHarness: (() => Promise<void>) | undefined;
afterEach(async () => {
	const stop = stopHarness;
	stopHarness = undefined;
	try {
		await stop?.();
	} finally {
		resetSettingsForTest();
	}
});

/** The background run's working row in the empty status row. */
const IDLE_ROW = "Handing off in the background…";
/** The background run's HUD row beside a turn that holds the status row. */
const HUD_ROW = "Handing off in the background (";

/** An interactive session after one answered prompt: its next turn waits on `liveResponse`, a handoff summary on `handoffResponse`. */
async function startHarness() {
	const dir = TempDir.createSync("pi-background-handoff-");
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: dir.path() });
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const modelRegistry = new ModelRegistry(auth);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
	auth.keys.setRuntime(model.provider, "test-key");
	const liveStarted = Promise.withResolvers<void>();
	const liveResponse = Promise.withResolvers<MockResponse>();
	const handoffStarted = Promise.withResolvers<void>();
	const handoffResponse = Promise.withResolvers<MockResponse>();
	const live = createMockModel({
		responses: [
			{ content: ["Earlier reply"] },
			() => {
				liveStarted.resolve();
				return liveResponse.promise;
			},
		],
	});
	const side = createMockModel({
		handler: () => {
			handoffStarted.resolve();
			return handoffResponse.promise;
		},
	});
	const manager = SessionManager.inMemory(dir.path());
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: live.stream,
			getApiKey: () => "test-key",
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
		modelRegistry,
		sideStreamFn: side.stream,
	});
	const terminal = createModeTerminal({ columns: 120, rows: 36 });
	const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, terminal.frame);
	await session.prompt("Earlier request");
	await mode.init({ suppressWelcomeIntro: true });
	stopHarness = async () => {
		liveResponse.resolve({ content: ["Stopped test"] });
		handoffResponse.resolve({ content: ["## Goal\nStopped test"] });
		mode.stop();
		await mode.shell.stop();
		terminal.dispose();
		await session.dispose();
		auth.close();
		dir.removeSync();
	};
	void mode.getUserInput();
	const screen = () => terminal.screen().join("\n");
	return {
		session,
		manager,
		terminal,
		side,
		liveStarted,
		liveResponse,
		handoffStarted,
		handoffResponse,
		screen,
		/** Waits until the viewport shows every `text`. */
		shows: (...text: string[]) => terminal.waitFor(() => text.every(part => screen().includes(part))),
	};
}

it("runs /handoff from the live composer and keeps the reply on the compacted transcript", async () => {
	const h = await startHarness();
	const livePrompt = h.session.prompt("Keep working on the report");
	await h.liveStarted.promise;
	await h.shows("Working");

	h.terminal.type("/handoff keep report constraints");
	h.terminal.press("enter");
	await h.handoffStarted.promise;
	await h.shows(HUD_ROW, "Working");
	expect(JSON.stringify(h.side.calls[0]?.context.messages)).toContain("keep report constraints");

	h.handoffResponse.resolve({ content: ["## Goal\nPreserve the report constraints"] });
	h.liveResponse.resolve({ content: ["The report finished without interruption"] });
	await livePrompt;
	await h.shows("Handed off", "The report finished without interruption");
	expect(h.manager.getBranch().findLast(entry => entry.type === "compaction")).toMatchObject({ method: "handoff" });
});

it("shows an idle /handoff in the status row and steps beside a turn that starts", async () => {
	const h = await startHarness();
	h.terminal.type("/handoff");
	h.terminal.press("enter");
	await h.handoffStarted.promise;
	await h.shows(IDLE_ROW);

	const livePrompt = h.session.prompt("Keep working on the report");
	await h.liveStarted.promise;
	await h.shows("Working", HUD_ROW);
	expect(h.screen()).not.toContain(IDLE_ROW);

	h.liveResponse.resolve({ content: ["The report finished"] });
	await livePrompt;
	await h.shows(IDLE_ROW);
	expect(h.screen()).not.toContain(HUD_ROW);

	h.handoffResponse.resolve({ content: ["## Goal\nFinish the report"] });
	await h.shows("Handed off");
	expect(h.screen()).not.toContain("Handing off in the background");
});
