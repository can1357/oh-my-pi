import { afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";

let tempDir: TempDir;
let authStorage: AuthStorage;
let session: AgentSession;
let mode: InteractiveMode;
let term: ModeTerminal;

beforeAll(() => {
	initTheme();
});

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = TempDir.createSync("@pi-replaced-draft-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		settings: Settings.isolated(),
		modelRegistry,
	});
	term = createModeTerminal({ columns: 120, rows: 32 });
	mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, term.frame);
});

afterEach(async () => {
	mode?.stop();
	await mode?.shell.stop();
	term?.dispose();
	await session?.dispose();
	authStorage?.close();
	tempDir?.removeSync();
	resetSettingsForTest();
});

function reply(text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	};
}

it("opens a resumed replaced draft that already scrolled into terminal history with the expansion key", async () => {
	const manager = session.sessionManager;
	manager.appendMessage({ role: "user", content: "ship it?", timestamp: 1 });
	manager.appendReplacedDraft(reply("Draft body from history.", 2));
	manager.appendMessage(reply("Rewritten answer.", 3));
	for (let index = 0; index < 20; index++) manager.appendMessage(reply(`Filler paragraph ${index}.`, 100 + index));
	term.resize(120, 12);
	await mode.init({ suppressWelcomeIntro: true });
	void mode.getUserInput();
	await term.settle();
	await mode.renderInitialMessages();
	await term.waitFor(() => term.screen().join("\n").includes("Filler paragraph 19."));
	// The draft's folded row is in scrollback, not on screen.
	expect(term.scrollback().join("\n")).toContain("Draft replaced after review");
	expect(term.text()).not.toContain("Draft body from history.");

	mode.toolOutputExpanded = true;
	await term.waitFor(() => term.text().includes("Draft body from history."));
	expect(term.text().indexOf("Draft body from history.")).toBeLessThan(term.text().indexOf("Rewritten answer."));
});

it("redraws a folded draft already in terminal history as the reply once its rewrite never completes", async () => {
	term.resize(120, 12);
	await mode.init({ suppressWelcomeIntro: true });
	void mode.getUserInput();
	await term.settle();
	await mode.renderInitialMessages();
	const draft = mode.presentAssistant(reply("Draft that stands as the reply.", 2), { replacedDraft: true });
	draft.finalized.set(true);
	for (let index = 0; index < 20; index++) mode.presentAssistant(reply(`Filler paragraph ${index}.`, 100 + index));
	await term.waitFor(() => term.screen().join("\n").includes("Filler paragraph 19."));
	expect(term.scrollback().join("\n")).toContain("Draft replaced after review");

	draft.replacedDraft.set(false);
	await term.waitFor(() => term.text().includes("Draft that stands as the reply."));
	expect(term.text()).not.toContain("Draft replaced after review");
});
