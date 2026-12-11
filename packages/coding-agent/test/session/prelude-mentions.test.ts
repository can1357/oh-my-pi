import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgComputerEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

const model = buildModel({
	api: "openai-completions",
	provider: "a",
	id: "x",
	name: "X",
	baseUrl: "https://example.com",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
});
const computerPrelude: EvalPreludeDefinition = {
	name: "computer",
	documentation: "Drive the desktop.",
	javascript: "",
	python: "",
	exports: ["computer"],
};

let auth: AuthStorage;
let registry: ModelRegistry;
let cleanups: Array<() => Promise<void>>;

beforeEach(async () => {
	auth = await AuthStorage.create(":memory:");
	registry = new ModelRegistry(auth, "/nonexistent/prelude-mentions/models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
	vi.spyOn(registry, "getApiKey").mockResolvedValue("test-key");
	cleanups = [];
});

afterEach(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
	vi.restoreAllMocks();
	auth.close();
});

/** A session whose computer prelude follows `computer.enabled`, or never exists without eval. */
function createSession(replies: string[], { hasEval = true } = {}) {
	const settings = Settings.isolated({ "compaction.enabled": false });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: createMockModel({ responses: replies.map(text => ({ content: [text] })) }).stream,
	});
	const agentSession = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		modelRegistry: registry,
		settings,
		getEvalPreludes: () => (hasEval && cfgComputerEnabled.get(settings) ? [computerPrelude] : []),
	});
	cleanups.push(() => agentSession.dispose());
	const notices: [string, string][] = [];
	agentSession.subscribe(event => {
		if (event.type === "notice") notices.push([event.level, event.message]);
	});
	return { agent, agentSession, settings, notices };
}

const isPreludeNotice = (message: AgentMessage) =>
	message.role === "custom" && message.customType === "eval-prelude-notice";

describe("prelude mentions", () => {
	test("a user prompt mentioning help://eval/computer switches computer use on for the session", async () => {
		const { agent, agentSession, settings, notices } = createSession(["Hi", "Ignored", "Done"]);
		await agentSession.prompt("hi");
		await agentSession.prompt("open Finder via help://eval/computer", { synthetic: true });
		expect(cfgComputerEnabled.get(settings)).toBe(false);

		await agentSession.prompt("open Finder via help://eval/computer");
		expect(cfgComputerEnabled.get(settings)).toBe(true);
		expect(settings.getGlobalSettings()).toEqual({});
		expect(notices).toEqual([["info", "Computer use enabled for this session."]]);
		// The mention reaches the model as its docs URL, with the prelude announced in the same turn.
		const notice = agent.state.messages.find(isPreludeNotice);
		expect(notice?.role === "custom" && String(notice.content)).toContain("`computer`");
		expect(JSON.stringify(convertToLlm(agent.state.messages))).toContain("open Finder via help://eval/computer");
	});

	test("a session without eval leaves computer use off and says so", async () => {
		const { agentSession, settings, notices } = createSession(["Done"], { hasEval: false });
		await agentSession.prompt("open Finder via help://eval/computer");
		expect(cfgComputerEnabled.get(settings)).toBe(false);
		expect(notices).toEqual([["warning", "Computer use is unavailable in this session."]]);
	});
});
