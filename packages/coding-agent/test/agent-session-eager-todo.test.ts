import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as titleDriftClassifier from "@oh-my-pi/pi-coding-agent/session/title-drift-classifier";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const sharedDir = TempDir.createSync("pi-agent-session-eager-todo-shared-");
const authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
const previousNoTitle = Bun.env.PI_NO_TITLE;
afterAll(() => {
	if (previousNoTitle !== undefined) Bun.env.PI_NO_TITLE = previousNoTitle;
	authStorage.close();
	sharedDir.removeSync();
});

const bashTool: AgentTool = {
	name: "bash",
	label: "Bash",
	description: "Mock bash tool",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
};

function messageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

const todoInit = (item: string): MockResponse => ({
	content: [{ type: "toolCall", name: "todo", arguments: { op: "init", list: [{ phase: "Work", items: [item] }] } }],
});

const titleReply = (title: string) =>
	({ stopReason: "stop", content: [{ type: "text", text: `<title>${title}</title>` }] }) as never;

/** Stub the title model: each title answers one call in order, the last one every call after. */
function mockTitles(...titles: string[]) {
	const spy = vi.spyOn(ai, "completeSimple");
	if (titles.length > 0) spy.mockResolvedValue(titleReply(titles.at(-1)!));
	for (const title of titles.slice(0, -1)) spy.mockResolvedValueOnce(titleReply(title));
	return spy;
}

