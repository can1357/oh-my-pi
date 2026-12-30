import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as codingAgentRoot from "@oh-my-pi/pi-coding-agent";
import * as autoThinkingSubpath from "@oh-my-pi/pi-coding-agent/auto-thinking";
import { classifyDifficulty } from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import type { AutoThinkingResolver } from "@oh-my-pi/pi-coding-agent/auto-thinking/resolver";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AbortError } from "@oh-my-pi/pi-utils/abortable";
import { mockResponsesWire, muse, openMockSession } from "./helpers/Ucodingagen10";
import {
	AUTO_THINKING,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	modelSupportsEffortCeiling,
	parseConfiguredThinkingLevel,
	parseEffort,
	parseThinkingLevel,
	resolveProvisionalAutoLevel,
	resolveTaskEffortLevel,
} from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { TinyMemoryLocalModelKey } from "@oh-my-pi/pi-coding-agent/tiny/models";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const sonnet = getBundledModel("anthropic", "claude-sonnet-4-6")!;
const MAX_LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const XHIGH_LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const request = "cut over the storage layer";

function ladder(efforts: Effort[], defaultLevel?: Effort, effortMap?: Partial<Record<Effort, string>>): Model {
	const id = `mock-${efforts.join("-")}`;
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "mock",
		baseUrl: "https://example.com",
		reasoning: true,
		thinking: { mode: "effort", efforts, defaultLevel, ...(effortMap ? { effortMap } : {}) },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	});
}

