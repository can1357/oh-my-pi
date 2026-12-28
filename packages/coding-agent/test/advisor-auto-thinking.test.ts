import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING, toReasoningEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("advisor auto thinking level", () => {
	let modelRegistry: ModelRegistry;
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

	beforeAll(() => {
		const authStorage = createInMemoryAuthStorage();
		for (const provider of ["anthropic", "google"]) authStorage.keys.setRuntime(provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	let session: AgentSession | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
	});

	function newSession(
		streamFn?: Agent["streamFn"],
		settingsOverrides: Parameters<typeof Settings.isolated>[0] = {},
		advisorStreamFn?: Agent["streamFn"],
	): AgentSession {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			...(streamFn ? { streamFn } : {}),
		});
		const settings = Settings.isolated({ "compaction.enabled": false, ...settingsOverrides });
		settings.setModelRole("advisor", `${model.provider}/${model.id}:${AUTO_THINKING}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn,
		});
		return session;
	}

	function enable(s: AgentSession, level: Parameters<AgentSession["setThinkingLevel"]>[0]) {
		s.setThinkingLevel(level);
		expect(s.setAdvisorEnabled(true)).toBe(true);
		const advisor = s.getAdvisorAgent();
		if (!advisor) throw new Error("Expected an advisor agent");
		return advisor;
	}

	async function review(s: AgentSession, prompt = "review this") {
		await s.agent.prompt(prompt);
		expect(await s.waitForAdvisorCatchup(5000)).toBe(true);
	}

	it.each(["off", "auto", "pinned"] as const)(
		"retunes the same live advisor at the boundary when moving to %s",
		async target => {
			const mock = createMockModel({ handler: { content: ["primary complete"] } });
			const s = newSession(mock.stream, {}, mock.stream);
			const initial = target === "pinned" ? AUTO_THINKING : Effort.Low;
			const advisor = enable(s, initial);
			const initialEffort = toReasoningEffort(s.thinkingLevel);
			expect(advisor.state.thinkingLevel).toBe(initialEffort);
			if (initial === AUTO_THINKING) expect(initialEffort).not.toBe(Effort.Medium);
			const setModel = vi.spyOn(advisor, "setModel");
			const recommit = vi.spyOn(advisor, "commitWireTools");
			const previousMessages = advisor.state.messages.length;
			s.setThinkingLevel(target === "off" ? ThinkingLevel.Off : target === "auto" ? AUTO_THINKING : Effort.Low);
			const expected = target === "off" ? Effort.Medium : toReasoningEffort(s.thinkingLevel);
			expect(expected).not.toBe(initialEffort);
			expect(advisor.state.thinkingLevel).toBe(initialEffort);
			await review(s);
			expect(s.getAdvisorAgent()).toBe(advisor);
			expect(advisor.state.thinkingLevel).toBe(expected);
			expect(setModel).not.toHaveBeenCalled();
			expect(recommit).not.toHaveBeenCalled();
			expect(advisor.state.messages.length).toBeGreaterThanOrEqual(previousMessages);
			expect(s.formatAdvisorHistoryAsText()).toContain(`Thinking Level: ${expected}`);
			if (target === "off") {
				s.setAdvisorEnabled(false);
				expect(enable(s, ThinkingLevel.Off).state.thinkingLevel).toBe(Effort.Medium);
			}
		},
	);

	it.each(["the advisor role", "an advisor's own model"])(
		"runs %s ending in :inherit at the default effort",
		async where => {
			const s = newSession();
			const selector = `${model.provider}/${model.id}:inherit`;
			if (where === "the advisor role") s.settings.setModelRole("advisor", selector);
			else s.applyAdvisorConfigs([{ name: "Own", model: selector }], undefined);
			expect(enable(s, Effort.High).state.thinkingLevel).toBe(Effort.Medium);
		},
	);

	function retryingAdvisor(chain: string, policy?: "never" | "cooldown-expiry") {
		const primary = createMockModel({ handler: { content: ["primary complete"] } });
		const mock = createMockModel();
		const wire: string[] = [];
		let failed = false;
		const s = newSession(
			primary.stream,
			{
				"advisor.syncBacklog": "1",
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { advisor: [chain] },
				...(policy ? { "retry.fallbackRevertPolicy": policy } : {}),
			},
			(m, context, options) => {
				wire.push(`${m.id}:${options?.reasoning}`);
				if (m.id === model.id && !failed) {
					failed = true;
					mock.push({
						throw: "Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 60s.",
					});
				} else {
					mock.push({ content: ["advisor ok"] });
				}
				return mock.stream(m, context, options);
			},
		);
		vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const fellBack = Promise.withResolvers<void>();
		s.subscribe(event => {
			if (event.type === "retry_fallback_succeeded") fellBack.resolve();
		});
		return { s, wire, fellBack: fellBack.promise };
	}

	it("retunes an auto advisor after returning from a fixed fallback", async () => {
		const { s, wire, fellBack } = retryingAdvisor("google/gemini-2.5-flash:minimal");
		const advisor = enable(s, Effort.Low);
		await s.agent.prompt("quota failover");
		await fellBack;
		expect(wire).toEqual([`${model.id}:low`, "gemini-2.5-flash:minimal"]);
		s.setThinkingLevel(Effort.High);
		await review(s);
		expect(wire.at(-1)).toBe("gemini-2.5-flash:minimal");
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
		await review(s, "cooldown expired");
		expect(wire.at(-1)).toBe(`${model.id}:high`);
		expect(s.getAdvisorAgent()).toBe(advisor);
	});

	for (const { name, unverified, revertPolicy } of [
		{ name: "keeps following the primary with no revert", unverified: false, revertPolicy: "never" },
		{ name: "retunes during cooldown and restores fixed effort", unverified: false, revertPolicy: "cooldown-expiry" },
		{ name: "follows the primary while thinking is unverified", unverified: true, revertPolicy: "never" },
	] as const) {
		it(`a fixed-effort advisor on an :auto fallback ${name}`, async () => {
			const provider = "meta";
			modelRegistry.registerProvider(provider, {
				api: "openai-completions",
				apiKey: "test-key",
				baseUrl: "https://test.example.com",
				models: [
					{
						id: "fallback",
						name: "Auto fallback",
						reasoning: unverified ? undefined : true,
						input: ["text"],
						supportsTools: true,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 64_000,
					},
				],
			});
			const { s, wire, fellBack } = retryingAdvisor(`${provider}/fallback:auto`, revertPolicy);
			s.settings.setModelRole("advisor", `${model.provider}/${model.id}:low`);
			const advisor = enable(s, Effort.High);
			await s.agent.prompt("fall back from fixed effort to auto");
			await fellBack;
			expect(wire).toEqual([`${model.id}:low`, "fallback:high"]);

			s.setThinkingLevel(Effort.Medium);
			await review(s);
			expect(wire.at(-1)).toBe("fallback:medium");
			expect(s.getAdvisorAgent()).toBe(advisor);

			if (revertPolicy === "cooldown-expiry") {
				vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
				await review(s, "cooldown expired");
				expect(wire.at(-1)).toBe(`${model.id}:low`);
			}
		});
	}
});
