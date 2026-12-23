import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	applyChatCompletionsReasoningParams,
	type OpenAICompletionsParams,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgDefaultThinkingLevel, cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	AUTO_THINKING,
	newSessionThinkingLevel,
	resolveProvisionalAutoLevel,
} from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

describe("AgentSession role model thinking behavior", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let sessionSettings: Settings;

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("pi-role-thinking-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("commandcode", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("openai-codex", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-role-thinking-");
	});
	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		await session?.dispose();
		tempDir.removeSync();
	});
	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	const sonnet45 = () => anthropic("claude-sonnet-4-5");
	const sonnet46 = () => anthropic("claude-sonnet-4-6");
	const selector = (model: Model) => `${model.provider}/${model.id}`;
	const classifier = () => vi.spyOn(autoThinkingClassifier, "classifyDifficulty");
	const thinkingEntries = () =>
		session.sessionManager.getEntries().filter(entry => entry.type === "thinking_level_change");

	function anthropic(id: string): Model {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
		return model;
	}

	function createSession(
		options: {
			model?: Model;
			thinking?: Effort;
			roles?: Record<string, string>;
			/** Session (and global default) start in auto thinking. */
			auto?: boolean;
			persistent?: boolean;
			streamFn?: StreamFn;
			tools?: AgentTool[];
		} = {},
	): AgentSession {
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: options.model ?? sonnet45(),
				systemPrompt: ["Test"],
				tools: options.tools ?? [],
				messages: [],
				thinkingLevel: options.thinking,
			},
			streamFn: options.streamFn,
		});
		sessionSettings = Settings.isolated({ "compaction.enabled": false });
		const roles = options.roles ?? {};
		for (const role in roles) sessionSettings.setModelRole(role, roles[role]);
		if (options.auto) cfgDefaultThinkingLevel.set(sessionSettings, AUTO_THINKING);
		session = new AgentSession({
			agent,
			sessionManager: options.persistent
				? SessionManager.create(tempDir.path(), tempDir.path())
				: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
			thinkingLevel: options.auto ? AUTO_THINKING : undefined,
		});
		return session;
	}

	/** Session on `model` with a stubbed agent loop, switched to auto thinking. */
	function autoSession(model = sonnet45()) {
		createSession({ model, thinking: Effort.High, roles: { default: selector(model) } });
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		session.setThinkingLevel(AUTO_THINKING);
		return { model, promptSpy };
	}

	/** Persistent auto-by-default session with a stubbed agent loop. */
	function persistentAutoSession() {
		const model = sonnet45();
		createSession({ model, thinking: resolveProvisionalAutoLevel(model), auto: true, persistent: true });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
	}

	/** Auto stays configured while `effective` drives the agent and `resolved` records the classification. */
	function expectAuto(effective: Effort | undefined, resolved: Effort | undefined) {
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(effective);
		expect(session.agent.state.thinkingLevel).toBe(effective);
		expect(session.autoResolvedThinkingLevel()).toBe(resolved);
	}

	/** Prompt whose classification stays pending while `during` runs, then resolves to `result`. */
	async function promptWhileClassifying(
		text: string,
		result: Effort,
		during: () => Promise<unknown>,
		onRelease?: (deps: autoThinkingClassifier.ClassifyDifficultyDeps) => void,
	) {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		classifier().mockImplementation(async (_input, deps) => {
			started.resolve();
			await release.promise;
			onRelease?.(deps);
			return result;
		});
		const prompt = session.prompt(text);
		await started.promise;
		await during();
		release.resolve();
		await prompt;
	}

	async function resume(): Promise<void> {
		session.sessionManager.appendMessage(createAssistantMessage("done"));
		const sessionFile = session.sessionFile;
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await session.sessionManager.flush();
		expect(await session.switchSession(sessionFile)).toBe(true);
	}

	it("re-applies explicit role thinking each time that role is selected", async () => {
		createSession({
			thinking: Effort.High,
			roles: { default: selector(sonnet45()), slow: `${selector(sonnet46())}:off` },
		});
		const cycle = () => session.cycleRoleModels(["default", "slow"]);

		expect(await cycle()).toMatchObject({ role: "slow", model: { id: "claude-sonnet-4-6" }, thinkingLevel: "off" });
		expect(session.thinkingLevel).toBe("off");
		session.setThinkingLevel(Effort.High);
		expect(await cycle()).toMatchObject({ role: "default", model: { id: "claude-sonnet-4-5" } });
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(await cycle()).toMatchObject({ role: "slow", thinkingLevel: "off" });
		expect(session.thinkingLevel).toBe("off");
	});

	it("activates auto thinking when cycling into a role whose value carries an explicit :auto suffix", async () => {
		createSession({
			thinking: Effort.High,
			roles: { default: selector(sonnet45()), smol: `${selector(sonnet46())}:auto` },
		});

		expect(await session.cycleRoleModels(["default", "smol"])).toMatchObject({
			role: "smol",
			model: { id: "claude-sonnet-4-6" },
		});
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("applies slow role thinking even when plan shares the same model", async () => {
		const opus = selector(anthropic("claude-opus-4-5"));
		createSession({
			thinking: Effort.Medium,
			roles: {
				default: selector(sonnet45()),
				smol: `${selector(sonnet46())}:low`,
				slow: `${opus}:high`,
				plan: `${opus}:off`,
			},
		});
		const cycle = () => session.cycleRoleModels(["slow", "default", "smol"]);

		expect(await cycle()).toMatchObject({ role: "smol", thinkingLevel: Effort.Low });
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(await cycle()).toMatchObject({
			role: "slow",
			model: { id: "claude-opus-4-5" },
			thinkingLevel: Effort.High,
		});
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it.each([
		// An unresolvable previous model keeps its explicit role thinking.
		{ role: "anthropic/nonexistent-model:off", suffix: ":off" },
		// Literal `:max`/`:auto` model ids are not effort suffixes and must not be inherited.
		{ role: "a:max", id: "a:max", available: true, suffix: "" },
		{ role: "a:max", id: "a:max", available: false, suffix: "" },
		{ role: "A:max", id: "a:max", available: true, suffix: "" },
		{ role: "A:auto", id: "a:auto", available: false, suffix: "" },
	])("persists the default role from $role (available=$available)", async ({ role, id, available, suffix }) => {
		createSession({ thinking: Effort.High, roles: { default: role } });
		if (id) {
			const literalModel = { ...sonnet45(), id };
			vi.spyOn(modelRegistry, "getAll").mockReturnValue([...modelRegistry.getAll("all"), literalModel]);
			if (available) {
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([...modelRegistry.getAvailable(), literalModel]);
			}
		}

		await session.setModel(sonnet46(), "default", { persist: true });

		expect(sessionSettings.getModelRole("default")).toBe(`${selector(sonnet46())}${suffix}`);
	});

	it.each([
		// sonnet-4-6 has no xhigh; budget-mode sonnet-4-5 tops out at xhigh.
		["claude-sonnet-4-6", Effort.XHigh, Effort.High],
		["claude-sonnet-4-5", Effort.Max, Effort.XHigh],
	])("clamps unsupported selections on %s (%s → %s)", (modelId, requested, expected) => {
		createSession({ model: anthropic(modelId) });
		session.setThinkingLevel(requested);

		expect(session.thinkingLevel).toBe(expected);
		expect(session.getAvailableThinkingLevels()).not.toContain(requested);
	});

	it("carries the session effort to an unknown model and offers auto before capability discovery", async () => {
		createSession({ thinking: Effort.High });
		const model = buildModel({
			id: "unlisted-reasoner",
			name: "Unlisted Reasoner",
			api: "openai-completions",
			provider: "custom-thinking",
			baseUrl: "https://custom.example/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		session.setThinkingLevel(Effort.High);

		await session.setModel(model);
		expect(model.thinking?.unverified).toBe(true);
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(session.agent.state.thinkingLevel).toBe(Effort.High);
		expect(session.getAvailableEffortSelectors()).toEqual(["off", AUTO_THINKING, ...STANDARD_EFFORTS]);

		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		classifier().mockResolvedValue(Effort.Medium);
		session.setThinkingLevel(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.High);
		await session.prompt("Implement a focused parser fix");
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Medium);
	});

	it("cycles through off and auto before returning to effort levels", () => {
		const model = sonnet45();
		const { agent } = createSession({ model, thinking: Effort.High });
		const provisional = resolveProvisionalAutoLevel(model);

		expect(session.cycleThinkingLevel()).toBe("off");
		expect(session.thinkingLevel).toBe("off");
		expect(agent.state.disableReasoning).toBe(true);
		expect(session.cycleThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(provisional);
		expect(agent.state.disableReasoning).toBe(false);
		expect(thinkingEntries().at(-1)).toMatchObject({ thinkingLevel: provisional, configured: AUTO_THINKING });
		// Re-selecting auto writes no new receipt.
		const receiptCount = thinkingEntries().length;
		session.setThinkingLevel(AUTO_THINKING);
		expect(thinkingEntries()).toHaveLength(receiptCount);
		expect(session.cycleThinkingLevel()).toBe(Effort.Minimal);
		expect(session.thinkingLevel).toBe(Effort.Minimal);
	});

	it("cycles through max as the final tier on a max-capable model", () => {
		createSession({ model: anthropic("claude-opus-4-7"), thinking: Effort.XHigh });

		expect(session.getAvailableThinkingLevels().at(-1)).toBe(Effort.Max);
		session.setThinkingLevel(Effort.XHigh);
		expect(session.cycleThinkingLevel()).toBe(Effort.Max);
		expect(session.thinkingLevel).toBe(Effort.Max);
		expect(session.cycleThinkingLevel()).toBe("off");
	});

	it("keeps an explicit persistent selection in settings and the transcript, not across unsupported models", async () => {
		const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
		createSession({ model: astra });
		session.setThinkingLevel(Effort.Max);
		expect(session.cycleThinkingLevel()).toBe(Effort.Persistent);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Persistent);
		expect(session.agent.state.disableReasoning).toBe(false);
		expect(session.cycleThinkingLevel()).toBe("off");
		session.setThinkingLevel(Effort.Persistent, true);
		expect(thinkingEntries().at(-1)).toMatchObject({
			configured: Effort.Persistent,
			thinkingLevel: Effort.Persistent,
		});
		const configured = cfgDefaultThinkingLevel.get(sessionSettings);
		expect(newSessionThinkingLevel(astra, undefined, configured)).toBe(Effort.Persistent);

		const target = sonnet46();
		await session.setModel(target);
		expect(session.getAvailableEffortSelectors()).not.toContain(Effort.Persistent);
		expect(session.agent.state.thinkingLevel).toBe(target.thinking?.defaultLevel);
		expect(session.agent.state.disableReasoning).toBe(false);
	});

	it("keeps auto configured while applying the classifier result as the effective level", async () => {
		const classifierSpy = classifier().mockResolvedValue(Effort.Medium);
		const { promptSpy } = autoSession();
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();

		await session.prompt("Implement a focused parser fix");

		expect(classifierSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expectAuto(Effort.Medium, Effort.Medium);
	});

	function templateSession(options: { hosted?: boolean; tools?: AgentTool[]; responses?: MockResponse[] } = {}) {
		const model = buildModel({
			id: options.hosted ? "Qwen/Qwen4-Max" : "qwen4-27b",
			name: "Qwen4",
			api: "openai-completions",
			provider: options.hosted ? "commandcode" : "llama.cpp",
			baseUrl: options.hosted ? "https://example.com/v1" : "http://127.0.0.1:8080/v1",
			promptCache: { short: 60 },
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 262_144,
			maxTokens: 32_768,
		});
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			responses: options.responses,
			handler: async () => ({ content: ["ok"] }),
		});
		const requests: OpenAICompletionsParams[] = [];
		createSession({
			model,
			auto: true,
			tools: options.tools,
			streamFn: (target, context, streamOptions) => {
				const params: OpenAICompletionsParams = { model: model.id, messages: [], stream: true };
				applyChatCompletionsReasoningParams(params, model, model.compat, streamOptions);
				requests.push(params);
				return mock.stream(target, context, streamOptions);
			},
		});
		return { model, requests };
	}

	it("keeps Auto effort in the opening chat template stable until the prefix changes", async () => {
		const { model, requests } = templateSession();
		const classify = classifier().mockResolvedValueOnce(Effort.High).mockResolvedValue(Effort.Low);

		await session.prompt("Implement a parser");
		await session.prompt("Rename the parser");
		expectAuto(Effort.High, Effort.High);
		expect(classify).toHaveBeenCalledTimes(1);

		session.notePrefixRewrite(model);
		await session.prompt("Rename the entry point");
		await session.prompt("ultrathink about the grammar");
		await session.prompt("Fix a typo");
		session.setThinkingLevel(Effort.High);
		await session.prompt("Update the examples");
		session.setThinkingLevel(AUTO_THINKING);
		classify.mockResolvedValueOnce(Effort.XHigh);
		await session.prompt("Redesign the parser");

		const expected = [Effort.High, Effort.High, Effort.Low, Effort.XHigh, Effort.Low, Effort.High, Effort.XHigh];
		expect(requests.map(request => request.reasoning_effort)).toEqual(expected);
		expect(requests.map(request => request.chat_template_kwargs?.reasoning_effort)).toEqual(expected);
	});

	it.each(["rejected", "undefined", "agent-started"])("pins the dispatched %s Auto fallback", async start => {
		const { requests } = templateSession();
		const classify = classifier().mockResolvedValue(Effort.Low);
		if (start === "agent-started") {
			await session.sendCustomMessage(
				{ customType: "irc:incoming", content: "ping", display: false },
				{ triggerTurn: true },
			);
			await session.waitForIdle();
		} else {
			if (start === "rejected") classify.mockRejectedValueOnce(new Error("classifier unavailable"));
			else classify.mockResolvedValueOnce(undefined);
			await session.prompt("Implement a parser");
		}

		await session.prompt("Rename the parser");

		const efforts = requests.map(request => request.chat_template_kwargs?.reasoning_effort);
		expect(efforts).toEqual([Effort.High, Effort.High]);
		expect(classify).toHaveBeenCalledTimes(start === "agent-started" ? 0 : 1);
	});

	it("does not pin a one-turn ultrathink override when the next classification fails", async () => {
		const { requests } = templateSession();
		classifier().mockRejectedValueOnce(new Error("classifier unavailable")).mockResolvedValue(Effort.Low);
		await session.prompt("ultrathink about the grammar");
		await session.prompt("Implement a parser");
		await session.prompt("Rename the parser");

		expect(requests.map(request => request.reasoning_effort)).toEqual([Effort.XHigh, Effort.High, Effort.High]);
	});

	it("reuses the prefix last dispatched after a tool rewrites it mid-turn", async () => {
		const tool: AgentTool = {
			name: "rewrite",
			label: "Rewrite",
			description: "Rewrite the prefix",
			parameters: { type: "object", properties: {} },
			async execute() {
				session.notePrefixRewrite(session.model);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const { requests } = templateSession({
			tools: [tool],
			responses: [{ content: [{ type: "toolCall", name: tool.name, arguments: {} }] }],
		});
		classifier().mockResolvedValueOnce(Effort.High).mockResolvedValue(Effort.Low);

		await session.prompt("Rewrite the prefix");
		await session.prompt("Continue");

		expect(requests.map(request => request.reasoning_effort)).toEqual([Effort.High, Effort.High, Effort.High]);
	});

	it.each([true, false])("refreshes the pin on dispatch and expires only hosted pins (hosted: %s)", async hosted => {
		const { requests } = templateSession({ hosted });
		cfgProvidersCacheRetention.set(sessionSettings, "short");
		classifier().mockResolvedValueOnce(Effort.High).mockResolvedValue(Effort.Low);
		const start = Date.now();
		for (const seconds of [0, 45, 90, 151]) {
			setSystemTime(new Date(start + seconds * 1000));
			await session.prompt(`Continue at ${seconds}`);
		}

		expect(requests.map(request => request.reasoning_effort)).toEqual([
			Effort.High,
			Effort.High,
			Effort.High,
			hosted ? Effort.Low : Effort.High,
		]);
	});

	it("still reclassifies consecutive prompts without template effort", async () => {
		const model = anthropic("claude-opus-4-7");
		const mock = createMockModel({ provider: model.provider, handler: async () => ({ content: ["ok"] }) });
		createSession({ model, auto: true, streamFn: mock.stream });
		classifier().mockResolvedValueOnce(Effort.High).mockResolvedValueOnce(Effort.Low);

		await session.prompt("Implement a parser");
		await session.prompt("Rename the parser");

		expectAuto(Effort.Low, Effort.Low);
	});

	it("does not record late classifier usage in a replacement session after abort", async () => {
		const { model } = autoSession();
		await promptWhileClassifying(
			"Classify this turn",
			Effort.Low,
			async () => {
				await session.abort();
				await session.newSession();
			},
			deps =>
				deps.onUsage?.({
					purpose: "auto-thinking",
					role: "smol",
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop",
					usage: createAssistantMessage("").usage,
				}),
		);

		expect(session.sessionManager.getEntries().some(entry => entry.type === "model_usage")).toBe(false);
	});

	it("drops a classification that finishes after another model is selected", async () => {
		autoSession(anthropic("claude-opus-4-7"));
		const picked = sonnet45();
		await promptWhileClassifying("Plan the storage migration", Effort.Max, () => session.setModel(picked));

		// The picked model keeps the level auto starts it on, as when classification fails.
		const fallback = resolveProvisionalAutoLevel(picked);
		expect(session.model?.id).toBe(picked.id);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(fallback);
		expect(session.agent.state.thinkingLevel).toBe(fallback);
	});

	it.each([
		["classifies a user-invoked /skill turn", "user" as const, Effort.Medium],
		["does not classify an agent-originated skill message", "agent" as const, undefined],
	])("%s under auto", async (_case, attribution, resolved) => {
		const classifierSpy = classifier().mockResolvedValue(Effort.Medium);
		autoSession();

		// A /skill:<name> invocation reaches the session as a custom message, not a `user` role.
		await session.promptCustomMessage({
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "Expanded SKILL.md body: implement the focused parser fix",
			display: attribution === "user",
			details: { name: "implement", path: "/skills/implement/SKILL.md" },
			attribution,
		});

		expect(classifierSpy).toHaveBeenCalledTimes(resolved ? 1 : 0);
		if (resolved) expect(classifierSpy.mock.calls[0]?.[0]?.request).toContain("implement the focused parser fix");
		expectAuto(resolved ?? resolveProvisionalAutoLevel(sonnet45()), resolved);
	});

	it("keeps auto active on resume (pending until the next turn reclassifies)", async () => {
		persistentAutoSession();
		classifier().mockResolvedValue(Effort.Medium);
		await session.prompt("Implement a focused parser fix");
		expect(session.isAutoThinking).toBe(true);
		expect(session.sessionManager.buildSessionContext().thinkingLevel).toBe(Effort.Medium);

		await resume();

		expect(session.isAutoThinking).toBe(true);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		// Not frozen to the last resolved level and not pre-seeded; the next user turn reclassifies.
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
	});

	it.each([
		{ pin: Effort.Low, afterAutoTurn: false },
		// Selector changes auto -> medium with the effort unchanged: it must still persist as a concrete pin.
		{ pin: Effort.Medium, afterAutoTurn: true },
	])("keeps concrete pin $pin on resume (after auto turn: $afterAutoTurn)", async ({ pin, afterAutoTurn }) => {
		persistentAutoSession();
		const classifierSpy = classifier().mockResolvedValue(Effort.Medium);
		if (afterAutoTurn) await session.prompt("Implement a focused parser fix");
		// The manual pin is session-only, so the global default stays auto.
		session.setThinkingLevel(pin, afterAutoTurn);
		expect(session.isAutoThinking).toBe(false);
		expect(cfgDefaultThinkingLevel.get(sessionSettings)).toBe(afterAutoTurn ? pin : AUTO_THINKING);
		await session.prompt("Pinned concrete turn");
		expect(classifierSpy).toHaveBeenCalledTimes(afterAutoTurn ? 1 : 0);

		await resume();

		expect(session.isAutoThinking).toBe(false);
		expect(session.configuredThinkingLevel()).toBe(pin);
		expect(session.thinkingLevel).toBe(pin);
	});

	it("falls back to a concrete auto level when classification fails", async () => {
		classifier().mockRejectedValue(new Error("classifier down"));
		const { model } = autoSession();
		const fallback = resolveProvisionalAutoLevel(model);
		await session.prompt("Investigate a regression");

		expectAuto(fallback, fallback);
		expect(thinkingEntries()).toHaveLength(1);
	});

	it("preserves the resolved auto level when a later classification fails", async () => {
		classifier().mockResolvedValueOnce(Effort.Low).mockRejectedValueOnce(new Error("classifier down"));
		autoSession();
		await session.prompt("Handle a straightforward update");
		const receiptCount = thinkingEntries().length;
		await session.prompt("Investigate another update");

		expectAuto(Effort.Low, Effort.Low);
		expect(thinkingEntries()).toHaveLength(receiptCount);
	});

	it("skips classification for synthetic turns", async () => {
		const classifierSpy = classifier().mockResolvedValue(Effort.XHigh);
		const { model } = autoSession();
		await session.prompt("Synthetic maintenance turn", { synthetic: true });

		expect(classifierSpy).not.toHaveBeenCalled();
		expectAuto(resolveProvisionalAutoLevel(model), undefined);
	});

	it("settles auto on the running level when a run starts without a user turn", async () => {
		const model = sonnet45();
		const mock = createMockModel({ provider: "anthropic", handler: async () => ({ content: ["ack"] }) });
		createSession({ model, auto: true, streamFn: mock.stream });
		const classifierSpy = classifier().mockResolvedValue(Effort.Low);

		// An IRC wake runs the agent without a user turn; the composer must show the level it runs at.
		await session.sendCustomMessage(
			{ customType: "irc:incoming", content: "ping", display: false },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		const provisional = resolveProvisionalAutoLevel(model);
		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.agent.state.thinkingLevel).toBe(provisional);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it.each([
		// sonnet-4-5 has no max tier, so the ultrathink jump clamps to xhigh.
		["anthropic", "claude-sonnet-4-5", Effort.XHigh],
		["anthropic", "claude-opus-4-7", Effort.Max],
		["openai-codex", "gpt-6.3-astra", Effort.Max],
	] as const)("maps ultrathink prompts on %s/%s to %s", async (provider, modelId, expected) => {
		const classifierSpy = classifier().mockResolvedValue(Effort.Low);
		autoSession(getBundledModel(provider, modelId)!);
		await session.prompt("ultrathink through the unsafe refactor");

		expect(classifierSpy).not.toHaveBeenCalled();
		expectAuto(expected, expected);
	});

	it("keeps auto effectively off for non-reasoning models", async () => {
		const model = getBundledModel("openai", "gpt-4o-mini");
		if (!model) throw new Error("Expected bundled gpt-4o-mini model");
		createSession({ model, auto: true });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = classifier().mockResolvedValue(Effort.XHigh);
		expect(session.isAutoThinking).toBe(true);
		expect(session.thinkingLevel).toBeUndefined();

		await session.prompt("Implement a tiny change");

		expect(classifierSpy).not.toHaveBeenCalled();
		expectAuto(undefined, undefined);
	});

	it("ignores a stale recorded role and cycles from the active model", async () => {
		createSession({ thinking: Effort.High, roles: { default: selector(sonnet45()), slow: selector(sonnet46()) } });
		// A model_change for "slow" without switching models: the state another surface (/model) leaves behind.
		session.sessionManager.appendModelChange(selector(sonnet46()), "slow");
		expect(session.sessionManager.getLastModelChangeRole()).toBe("slow");

		// The recorded role's model no longer matches the active one, so the position falls back to model equality.
		const cycle = session.getRoleModelCycle(["default", "slow"]);
		expect(cycle?.models.map(entry => entry.role)).toEqual(["default", "slow"]);
		expect(cycle?.currentIndex).toBe(0);
		expect(await session.cycleRoleModels(["default", "slow"])).toMatchObject({
			role: "slow",
			model: { id: "claude-sonnet-4-6" },
		});
		expect(session.model?.id).toBe("claude-sonnet-4-6");
	});

	it("does not carry the previous session's auto-resolved level across /new (#13383)", async () => {
		classifier().mockResolvedValue(Effort.Medium);
		const { model } = autoSession();
		await session.prompt("Classify this turn");
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);

		await session.newSession();

		const provisional = resolveProvisionalAutoLevel(model);
		expectAuto(provisional, undefined);
		expect(thinkingEntries().at(-1)).toMatchObject({ thinkingLevel: provisional, configured: AUTO_THINKING });
	});
});