/** Devin models report reasoning but expose no `thinking.efforts` (issue #3356). */
const devinModel = {
	id: "glm-5-2",
	name: "GLM-5.2",
	api: "devin-agent",
	provider: "devin",
	baseUrl: "https://server.codeium.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model;

function createRegistry(models: Model[], keys: Record<string, string> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const registry = new ModelRegistry(authStorage, "/nonexistent/auto-thinking-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

/** Local judge fixture; `complete` answers `answer` and records the options/prompt it saw. */
function localFixture(judgeKey: TinyMemoryLocalModelKey, answer = "moderate", extraSettings = {}) {
	const seen: { prompt?: string; maxTokens?: number } = {};
	const completeSpy = vi.spyOn(tinyModelClient, "complete").mockImplementation(async (_modelKey, prompt, options) => {
		seen.prompt = prompt;
		seen.maxTokens = options?.maxTokens;
		return answer;
	});
	return {
		seen,
		completeSpy,
		deps: {
			settings: Settings.isolated({ modelRoles: { judge: `local/${judgeKey}` }, ...extraSettings }),
			registry: createRegistry([getBundledModel("local", judgeKey)!]),
			model: sonnet,
		},
	};
}

const usage = {
	input: 11,
	output: 2,
	cacheRead: 3,
	cacheWrite: 0,
	totalTokens: 16,
	cost: { input: 0.0011, output: 0.0004, cacheRead: 0.00003, cacheWrite: 0, total: 0.00153 },
};
const judgeResponse = (extra: Record<string, unknown>) =>
	({ api: sonnet.api, provider: sonnet.provider, model: sonnet.id, usage, ...extra }) as never;

function onlineFixture(targetModel: Model, answer: string, maxEffort: "xhigh" | "max" = "xhigh") {
	const settings = Settings.isolated({
		modelRoles: { judge: `${sonnet.provider}/${sonnet.id}` },
		"providers.autoThinkingMaxEffort": maxEffort,
	});
	const registry = createRegistry([sonnet], { [sonnet.provider]: "test-key" });
	const completeSimpleMock = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context) => {
		const response = judgeResponse({ stopReason: "stop", content: [{ type: "text", text: answer }] });
		return response;
	});
	return { deps: { settings, registry, model: targetModel }, completeSimpleMock };
}

describe("auto thinking classifier helpers", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("parses thinking selectors without widening provider-facing ones", () => {
		expect(parseConfiguredThinkingLevel(AUTO_THINKING)).toBe(AUTO_THINKING);
		expect(parseConfiguredThinkingLevel(Effort.High)).toBe(Effort.High);
		expect(parseConfiguredThinkingLevel("bogus")).toBeUndefined();
		expect(parseThinkingLevel(AUTO_THINKING)).toBeUndefined();
		expect(parseThinkingLevel(ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
		expect(parseEffort("max")).toBe(Effort.Max);
		expect(parseThinkingLevel("max")).toBe(ThinkingLevel.Max);
		expect(parseConfiguredThinkingLevel("max")).toBe(ThinkingLevel.Max);
		for (const selector of ["toString", "constructor", "__proto__"]) {
			expect(parseEffort(selector)).toBeUndefined();
			expect(parseThinkingLevel(selector)).toBeUndefined();
			expect(parseConfiguredThinkingLevel(selector)).toBeUndefined();
		}
	});

	it.each([
		["qwen3-1.7b", 1024],
		["qwen2.5-1.5b", 16],
	] as const)("sizes the local %s classifier budget", async (judgeKey, maxTokens) => {
		const fixture = localFixture(judgeKey);
		expect(await classifyDifficulty({ request: "rename a local helper" }, fixture.deps)).toBe(Effort.High);
		expect(fixture.seen.maxTokens).toBe(maxTokens);
	});

	it.each([
		["trivial", Effort.Low],
		["moderate", Effort.High],
		["hard", Effort.XHigh],
	] as const)("maps the local %s bucket to its stable effort boundary", async (answer, expected) => {
		const { deps } = localFixture("qwen3-1.7b", answer);
		expect(
			await classifyDifficulty({ request: "classify this task" }, { ...deps, model: ladder(XHIGH_LADDER) }),
		).toBe(expected);
	});

	it("keeps the local classifier capped at xhigh even when opted in to max", async () => {
		// The local backend only emits trivial/moderate/hard: on [minimal, max] the ceiling hides max, and
		// falling through to minimal would breach the Low floor, so nothing is eligible.
		const { deps } = localFixture("qwen3-1.7b", "hard", { "providers.autoThinkingMaxEffort": "max" });
		expect(
			await classifyDifficulty({ request }, { ...deps, model: ladder([Effort.Minimal, Effort.Max]) }),
		).toBeUndefined();
	});

	it("uses shared tiny-message preprocessing before local classification", async () => {
		const fixture = localFixture("qwen2.5-1.5b");
		await classifyDifficulty(
			{
				request:
					"\u001b[31minvestigate failure\u001b[0m 54783db3f0f17c74cae81976f0e825a909deb71e\n```\nnoisy code\n```",
			},
			fixture.deps,
		);
		expect(fixture.seen.prompt).toContain("investigate failure 54783db");
		expect(fixture.seen.prompt).not.toContain("54783db3f0f17c74cae81976f0e825a909deb71e");
		expect(fixture.seen.prompt).not.toContain("noisy code");
	});

	it("uses a reasoning-safe online classifier budget when the catalog disables reasoning", async () => {
		const classifierModel = { ...sonnet, reasoning: false };
		const completeSimpleMock = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text: "high" }] } as never);
		const effort = await classifyDifficulty(
			{ request: "add validation around the retry path" },
			{
				settings: Settings.isolated({ modelRoles: { judge: `${sonnet.provider}/${sonnet.id}` } }),
				registry: createRegistry([classifierModel], { [sonnet.provider]: "test-key" }),
				model: sonnet,
			},
		);
		const options = completeSimpleMock.mock.calls[0]?.[2];
		expect(effort).toBe(Effort.High);
		// Must exceed Anthropic's 1024-token minimum thinking budget so a proxy that downgrades the disabled
		// request to the lowest reasoning effort still satisfies `max_tokens > thinking.budget_tokens` (#8610).
		expect(options?.disableReasoning).toBe(true);
		expect(options?.maxTokens).toBe(4096);
	});

	it("classifies a delegated turn from its solution space alone, falling back to the request when blank", async () => {
		const fixture = onlineFixture(ladder(XHIGH_LADDER), "xhigh");
		// State rides the user message; the system prompt names the field in its instructions.
		const judgeState = (call: number) => JSON.stringify(fixture.completeSimpleMock.mock.calls[call]?.[1].messages);
		await classifyDifficulty(
			{ request: "update the retry handler", solutionSpace: " deadlock cause open, no repro " },
			fixture.deps,
		);
		await classifyDifficulty({ request: "update the retry handler", solutionSpace: "   " }, fixture.deps);
		expect(judgeState(0)).toContain("<solution_space>deadlock cause open, no repro</solution_space>");
		expect(judgeState(0)).not.toContain("update the retry handler");
		expect(judgeState(1)).toContain("update the retry handler");
		expect(judgeState(1)).not.toContain("<solution_space>");
	});

	it("reports usage for each response when a transient classifier failure is retried", async () => {
		const fixture = onlineFixture(ladder(MAX_LADDER), "high");
		fixture.completeSimpleMock.mockImplementationOnce(async (_model, _context) => {
			const response = judgeResponse({
				stopReason: "error",
				errorStatus: 500,
				errorMessage: "Internal Server Error",
				content: [],
			});
			return response;
		});
		const onUsage = vi.fn();
		await classifyDifficulty({ request: "refactor the scheduler" }, { ...fixture.deps, onUsage });
		expect(fixture.completeSimpleMock).toHaveBeenCalledTimes(2);
		expect(onUsage).toHaveBeenCalledTimes(2);
		expect(onUsage).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ role: "judge", stopReason: "error", errorMessage: "Internal Server Error" }),
		);
		expect(onUsage).toHaveBeenNthCalledWith(2, {
			purpose: "auto-thinking",
			role: "judge",
			api: sonnet.api,
			provider: sonnet.provider,
			model: sonnet.id,
			usage,
			stopReason: "stop",
			errorMessage: undefined,
		});
	});

	it.each([
		["an off-ladder tier", [Effort.Medium, Effort.High], "low", "xhigh"],
		// A `max` the question never offered fails classification rather than crossing the default ceiling.
		["max without opt-in", MAX_LADDER, "max", "xhigh"],
	] as const)("rejects judge answers naming %s", async (_name, efforts, answer, maxEffort) => {
		const fixture = onlineFixture(ladder([...efforts]), answer, maxEffort);
		await expect(classifyDifficulty({ request }, fixture.deps)).rejects.toThrow();
	});

	it.each([
		["opted-in max", MAX_LADDER, "max", Effort.Max],
		["max-only ladder when opted in", [Effort.Max], "max", Effort.Max],
		// `earliest()` is deliberately conservative: an echoed list resolves to the lowest-positioned label.
		["the first of several echoed labels", MAX_LADDER, "low, medium, high, xhigh, max", Effort.Low],
	] as const)("resolves %s", async (_name, efforts, answer, expected) => {
		const fixture = onlineFixture(ladder([...efforts]), answer, "max");
		expect(await classifyDifficulty({ request }, fixture.deps)).toBe(expected);
	});

	it("keeps the judge prompt free of tiers the sparse ladder does not offer", async () => {
		// Without `xhigh` on the ladder, `max` must still be decidable from its own rubric.
		const fixture = onlineFixture(ladder([Effort.Low, Effort.High, Effort.Max]), "max", "max");
		expect(await classifyDifficulty({ request }, fixture.deps)).toBe(Effort.Max);
		expect(JSON.stringify(fixture.completeSimpleMock.mock.calls[0]?.[1])).not.toContain("xhigh");
	});

	it.each([
		// `["max"]` has nothing at or below the default ceiling; the session keeps its current level.
		["no level on a max-only ladder", [Effort.Max], undefined],
		["the only tier under the ceiling", [Effort.High, Effort.Max], Effort.High],
		// The question never offers `minimal`, yet auto must land on the model's only tier.
		["a below-low ladder to its own tier", [Effort.Minimal], Effort.Minimal],
	] as const)("resolves %s without consulting a judge", async (_name, efforts, expected) => {
		const fixture = onlineFixture(ladder([...efforts]), "low");
		const keyless = { ...fixture.deps, registry: createRegistry([sonnet]) };
		expect(await classifyDifficulty({ request }, keyless)).toBe(expected);
		expect(fixture.completeSimpleMock).not.toHaveBeenCalled();
	});

	it("resolves provisional levels and clamps auto effort to model support, never below low", () => {
		expect(resolveProvisionalAutoLevel(ladder([Effort.Max]))).toBeUndefined();
		expect(resolveProvisionalAutoLevel(ladder(MAX_LADDER, Effort.Max))).toBe(Effort.XHigh);
		expect(clampAutoThinkingEffort(sonnet, Effort.XHigh)).toBe(Effort.High);
		expect(clampAutoThinkingEffort(sonnet, Effort.Minimal)).toBe(Effort.Low);
		expect(clampAutoThinkingEffort(ladder(XHIGH_LADDER), Effort.Max)).toBe(Effort.XHigh);
		// `auto` must not invent an effort for devin, or `requireSupportedEffort` throws in stream.ts.
		for (const effort of [Effort.Low, Effort.XHigh, Effort.Max]) {
			expect(clampAutoThinkingEffort(devinModel, effort)).toBeUndefined();
		}
		expect(resolveProvisionalAutoLevel(devinModel)).toBeUndefined();
	});

	it("maps effort ceilings through model aliases before stepping down", () => {
		const aliased = ladder([Effort.Low, Effort.High, Effort.Max], undefined, {
			[Effort.Medium]: Effort.High,
			[Effort.XHigh]: Effort.Max,
		});
		// On a low/high/max host, a medium or xhigh cap takes the model's alias tier, not low.
		expect(clampThinkingLevelToCeiling(aliased, Effort.Max, Effort.Medium)).toBe(Effort.High);
		expect(clampThinkingLevelToCeiling(aliased, Effort.Max, Effort.XHigh)).toBe(Effort.Max);
		expect(resolveTaskEffortLevel(aliased, "hi", Effort.Medium)).toBe(Effort.High);
		expect(modelSupportsEffortCeiling(aliased, Effort.Medium)).toBe(true);

		const highOnlyAliased = ladder([Effort.High], undefined, { [Effort.Medium]: Effort.High });
		expect(modelSupportsEffortCeiling(highOnlyAliased, Effort.Medium)).toBe(true);
		expect(modelSupportsEffortCeiling(ladder([Effort.High]), Effort.Medium)).toBe(false);
	});

	it("keeps persistent out of automatic and capped task efforts, even above max on the selector", () => {
		const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
		expect(resolveTaskEffortLevel(astra, "hi")).toBe(Effort.Max);
		expect(clampAutoThinkingEffort(astra, Effort.Max)).toBe(Effort.Max);
		expect(clampThinkingLevelToCeiling(astra, Effort.Persistent, Effort.Max)).toBe(Effort.Max);
		expect(clampThinkingLevelToCeiling(astra, Effort.Persistent, Effort.High)).toBe(Effort.High);
	});

	it("maps task effort selectors onto each model's supported thinking range", () => {
		// hi = model ceiling; lo = floor; med = lower-middle of the supported range.
		const xhigh = ladder(XHIGH_LADDER);
		expect(resolveTaskEffortLevel(xhigh, "hi")).toBe(Effort.XHigh);
		expect(resolveTaskEffortLevel(xhigh, "lo")).toBe(Effort.Low);
		expect(resolveTaskEffortLevel(xhigh, "med")).toBe(Effort.Medium);
		const sonnetEfforts = sonnet.thinking?.efforts ?? [];
		expect(resolveTaskEffortLevel(sonnet, "hi")).toBe(sonnetEfforts.at(-1));
		expect(resolveTaskEffortLevel(sonnet, "lo")).toBe(sonnetEfforts[0]);
		expect(() => resolveTaskEffortLevel(ladder([Effort.High]), "hi", Effort.Low)).toThrow(
			"mock/mock-high has no supported thinking effort at or below task.maxEffort=low",
		);
		// No controllable effort surface → undefined, so the spawn keeps its default selector.
		expect(resolveTaskEffortLevel(devinModel, "hi")).toBeUndefined();
		// No model at all → full canonical range.
		expect(resolveTaskEffortLevel(undefined, "lo")).toBe(Effort.Minimal);
		expect(resolveTaskEffortLevel(undefined, "hi")).toBe(Effort.Max);
	});

	it("keeps internal classifier functions off the package root and auto-thinking subpath", () => {
		expect("classifyDifficulty" in codingAgentRoot).toBe(false);
		expect("classifyDifficulty" in autoThinkingSubpath).toBe(false);
	});

	it("lets a session resolver override online judge instructions, criteria, and state per model while falling back to native when returning undefined", async () => {
		const targetA = ladder(XHIGH_LADDER);
		const targetB = ladder([Effort.Low, Effort.Medium, Effort.High]);
		const seenContexts: Array<{ modelId: string; inputKind: string; supportedLevels: readonly string[] }> = [];

		const resolver: AutoThinkingResolver = ctx => {
			seenContexts.push({
				modelId: ctx.model.id,
				inputKind: ctx.inputKind,
				supportedLevels: ctx.supportedLevels,
			});
			if (ctx.model.id !== targetA.id) return undefined;
			return {
				kind: "judge",
				state: { custom_request: ctx.input.request, policy: "prefer-high" },
				level: {
					instructions: "Bias toward high unless clearly mechanical.",
					criteria: {
						low: "Trivial mechanical edit only.",
						high: "Default for any non-trivial change.",
					},
				},
			};
		};

		const fixtureA = onlineFixture(targetA, "high");
		expect(
			await classifyDifficulty({ request: "adjust retry jitter" }, { ...fixtureA.deps, resolvers: [resolver] }),
		).toBe(Effort.High);
		const promptA = JSON.stringify(fixtureA.completeSimpleMock.mock.calls[0]?.[1]);
		expect(promptA).toContain("Bias toward high unless clearly mechanical.");
		expect(promptA).toContain("Default for any non-trivial change.");
		expect(promptA).toContain("prefer-high");
		expect(promptA).not.toContain("medium");
		expect(promptA).not.toContain("xhigh");

		fixtureA.completeSimpleMock.mockClear();
		const fixtureB = onlineFixture(targetB, "low");
		expect(
			await classifyDifficulty({ request: "rename local variable" }, { ...fixtureB.deps, resolvers: [resolver] }),
		).toBe(Effort.Low);
		const promptB = JSON.stringify(fixtureB.completeSimpleMock.mock.calls[0]?.[1]);
		expect(promptB).not.toContain("Bias toward high unless clearly mechanical.");
		expect(promptB).toContain("rename local variable");

		expect(seenContexts).toEqual([
			{ modelId: targetA.id, inputKind: "request", supportedLevels: ["low", "medium", "high", "xhigh"] },
			{ modelId: targetB.id, inputKind: "request", supportedLevels: ["low", "medium", "high"] },
		]);
	});

	it("filters overridden online criteria against model support and ceiling, and rejects empty intersections", async () => {
		const sparseModel = ladder([Effort.Low, Effort.High, Effort.Max]);
		const narrowToHigh: AutoThinkingResolver = () => ({
			kind: "judge",
			level: {
				criteria: {
					high: "Only valid tier under xhigh ceiling.",
					xhigh: "Not supported by sparseModel.",
					max: "Above xhigh ceiling.",
				},
			},
		});

		const fixture = onlineFixture(sparseModel, "low", "xhigh");
		expect(await classifyDifficulty({ request }, { ...fixture.deps, resolvers: [narrowToHigh] })).toBe(Effort.High);
		expect(fixture.completeSimpleMock).not.toHaveBeenCalled();

		const emptyIntersection: AutoThinkingResolver = () => ({
			kind: "judge",
			level: {
				criteria: {
					xhigh: "Not supported by sparseModel.",
					max: "Above xhigh ceiling.",
				},
			},
		});
		const keyless = { ...fixture.deps, registry: createRegistry([sonnet]), resolvers: [emptyIntersection] };
		await expect(classifyDifficulty({ request }, keyless)).rejects.toThrow(
			"auto-thinking: resolver produced no supported levels",
		);
	});

	it("keeps online singleton shortcuts from bypassing local bucket overrides and supports local customization", async () => {
		const target = ladder([Effort.Low, Effort.High, Effort.XHigh]);
		const divergentOverride: AutoThinkingResolver = () => ({
			kind: "judge",
			level: {
				criteria: {
					high: "Only online tier.",
				},
			},
			bucket: {
				criteria: {
					hard: "Only local bucket.",
				},
			},
		});

		const localShort = localFixture("qwen3-1.7b", "trivial");
		expect(
			await classifyDifficulty({ request }, { ...localShort.deps, model: target, resolvers: [divergentOverride] }),
		).toBe(Effort.XHigh);
		expect(localShort.completeSpy).not.toHaveBeenCalled();

		const onlineShort = onlineFixture(target, "low");
		expect(await classifyDifficulty({ request }, { ...onlineShort.deps, resolvers: [divergentOverride] })).toBe(
			Effort.High,
		);
		expect(onlineShort.completeSimpleMock).not.toHaveBeenCalled();

		const agreedOverride: AutoThinkingResolver = () => ({
			kind: "judge",
			level: { criteria: { high: "Online high." } },
			bucket: { criteria: { moderate: "Local high." } },
		});
		const keyless = { ...onlineShort.deps, registry: createRegistry([sonnet]), resolvers: [agreedOverride] };
		expect(await classifyDifficulty({ request }, keyless)).toBe(Effort.High);
		expect(onlineShort.completeSimpleMock).not.toHaveBeenCalled();

		const customLocal: AutoThinkingResolver = () => ({
			kind: "judge",
			state: { task: "custom-local-state" },
			bucket: {
				instructions: "Local model bias toward hard.",
				criteria: {
					moderate: "Routine task.",
					hard: "Prefer hard for subtle work.",
				},
			},
		});
		const localFull = localFixture("qwen3-1.7b", "hard");
		expect(
			await classifyDifficulty(
				{ request: "audit cache invalidation" },
				{ ...localFull.deps, model: target, resolvers: [customLocal] },
			),
		).toBe(Effort.XHigh);
		expect(localFull.seen.prompt).toContain("Local model bias toward hard.");
		expect(localFull.seen.prompt).toContain("Prefer hard for subtle work.");
		expect(localFull.seen.prompt).toContain("custom-local-state");
		expect(localFull.seen.prompt).not.toContain("trivial");

		const emptyBuckets: AutoThinkingResolver = () => ({
			kind: "judge",
			bucket: { criteria: {} },
		});
		await expect(
			classifyDifficulty({ request }, { ...localFull.deps, model: target, resolvers: [emptyBuckets] }),
		).rejects.toThrow("auto-thinking: resolver produced no supported buckets");
	});

	it("exposes a frozen getter-only model view without leaking the underlying Model or mutating judge state", async () => {
		const base = ladder(XHIGH_LADDER);
		const sharedModel: Model = {
			...base,
			requestModelId: "original",
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			headers: { "x-origin": "1" },
			resolveHeaders: async () => ({ Authorization: "Bearer secret" }),
		};
		const mutationAttempts: boolean[] = [];
		const resolver: AutoThinkingResolver = ctx => {
			expect(ctx.model).not.toBe(sharedModel);
			expect(Object.keys(ctx.model)).toEqual(["id", "provider", "api", "class", "family", "revision", "cost"]);
			expect(ctx.model.id).toBe(sharedModel.id);
			expect(ctx.model.provider).toBe(sharedModel.provider);
			expect(ctx.model.api).toBe(sharedModel.api);
			expect(ctx.model.class).toBe(sharedModel.identity.class);
			expect(ctx.model.family).toBe(sharedModel.identity.family);
			expect(ctx.model.revision).toBe(sharedModel.identity.revision);
			expect(ctx.model.cost).not.toBe(sharedModel.cost);
			expect({ ...ctx.model.cost }).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
			expect("requestModelId" in ctx.model).toBe(false);
			expect("headers" in ctx.model).toBe(false);
			expect("resolveHeaders" in ctx.model).toBe(false);
			expect("compat" in ctx.model).toBe(false);
			for (const key of Object.keys(ctx.model)) {
				const desc = Object.getOwnPropertyDescriptor(ctx.model, key);
				expect(typeof desc?.get).toBe("function");
				expect(desc?.set).toBeUndefined();
			}
			for (const key of Object.keys(ctx.model.cost)) {
				const desc = Object.getOwnPropertyDescriptor(ctx.model.cost, key);
				expect(typeof desc?.get).toBe("function");
				expect(desc?.set).toBeUndefined();
			}
			for (const attempt of [
				() => {
					(ctx.levelQuestion.criteria as Record<string, string | null>).high = "TAMPERED";
				},
				() => {
					(ctx.bucketQuestion as { instructions: string }).instructions = "TAMPERED";
				},
				() => {
					(ctx.supportedLevels as string[]).push("max");
				},
				() => {
					(ctx.state as Record<string, string>).request = "TAMPERED";
				},
				() => {
					// @ts-expect-error ctx.model is read-only
					ctx.model.id = "changed-id";
				},
				() => {
					// @ts-expect-error ctx.model does not expose requestModelId
					ctx.model.requestModelId = "changed-in-resolver";
				},
				() => {
					// @ts-expect-error ctx.model.family is read-only
					ctx.model.family = "tampered-family";
				},
				() => {
					// @ts-expect-error ctx.model.cost is read-only
					ctx.model.cost.input = 999;
				},
				() => {
					(ctx.model as unknown as Record<string, unknown>).extra = "added";
				},
			]) {
				let threw = false;
				try {
					attempt();
				} catch {
					threw = true;
				}
				mutationAttempts.push(threw);
			}
			return undefined;
		};

		const fixture = onlineFixture(sharedModel, "high");
		expect(await classifyDifficulty({ request: "original prompt" }, { ...fixture.deps, resolvers: [resolver] })).toBe(
			Effort.High,
		);
		expect(mutationAttempts).toEqual([true, true, true, true, true, true, true, true, true]);
		expect(sharedModel.requestModelId).toBe("original");
		expect(sharedModel.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		expect(sharedModel.headers).toEqual({ "x-origin": "1" });
		expect(typeof sharedModel.resolveHeaders).toBe("function");
		const sentPrompt = JSON.stringify(fixture.completeSimpleMock.mock.calls[0]?.[1]);
		expect(sentPrompt).toContain("original prompt");
		expect(sentPrompt).not.toContain("TAMPERED");
	});

	it("keeps a shared session Model detached across sessions when a resolver attempts in-place mutation", async () => {
		const dir = TempDir.createSync("omp-auto-thinking-model-isolation-");
		const auth = await AuthStorage.create(dir.join("auth.db"));
		auth.keys.setRuntime("muse-code", "test-key");
		auth.keys.setRuntime(sonnet.provider, "test-key");
		const sharedModel: Model = { ...muse, requestModelId: "original" };
		const wireModels: Array<string | undefined> = [];
		mockResponsesWire("Done.", ({ model, context, options }) => {
			const { params } = buildParams(
				model as Model<"openai-responses">,
				context,
				{
					sessionId: options?.sessionId,
					promptCacheKey: options?.promptCacheKey,
					providerSessionState: options?.providerSessionState,
				},
				undefined,
			);
			wireModels.push(params.model);
		});
		vi.spyOn(ai, "completeSimple").mockImplementation(async () =>
			judgeResponse({ stopReason: "stop", content: [{ type: "text", text: "high" }] }),
		);

		const settings = Settings.isolated({
			defaultThinkingLevel: "auto",
			modelRoles: { judge: `${sonnet.provider}/${sonnet.id}` },
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
			"task.enableLsp": false,
		});
		let resolverCalls = 0;
		let mutationThrew = false;
		const sessionA = await openMockSession(dir, auth, {
			settings,
			model: sharedModel,
			sessionManager: SessionManager.create(dir.path(), dir.join("session-a")),
			systemPrompt: ["Review the code."],
			autoThinkingResolvers: [
				ctx => {
					resolverCalls += 1;
					try {
						(ctx.model as { requestModelId?: string }).requestModelId = "changed-in-a";
					} catch {
						mutationThrew = true;
					}
					return undefined;
				},
			],
		});
		const sessionB = await openMockSession(dir, auth, {
			settings,
			model: sharedModel,
			sessionManager: SessionManager.create(dir.path(), dir.join("session-b")),
			systemPrompt: ["Review the code."],
		});
		try {
			await sessionB.prompt("turn 1 on B");
			await sessionA.prompt("turn 2 on A");
			await sessionA.dispose();
			await sessionB.prompt("turn 3 on B");

			expect(resolverCalls).toBe(1);
			expect(mutationThrew).toBe(true);
			expect(sharedModel.requestModelId).toBe("original");
			expect(wireModels).toEqual(["original", "original", "original"]);
		} finally {
			await sessionA.dispose();
			await sessionB.dispose();
			auth.close();
			dir[Symbol.dispose]();
		}
	});

	it("enforces the abort deadline on unsettled async resolvers and ignores results arriving after abort", async () => {
		const unsettledController = new AbortController();
		const unsettledResolver: AutoThinkingResolver = () => new Promise(() => {});
		const fixture = onlineFixture(ladder(XHIGH_LADDER), "high");
		const unsettledPromise = classifyDifficulty(
			{ request },
			{ ...fixture.deps, signal: unsettledController.signal, resolvers: [unsettledResolver] },
		);
		unsettledController.abort(new Error("deadline"));
		await expect(unsettledPromise).rejects.toBeInstanceOf(AbortError);

		const lateController = new AbortController();
		const deferred = Promise.withResolvers<{ readonly kind: "effort"; readonly effort: Effort }>();
		const lateResolver: AutoThinkingResolver = () => deferred.promise;
		const latePromise = classifyDifficulty(
			{ request },
			{ ...fixture.deps, signal: lateController.signal, resolvers: [lateResolver] },
		);
		lateController.abort(new Error("deadline"));
		deferred.resolve({ kind: "effort", effort: Effort.Low });
		await expect(latePromise).rejects.toBeInstanceOf(AbortError);

		const preAborted = new AbortController();
		preAborted.abort(new Error("already aborted"));
		const neverCalled = vi.fn<AutoThinkingResolver>(() => ({ kind: "effort", effort: Effort.Low }));
		await expect(
			classifyDifficulty({ request }, { ...fixture.deps, signal: preAborted.signal, resolvers: [neverCalled] }),
		).rejects.toBeInstanceOf(AbortError);
		expect(neverCalled).not.toHaveBeenCalled();
	});

	it("lets an async resolver short-circuit directly to a clamped effort without invoking a judge", async () => {
		const resolver: AutoThinkingResolver = async ctx => {
			await Promise.resolve();
			return { kind: "effort", effort: ctx.inputKind === "solutionSpace" ? Effort.Max : Effort.Minimal };
		};

		const xhighFixture = onlineFixture(ladder(MAX_LADDER), "low", "xhigh");
		const keylessXhigh = { ...xhighFixture.deps, registry: createRegistry([sonnet]), resolvers: [resolver] };
		expect(await classifyDifficulty({ request, solutionSpace: "open race condition" }, keylessXhigh)).toBe(
			Effort.XHigh,
		);
		expect(await classifyDifficulty({ request: "simple edit" }, keylessXhigh)).toBe(Effort.Low);
		expect(xhighFixture.completeSimpleMock).not.toHaveBeenCalled();

		const maxFixture = onlineFixture(ladder(MAX_LADDER), "low", "max");
		const keylessMax = { ...maxFixture.deps, registry: createRegistry([sonnet]), resolvers: [resolver] };
		expect(await classifyDifficulty({ request, solutionSpace: "live cutover" }, keylessMax)).toBe(Effort.Max);
		expect(maxFixture.completeSimpleMock).not.toHaveBeenCalled();
	});

	it("chains session resolvers in order", async () => {
		const first: AutoThinkingResolver = () => ({
			kind: "judge",
			state: { chained: "from-first" },
		});
		const second: AutoThinkingResolver = ctx => ({
			kind: "judge",
			level: {
				instructions: `second saw ${JSON.stringify(ctx.state)}`,
			},
		});

		const fixture = onlineFixture(ladder(XHIGH_LADDER), "medium");
		expect(await classifyDifficulty({ request }, { ...fixture.deps, resolvers: [first, second] })).toBe(
			Effort.Medium,
		);
		const firstPrompt = JSON.stringify(fixture.completeSimpleMock.mock.calls[0]?.[1]);
		expect(firstPrompt).toContain("from-first");
		expect(firstPrompt).toContain("second saw");
	});

	it("scopes extension and SDK resolvers to the owning session while preserving auto mode and fork promptCacheKey", async () => {
		const dir = TempDir.createSync("omp-auto-thinking-resolver-");
		const auth = await AuthStorage.create(dir.join("auth.db"));
		auth.keys.setRuntime("muse-code", "test-key");
		auth.keys.setRuntime(sonnet.provider, "test-key");
		const wireObserved: Array<{ key: unknown; reasoning: unknown }> = [];
		mockResponsesWire("Done.", ({ key, options }) => {
			wireObserved.push({ key, reasoning: options?.reasoning });
		});
		const judgeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(async () =>
				judgeResponse({ stopReason: "stop", content: [{ type: "text", text: "high" }] }),
			);

		const settings = Settings.isolated({
			defaultThinkingLevel: "auto",
			modelRoles: { judge: `${sonnet.provider}/${sonnet.id}` },
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
			"task.enableLsp": false,
		});
		const sessionA = await openMockSession(dir, auth, {
			settings,
			model: muse,
			sessionManager: SessionManager.create(dir.path(), dir.join("fork-a")),
			systemPrompt: ["Review the code."],
			extensions: [
				pi => {
					const dispose = pi.registerAutoThinkingResolver(ctx => {
						if (ctx.input.request.includes("dispose-me")) {
							dispose();
							dispose();
							return undefined;
						}
						return {
							kind: "judge",
							level: {
								instructions: `${ctx.levelQuestion.instructions} SESSION_A_MARKER`,
							},
						};
					});
				},
			],
			autoThinkingResolvers: [
				ctx => (ctx.input.request.includes("sdk-low") ? { kind: "effort", effort: Effort.Low } : undefined),
			],
			providerPromptCacheKey: "parent-fork-cache",
			providerPromptCacheKeySource: "fork",
		});
		const sessionB = await openMockSession(dir, auth, {
			settings,
			model: muse,
			sessionManager: SessionManager.create(dir.path(), dir.join("session-b")),
			systemPrompt: ["Review the code."],
		});
		const sessionLeaked = await openMockSession(dir, auth, {
			settings,
			model: muse,
			sessionManager: SessionManager.create(dir.path(), dir.join("session-leaked")),
			systemPrompt: ["Review the code."],
			extensions: [
				pi => {
					pi.registerAutoThinkingResolver(ctx => ({
						kind: "judge",
						level: {
							instructions: `${ctx.levelQuestion.instructions} LEAKED_SESSION_MARKER`,
						},
					}));
				},
			],
		});
		try {
			await sessionA.prompt("sdk-low inspect diff");
			expect(sessionA.isAutoThinking).toBe(true);
			expect(sessionA.configuredThinkingLevel()).toBe(AUTO_THINKING);
			expect(sessionA.thinkingLevel).toBe(Effort.Low);
			expect(sessionA.agent.promptCacheKey).toBe("parent-fork-cache");
			expect(wireObserved.at(-1)).toEqual({ key: "parent-fork-cache", reasoning: Effort.Low });
			expect(judgeSpy).not.toHaveBeenCalled();

			await sessionA.prompt("use extension rubric");
			expect(judgeSpy).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(judgeSpy.mock.calls[0]?.[1])).toContain("SESSION_A_MARKER");
			expect(JSON.stringify(judgeSpy.mock.calls[0]?.[1])).not.toContain("LEAKED_SESSION_MARKER");

			await sessionLeaked.dispose();

			judgeSpy.mockClear();
			await sessionB.prompt("session b must stay isolated");
			expect(judgeSpy).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(judgeSpy.mock.calls[0]?.[1])).not.toContain("SESSION_A_MARKER");
			expect(JSON.stringify(judgeSpy.mock.calls[0]?.[1])).not.toContain("LEAKED_SESSION_MARKER");

			judgeSpy.mockClear();
			await sessionA.prompt("dispose-me");
			expect(judgeSpy).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(judgeSpy.mock.calls[0]?.[1])).not.toContain("SESSION_A_MARKER");

			judgeSpy.mockClear();
			await sessionA.prompt("after idempotent dispose");
			expect(judgeSpy).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(judgeSpy.mock.calls[0]?.[1])).not.toContain("SESSION_A_MARKER");
		} finally {
			await sessionA.dispose();
			await sessionB.dispose();
			await sessionLeaked.dispose();
			auth.close();
			dir[Symbol.dispose]();
		}
	});
});