describe("AgentSession eager todo enforcement", () => {
	let session: AgentSession;
	let mock: MockModel;
	const observedCalls = () =>
		mock.calls.map(({ context, options }) => ({
			toolChoice: options?.toolChoice,
			roles: context.messages.map(message => message.role),
			texts: context.messages.map(messageText),
		}));

	async function createSession(
		settingsOverride: Record<string, unknown> = {},
		sessionOverride: Partial<AgentSessionConfig> = {},
		sessionModel = model,
	): Promise<void> {
		// The bundled model keeps real Anthropic tool-choice handling; the mock only scripts and records turns.
		mock = createMockModel({ handler: { content: ["done"] } });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": true,
			"todo.eager": "always",
			"todo.reminders": false,
			"title.refreshOnReplan": false,
			...settingsOverride,
		});
		const sessionManager = SessionManager.inMemory(sharedDir.path());
		const todoTool = new TodoTool({
			cwd: sharedDir.path(),
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings,
			// Mirrors sdk.ts wiring: TodoTool commits phases during execute (#6148 removed the message_end replay).
			setTodoPhases: phases => session?.setTodoPhases(phases),
		}) as unknown as AgentTool;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: sessionModel, systemPrompt: ["Test"], tools: [todoTool, bashTool], messages: [] },
			convertToLlm,
			getToolChoice: () => session?.nextToolChoiceDirective(),
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([todoTool, bashTool].map(tool => [tool.name, tool])),
			...sessionOverride,
		});
	}

	function waitForSessionName(expected: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const unsubscribe = session.sessionManager.onSessionNameChanged(() => {
			if (session.sessionManager.getSessionName() !== expected) return;
			unsubscribe();
			resolve();
		});
		return promise;
	}

	/** Run a prompt whose first turn inits todos; when `expectedTitle` is given, also wait for it to apply. */
	async function replan(expectedTitle?: string): Promise<void> {
		mock.push(todoInit("Replan parser diagnostics"));
		const titleApplied = expectedTitle ? waitForSessionName(expectedTitle) : undefined;
		await session.prompt("replan parser diagnostics");
		await titleApplied;
	}

	beforeEach(() => {
		delete Bun.env.PI_NO_TITLE;
	});

	afterEach(async () => {
		await session.dispose();
		vi.restoreAllMocks();
		setInteractiveHost(false);
	});

	it.each([
		["always", { type: "tool" as const, name: "todo" }],
		["preferred", undefined],
	])("todo.eager %s prepends a hidden reminder without repeating the prompt text", async (mode, toolChoice) => {
		await createSession({ "todo.eager": mode });
		await session.prompt("list all work trees");

		const calls = observedCalls();
		expect(calls).toEqual([
			{ toolChoice, roles: ["developer", "user"], texts: [expect.any(String), "list all work trees"] },
		]);
		expect(calls[0]?.texts[0]).not.toContain("list all work trees");
		expect(session.formatSessionAsText()).not.toContain("<user-request>");

		// Subsequent user messages go out bare.
		await session.prompt("actually skip that, just fix the typo");
		expect(observedCalls()[1]).toMatchObject({
			toolChoice: undefined,
			roles: [...calls[0]!.roles, "assistant", "user"],
		});
	});

	it("offers the todo reminder without requiring the first call on a model that cannot force tools", async () => {
		await createSession({}, {}, getBundledModel("anthropic", "claude-opus-5-5")!);
		await session.prompt("list all work trees");

		expect(observedCalls()).toEqual([
			{
				toolChoice: undefined,
				roles: ["developer", "user"],
				texts: [expect.stringContaining("Consider calling"), "list all work trees"],
			},
		]);
	});

	it("initializes todos once, then continues within the same user turn", async () => {
		await createSession();
		mock.push(todoInit("List all git worktrees"));

		await session.prompt("list all work trees");

		const calls = observedCalls();
		expect(calls.map(call => call.toolChoice)).toEqual([{ type: "tool", name: "todo" }, undefined]);
		expect(calls[1]?.roles.slice(-2)).toEqual(["assistant", "toolResult"]);
		expect(session.getTodoPhases()).toMatchObject([{ tasks: [{ content: "List all git worktrees" }] }]);
	});

	it.each([
		["the prompt ends with ?", "always", "list all work trees?", undefined],
		["the prompt ends with !", "always", "list all work trees!", undefined],
		["todo.eager preferred has no active todo tool", "preferred", "list all work trees", ["bash"]],
		["todo.eager always has no active todo tool", "always", "list all work trees", ["bash"]],
	])("skips eager todo enforcement silently when %s", async (_, mode, prompt, activeTools) => {
		await createSession({ "todo.eager": mode });
		if (activeTools) await session.setActiveToolsByName(activeTools);
		const warnSpy = vi.spyOn(logger, "warn");

		await session.prompt(prompt);

		expect(observedCalls()).toMatchObject([{ toolChoice: undefined, roles: ["user"], texts: [prompt] }]);
		expect(warnSpy.mock.calls.map(([message]) => message)).not.toContainEqual(expect.stringContaining("Eager todo"));
	});

	it("refreshes an auto title on todo init from recent context with the configured title prompt (#3734)", async () => {
		// Boring icons: the plain title would otherwise go on to a card request. No `autoTitle`: an SDK session
		// resuming an auto-titled transcript still refreshes that title.
		await createSession({ "title.refreshOnReplan": true, "title.icons": "boring" });
		vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(true);
		const customPrompt = "Generate kebab-case titles prefixed with `plan/`.";
		session.setTitleSystemPrompt(customPrompt);
		await session.setSessionName("Old auto title", "auto");
		const priorTurns: Message[] = [
			{ role: "user", content: "fix parser recovery", timestamp: Date.now() - 1 },
			{
				...createAssistantMessage("I found the parser recovery path."),
				content: [
					{ type: "thinking", thinking: "The recovery heuristic should drive the replan title." },
					{ type: "text", text: "I found the parser recovery path." },
				],
			},
		];
		for (const message of priorTurns) {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		}
		const titleModel = mockTitles("Parser recovery replan");

		await replan("Parser recovery replan");

		expect(titleModel).toHaveBeenCalledTimes(1);
		const [, request, options] = titleModel.mock.calls[0]!;
		const { messages, systemPrompt } = request as { messages: Array<{ content: string }>; systemPrompt: string[] };
		for (const text of [
			"fix parser recovery",
			"I found the parser recovery path.",
			"The recovery heuristic should drive the replan title.",
			"replan parser diagnostics",
		]) {
			expect(messages[0]?.content).toContain(text);
		}
		expect(systemPrompt[0]).toBe(customPrompt);
		expect(systemPrompt[1]).toContain("<title>");
		const userId = JSON.parse(String(options?.metadata?.user_id)) as { session_id: unknown };
		expect(userId.session_id).toEqual(expect.any(String));
		expect(userId.session_id).not.toBe(session.sessionId);
	});

	it("keeps a card title's icon and code when a replan refreshes it", async () => {
		// Tern indexes parked panes by the card; the title model names none, so the refresh must carry it over.
		await createSession({ "title.refreshOnReplan": true });
		vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(true);
		await session.setSessionName("🧪 FLAKY: Fix flaky park tests", "auto");
		mockTitles("Stabilize park test timing");

		await replan("🧪 FLAKY: Stabilize park test timing");
	});

	it.each([
		["still fits", false],
		["no judge answers", undefined],
	])("keeps a titled session's todo-init refresh when the judge finds it %s", async (_, verdict) => {
		// The replan refresh goes through the same drift judge as refreshAfterPrompts (#24292): a title that
		// still names the work keeps its goal instead of being replaced by the latest step.
		await createSession({ "title.refreshOnReplan": true, "title.icons": "boring" });
		vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(verdict);
		await session.setSessionName("Fix parser recovery", "auto");
		const titleModel = mockTitles("Replanned title");

		await replan();

		expect(titleModel).not.toHaveBeenCalled();
		expect(session.sessionManager.getSessionName()).toBe("Fix parser recovery");
	});

	it("cards a subagent's plain fitting title from its current text on a replan", async () => {
		// Subagents never fork a title, so a replan was the only place their plain title got a card; the
		// fitting verdict must still card it, from the current title, without regenerating.
		setInteractiveHost(true);
		await createSession({ "title.refreshOnReplan": true }, { agentKind: "sub" });
		vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(false);
		await session.setSessionName("Old auto title", "auto");
		const titleModel = mockTitles("🔍 PARSE");

		await replan("🔍 PARSE: Old auto title");

		expect(titleModel).toHaveBeenCalledTimes(1);
	});

	it("cards a main session's plain fitting title from its current text on a replan", async () => {
		// A plan-approval or imported plain title keeps its text on a fitting verdict but still gets its card.
		await createSession({ "title.refreshOnReplan": true });
		vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(false);
		await session.setSessionName("Fix parser recovery", "auto");
		const titleModel = mockTitles("🔍 PARSE");

		await replan("🔍 PARSE: Fix parser recovery");

		expect(titleModel).toHaveBeenCalledTimes(1);
	});

	it("asks the judge once per replanning prompt when refreshAfterPrompts is on", async () => {
		// The replan judgment consumes the prompt counter, so the run-end check does not re-judge the same turns.
		await createSession(
			{ "title.refreshOnReplan": true, "title.refreshAfterPrompts": 1, "title.icons": "boring" },
			{ autoTitle: true },
		);
		await session.setSessionName("Fix parser recovery", "auto");
		const driftSpy = vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(false);
		mockTitles();

		await replan();
		for (let i = 0; i < 40; i++) await Bun.sleep(5);

		expect(driftSpy).toHaveBeenCalledTimes(1);
	});

	it("refreshes and cards todo-init titles for a subagent focusable in an interactive host", async () => {
		// A live subagent selected from the Agent Hub shows its session name, so only headless hosts skip the
		// refresh (#5910). Subagents never fork a title, so the card comes from the replan.
		setInteractiveHost(true);
		await createSession({ "title.refreshOnReplan": true }, { agentKind: "sub" });
		vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(true);
		await session.setSessionName("Old auto title", "auto");
		const titleModel = mockTitles("Parser diagnostics replan", "🔍 PARSE");

		await replan("🔍 PARSE: Parser diagnostics replan");

		expect(titleModel).toHaveBeenCalledTimes(2);
	});

	it.each([
		["the current title is user-authored", { "title.refreshOnReplan": true }, {}, "user", false],
		// #5910: a headless subagent has no operator-visible title (isInteractiveHost() is false under bun test).
		["the session is a headless subagent", { "title.refreshOnReplan": true }, { agentKind: "sub" }, "auto", false],
		["title refresh on replan is disabled", {}, {}, "auto", false],
		["automatic titles are disabled", { "title.refreshOnReplan": true }, {}, "auto", true],
	] as const)("does not refresh todo-init titles when %s", async (_, settings, config, source, noTitle) => {
		if (noTitle) Bun.env.PI_NO_TITLE = "1";
		await createSession(settings, config);
		await session.setSessionName("Old title", source);
		const titleModel = mockTitles("Replanned title");

		await replan();

		expect(titleModel).not.toHaveBeenCalled();
		expect(session.sessionManager.getSessionName()).toBe("Old title");
	});

	it("names an untitled session on todo init when the host shows its title", async () => {
		// RPC and ACP clients display the session title without auto-titling from prompts.
		await createSession({ "title.refreshOnReplan": true }, { showsTitle: true });
		mockTitles("Replanned title");
		const titleApplied = waitForSessionName("Replanned title");

		await replan();

		await titleApplied;
		expect(session.sessionManager.getSessionName()).toBe("Replanned title");
	});

	it("does not name an untitled session on todo init when no host shows its title", async () => {
		// Print, eval and SDK main sessions: nothing displays their title.
		await createSession({ "title.refreshOnReplan": true });
		const titleModel = mockTitles("Replanned title");

		await replan();

		expect(titleModel).not.toHaveBeenCalled();
		expect(session.sessionManager.getSessionName()).toBeUndefined();
	});

	describe("title.refreshAfterPrompts", () => {
		async function autoTitled(settings: Record<string, unknown>, source: "auto" | "user" = "auto"): Promise<void> {
			await createSession({ "title.icons": "boring", ...settings }, { autoTitle: true });
			await session.setSessionName("Fix parser recovery", source);
		}

		it("asks the judge once enough non-low-signal prompts have counted, and regenerates a stale title", async () => {
			await autoTitled({ "title.refreshAfterPrompts": 2 });
			const driftSpy = vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(true);
			mockTitles("Ship release notes");

			await session.prompt("now draft the release notes for 2.0");
			await session.prompt("ok thanks");
			expect(driftSpy).not.toHaveBeenCalled();

			const titleApplied = waitForSessionName("Ship release notes");
			await session.prompt("publish the release notes to the changelog");
			await titleApplied;
			expect(driftSpy).toHaveBeenCalledTimes(1);
			const [, title, recent] = driftSpy.mock.calls[0]!;
			expect(title).toBe("Fix parser recovery");
			expect(recent).toContainEqual({ role: "user", text: "publish the release notes to the changelog" });
		});

		it.each([
			["still fits", false],
			["no judge answers", undefined],
		])("keeps the title when %s, and asks again only after as many prompts", async (_, verdict) => {
			await autoTitled({ "title.refreshAfterPrompts": 2 });
			const driftSpy = vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(verdict);
			const titleModel = mockTitles();

			await session.prompt("add a regression test for parser recovery");
			await session.prompt("run the parser tests");
			await session.prompt("fix the failing parser test");
			expect(driftSpy).toHaveBeenCalledTimes(1);
			await session.prompt("run the parser tests again");
			expect(driftSpy).toHaveBeenCalledTimes(2);
			expect(titleModel).not.toHaveBeenCalled();
			expect(session.sessionManager.getSessionName()).toBe("Fix parser recovery");
		});

		it.each([
			["is off by default", {}, "auto"],
			["never checks a user-set title", { "title.refreshAfterPrompts": 1 }, "user"],
		] as const)("%s", async (_, settings, source) => {
			await autoTitled(settings, source);
			const driftSpy = vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(true);

			for (let i = 0; i < 10; i++) await session.prompt(`release step ${i}: draft the notes`);
			expect(driftSpy).not.toHaveBeenCalled();
		});

		it("adds a missing card when the refresh regenerates the current plain title", async () => {
			await autoTitled({ "title.refreshAfterPrompts": 1, "title.icons": "emoji" });
			vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockResolvedValue(true);
			mockTitles("Fix parser recovery", "🧪 PARSER");

			const titleApplied = waitForSessionName("🧪 PARSER: Fix parser recovery");
			await session.prompt("keep fixing parser recovery");
			await titleApplied;
		});

		it("does not regenerate a title the user renames while the judge is deciding", async () => {
			await autoTitled({ "title.refreshAfterPrompts": 1 });
			const verdict = Promise.withResolvers<boolean | undefined>();
			vi.spyOn(titleDriftClassifier, "classifyTitleDrift").mockReturnValue(verdict.promise);
			const titleModel = mockTitles("Ship release notes");

			await session.prompt("now draft the release notes for 2.0");
			await session.setSessionName("Release notes", "user");
			verdict.resolve(true);
			// A full run after the verdict gives a regeneration started by it time to reach the title model.
			await session.prompt("publish the release notes to the changelog");

			expect(titleModel).not.toHaveBeenCalled();
			expect(session.sessionManager.getSessionName()).toBe("Release notes");
		});
	});
});
