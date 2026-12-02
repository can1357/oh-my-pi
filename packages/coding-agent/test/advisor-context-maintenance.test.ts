import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentMessage,
	type AgentTool,
	type CompactionSummaryMessage,
	countContextOverrun,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { calculateContextTokens, resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import { buildOpenAiNativeHistory } from "@oh-my-pi/pi-agent-core/compaction/openai";
import type { AssistantMessage, Context, Model, OpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompaction,
	cfgCompactionEnabled,
	cfgCompactionKeepRecentTokens,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { estimateToolSchemaTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const CONTEXT_WINDOW = 372_000;
const ANCHOR_TOKENS = 371_200 + 200 + 150;

interface AdvisorCompactionSummaryFixture extends CompactionSummaryMessage {
	advisorUsageAnchorStartIndex?: number;
	preserveData?: compactionModule.CompactionResult["preserveData"];
}

const key = (model: Model) => `${model.provider}/${model.id}`;
const count = (text: string, needle: string) => text.split(needle).length - 1;
const responsesWire = (model: Model, context: Context) =>
	JSON.stringify(buildParams(model as Model<"openai-responses">, context, undefined, undefined).params.input);

function usageAnchor(
	advisorMock: MockModel,
	timestamp: number,
	cost = 0,
	text = "prior advisor output",
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: advisorMock.api,
		provider: advisorMock.provider,
		model: advisorMock.id,
		usage: {
			input: 200,
			output: 150,
			cacheRead: 371_200,
			cacheWrite: 0,
			totalTokens: ANCHOR_TOKENS,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp,
	};
}

function compactionSummary(timestamp: number): AdvisorCompactionSummaryFixture {
	// `[summary, retained]` is the compacted array; index 2 is the first
	// position eligible for a newly appended provider-usage anchor.
	return {
		role: "compactionSummary",
		summary: "bounded advisor summary",
		tokensBefore: ANCHOR_TOKENS,
		timestamp,
		advisorUsageAnchorStartIndex: 2,
	};
}

function nativeSummary(provider: string): AdvisorCompactionSummaryFixture & {
	providerPayload: OpenAIResponsesHistoryPayload;
} {
	const compactionItem = { type: "compaction", encrypted_content: "advisor-native-state" };
	const replacementHistory = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "native-retained-decision" }] },
		compactionItem,
	];
	return {
		...compactionSummary(Date.now() - 3_000),
		advisorUsageAnchorStartIndex: 1,
		providerPayload: { type: "openaiResponsesHistory", provider, items: replacementHistory },
		preserveData: { openaiRemoteCompaction: { provider, replacementHistory, compactionItem } },
	};
}

function expectNativeReplay(wire: string): void {
	expect(count(wire, "native-retained-decision")).toBe(1);
	expect(count(wire, "advisor-native-state")).toBe(1);
}

describe("AgentSession advisor context maintenance", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-advisor-context-maintenance-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function openSession(
		advisorMock: MockModel,
		overrides: Record<string, unknown>,
		primaryMock = createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] }),
	) {
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"contextPromotion.enabled": false,
			...overrides,
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryMock, systemPrompt: [], tools: [] },
			streamFn: primaryMock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn: advisorMock.stream,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to be active");
		return { advisor, modelRegistry, settings, primaryMock };
	}

	function createHarness(contextPromotionTarget?: string, contextPromotionEnabled = false) {
		const advisorMock = createMockModel({
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW,
			responses: [{ content: ["advisor reviewed current update"] }],
		});
		Object.assign(advisorMock, { contextPromotionTarget });
		const opened = openSession(advisorMock, {
			"contextPromotion.enabled": contextPromotionEnabled,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		opened.advisor.setModel(advisorMock);
		// Keep maintenance on the no-summary recovery branch without blocking the
		// primary prompt's own credential preflight.
		vi.spyOn(opened.modelRegistry, "getApiKey").mockImplementation(async model =>
			model === opened.primaryMock ? "test-key" : undefined,
		);
		return { ...opened, advisorMock };
	}

	function createAdvisorFallbackHarness(options?: {
		sameProviderNativeEnabled?: boolean;
		contextPromotionEnabled?: boolean;
		remoteEnabled?: boolean;
	}) {
		const advisorMock = createMockModel({
			provider: "openai",
			responses: [{ content: ["advisor reviewed current update"] }],
		});
		const nativeModel = getBundledModel("openai", "gpt-5");
		const sameProviderBase = getBundledModel("openai", "gpt-5-mini");
		const sameProviderModel =
			sameProviderBase && options?.sameProviderNativeEnabled === false
				? { ...sameProviderBase, remoteCompaction: { ...sameProviderBase.remoteCompaction, enabled: false } }
				: sameProviderBase;
		const crossProviderModel = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
		if (!nativeModel || !sameProviderModel || !crossProviderModel) {
			throw new Error("Expected bundled compaction models");
		}
		authStorage.keys.setRuntime(nativeModel.provider, "openai-key");
		const opened = openSession(advisorMock, {
			"compaction.methodOrder": options?.remoteEnabled === false ? ["soft"] : ["remote", "soft"],
			"contextPromotion.enabled": options?.contextPromotionEnabled ?? false,
			modelRoles: { advisor: key(nativeModel), smol: key(sameProviderModel), slow: key(crossProviderModel) },
		});
		const { advisor, modelRegistry } = opened;
		advisor.setModel(nativeModel);
		const apiKeySpy = vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([nativeModel, sameProviderModel, crossProviderModel]);
		advisor.state.messages.push(
			usageAnchor(advisorMock, Date.now() - 2_000),
			usageAnchor(advisorMock, Date.now() - 1_000),
		);
		return { ...opened, advisorMock, apiKeySpy, crossProviderModel, nativeModel, sameProviderModel };
	}

	function seedNativeHistory(advisor: Agent, advisorMock: MockModel, provider: string): AgentMessage[] {
		advisor.replaceMessages([
			nativeSummary(provider),
			usageAnchor(advisorMock, Date.now() - 1_000),
			usageAnchor(advisorMock, Date.now()),
		]);
		return [...advisor.state.messages];
	}

	function mockCompactResult(summary: string, extra: Partial<compactionModule.CompactionResult> = {}) {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
			...extra,
		}));
	}

	it("maintains a 371,200-token cached advisor context before the 372,000-token window", async () => {
		const { advisor, advisorMock, settings } = createHarness();
		const anchor = usageAnchor(advisorMock, Date.now() - 1_000, 0.5);
		advisor.emitExternalEvent({ type: "message_end", message: anchor });
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);

		await session.prompt("small current update");

		expect(advisorMock.calls).toHaveLength(1);
		const advisorCall = advisorMock.calls[0];
		const update = advisorCall.context.messages.find(message => message.role === "user");
		if (!update) throw new Error("Expected the advisor's incremental update");
		const threshold = resolveThresholdTokens(CONTEXT_WINDOW, cfgCompaction.get(settings));
		expect(calculateContextTokens(anchor.usage)).toBe(ANCHOR_TOKENS);
		expect(ANCHOR_TOKENS + advisor.tokenizer.countMessage(update as AgentMessage)).toBeGreaterThan(threshold);
		// Provider usage triggers maintenance, but recovery sends only the bounded
		// current update into the reset advisor context.
		expect(JSON.stringify(advisorCall.context.messages)).toContain("small current update");
		expect(JSON.stringify(advisor.state.messages)).not.toContain("prior advisor output");
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});

	it("ignores late context-promotion credentials after a session transition", async () => {
		const promotion = createMockModel({
			id: "advisor-promotion-target",
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW + 1,
		});
		const { advisor, advisorMock, modelRegistry } = createHarness(key(promotion), true);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([advisor.state.model, promotion]);
		const credentialStarted = Promise.withResolvers<void>();
		const releaseCredential = Promise.withResolvers<void>();
		const credentialReturned = Promise.withResolvers<void>();
		let credentialSignal: AbortSignal | undefined;
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (model, _sessionId, options) => {
			if (model === promotion) {
				credentialSignal = options?.signal;
				credentialStarted.resolve();
				await releaseCredential.promise;
				credentialReturned.resolve();
			}
			return "test-key";
		});
		advisor.emitExternalEvent({ type: "message_end", message: usageAnchor(advisorMock, Date.now() - 1_000) });

		const prompt = session.prompt("trigger advisor context promotion");
		await credentialStarted.promise;
		await session.newSession();
		releaseCredential.resolve();
		await credentialReturned.promise;
		await prompt;
		expect(credentialSignal?.aborted).toBe(true);
		expect(session.getAdvisorAgent()?.state.model.id).toBe(advisorMock.id);
	});

	it.each([false, true])(
		"counts advisor system prompt and tool schemas in the local floor (promoted to deferred schemas: %s)",
		async promote => {
			const promotion = {
				...createMockModel({
					id: "deferred-schema-promotion",
					provider: "anthropic",
					contextWindow: CONTEXT_WINDOW + 1,
				}),
				toolSchemasInContext: false,
			};
			const { advisor, advisorMock, modelRegistry, settings } = promote
				? createHarness(key(promotion), true)
				: createHarness();
			if (promote) {
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([advisor.state.model, promotion]);
				vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
			}
			const seed: AgentMessage = { role: "user", content: "small stored advisor message", timestamp: 1 };
			advisor.state.messages.push(seed);
			const storedTokens = advisor.tokenizer.countMessage(seed, { excludeEncryptedReasoning: true });
			const promptTokens = advisor.tokenizer.countTokens(advisor.state.systemPrompt);
			const schemaTokens = estimateToolSchemaTokens(advisor.state.tools, advisor.tokenizer);
			const threshold = promote
				? storedTokens + promptTokens + Math.floor(schemaTokens / 2)
				: storedTokens + Math.floor((promptTokens + schemaTokens) / 2);
			cfgCompactionThresholdTokens.set(settings, threshold);

			await session.prompt("tiny local-floor update");

			expect(advisorMock.calls).toHaveLength(1);
			if (promote) {
				// Re-evaluated against the promoted model, which no longer counts schemas.
				expect(advisor.state.model.id).toBe(promotion.id);
				expect(JSON.stringify(advisorMock.calls[0].context.messages)).toContain("small stored advisor message");
				return;
			}
			const update = advisorMock.calls[0].context.messages.find(message => message.role === "user");
			if (!update) throw new Error("Expected the advisor's incremental update");
			const messagesOnlyTokens = storedTokens + advisor.tokenizer.countMessage(update as AgentMessage);
			expect(messagesOnlyTokens).toBeLessThan(threshold);
			expect(messagesOnlyTokens + promptTokens + schemaTokens).toBeGreaterThan(threshold);
			expect(JSON.stringify(advisor.state.messages)).not.toContain("small stored advisor message");
		},
	);

	it.each([
		{ fresh: false, retainedSent: true },
		{ fresh: true, retainedSent: false },
	])("compaction boundary: fresh equal-timestamp usage after it=$fresh", async ({ fresh, retainedSent }) => {
		// Retained usage predating the compaction is ignored; usage appended after the
		// explicit boundary counts even with an equal timestamp.
		const { advisor, advisorMock } = createHarness();
		const compactedAt = Date.now();
		advisor.state.messages.push(
			compactionSummary(compactedAt),
			usageAnchor(advisorMock, compactedAt, 0, "retained pre-compaction output"),
		);
		if (fresh) advisor.state.messages.push(usageAnchor(advisorMock, compactedAt, 0, "fresh post-compaction output"));

		await session.prompt("post-compaction update");

		expect(advisorMock.calls).toHaveLength(1);
		const sentContext = JSON.stringify(advisorMock.calls[0].context.messages);
		expect(sentContext).toContain("post-compaction update");
		expect(sentContext.includes("retained pre-compaction output")).toBe(retainedSent);
		expect(sentContext).not.toContain("fresh post-compaction output");
	});

	it("forwards compaction metadata and aborts transitions without fallback or re-prime", async () => {
		// Regression for #6625 review: advisor overflow compaction issues a direct
		// `compact(...)` request that bypasses the advisor `Agent`; it must still emit
		// the advisor's `metadata.user_id` session identity.
		registerMockApi();
		const compactionStarted = Promise.withResolvers<void>();
		const releaseCompaction = Promise.withResolvers<void>();
		let fallbackCalls = 0;
		const isCompaction = (messages: unknown) => JSON.stringify(messages).includes("<conversation>");
		const advisorMock = createMockModel({
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW,
			handler: async (context, options) => {
				if (!isCompaction(context.messages)) return { content: ["advisor reviewed current update"] };
				compactionStarted.resolve();
				const signal = options?.signal;
				if (!signal) throw new Error("Expected compaction abort signal");
				const compactionAborted = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => compactionAborted.resolve(), { once: true });
				await Promise.race([releaseCompaction.promise, compactionAborted.promise]);
				signal.throwIfAborted();
				return { content: ["bounded advisor summary"] };
			},
		});
		const fallbackMock = createMockModel({
			id: "advisor-compaction-fallback",
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW,
			handler: () => {
				fallbackCalls++;
				return { content: ["unexpected fallback"] };
			},
		});
		const { advisor, modelRegistry } = openSession(advisorMock, {
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		if (!advisor.sessionId) throw new Error("Expected advisor provider session id");
		advisor.setModel(advisorMock);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([advisorMock, fallbackMock]);
		const getApiKey = vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		// Two turns so compaction summarizes older history while retaining the newest.
		advisor.state.messages.push(
			usageAnchor(advisorMock, Date.now() - 2_000),
			usageAnchor(advisorMock, Date.now() - 1_000),
		);
		const previousAdvisorMessages = [...advisor.state.messages];

		const prompt = session.prompt("small current update");
		await compactionStarted.promise;
		const failure = new Error("new session failed");
		vi.spyOn(session.sessionManager, "newSession").mockRejectedValue(failure);
		try {
			await expect(session.newSession()).rejects.toThrow(failure);
			expect(fallbackCalls).toBe(0);
			expect(advisor.state.messages).toEqual(previousAdvisorMessages);
			expect(getApiKey).toHaveBeenCalledWith(advisorMock, advisor.sessionId, { signal: expect.any(AbortSignal) });
		} finally {
			releaseCompaction.resolve();
			await prompt;
		}

		const compactionCalls = advisorMock.calls.filter(call => isCompaction(call.context.messages));
		expect(compactionCalls.length).toBeGreaterThan(0);
		expect(compactionCalls.every(call => call.options?.signal instanceof AbortSignal)).toBe(true);
		for (const call of advisorMock.calls) {
			const userId = call.options?.metadata?.user_id;
			if (typeof userId !== "string") throw new Error("Expected advisor metadata.user_id");
			expect((JSON.parse(userId) as { session_id?: string }).session_id).toBe(advisor.sessionId);
		}
	});

	it.each([true, false])(
		"replays consecutive native compactions when the reader's native endpoint is enabled=%s",
		async readerNativeEnabled => {
			const { advisor, advisorMock, primaryMock, nativeModel, sameProviderModel, settings } =
				createAdvisorFallbackHarness();
			const writer = {
				...sameProviderModel,
				remoteCompaction: { ...sameProviderModel.remoteCompaction, v2StreamingEnabled: false },
			};
			advisor.setModel({
				...nativeModel,
				remoteCompaction: {
					...nativeModel.remoteCompaction,
					enabled: readerNativeEnabled,
					v2StreamingEnabled: false,
				},
				compactionModel: key(writer),
			});
			vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([advisor.state.model, writer]);
			cfgCompactionKeepRecentTokens.set(settings, 1);
			const retained = advisor.state.messages.at(-1);
			if (retained?.role !== "assistant") throw new Error("Expected retained advisor output");
			retained.content = [{ type: "text", text: "retained-advisor-boundary" }];
			const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
			const message = (role: string, type: string, text: string) => ({
				type: "message",
				role,
				content: [{ type, text }],
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_url, init) => {
					requests.push(JSON.parse(String(init?.body)) as (typeof requests)[number]);
					const output =
						requests.length === 1
							? [
									message("user", "input_text", "archived-advisor-decision"),
									message("assistant", "output_text", "retained-advisor-boundary"),
									{ type: "compaction", encrypted_content: "advisor-replay-1" },
								]
							: [{ type: "compaction", encrypted_content: "advisor-replay-2" }];
					return new Response(JSON.stringify({ output }));
				}),
			);
			const expectFirstReplay = (wire: string) => {
				expect(wire).toContain("archived-advisor-decision");
				expect(count(wire, "retained-advisor-boundary")).toBe(1);
				expect(count(wire, "advisor-replay-1")).toBe(1);
			};

			await session.prompt("first update after native maintenance");
			expectFirstReplay(responsesWire(advisor.state.model, advisorMock.calls[0].context));

			primaryMock.push({ content: ["second primary update complete"] });
			advisorMock.push({ content: ["second advisor review complete"] });
			advisor.state.messages.push(usageAnchor(advisorMock, Date.now()));
			await session.prompt("second update after native maintenance");
			expect(requests).toHaveLength(2);
			expectFirstReplay(JSON.stringify(requests[1].input));
			const secondInput = responsesWire(advisor.state.model, advisorMock.calls[1].context);
			expect(count(secondInput, "advisor-replay-2")).toBe(1);
			expect(secondInput).not.toContain("advisor-replay-1");
			expect(secondInput).not.toContain("prior advisor output");
		},
	);

	function portableSummarizer(id: string, text: string): MockModel {
		const summarizer = createMockModel({ id, provider: "openai", handler: () => ({ content: [text] }) });
		Object.assign(summarizer, { remoteCompaction: { enabled: true, v2StreamingEnabled: false } });
		return summarizer;
	}

	it.each(["anthropic", "openai"])(
		"uses a portable summary when an %s Anthropic-API advisor targets native OpenAI compaction",
		async provider => {
			registerMockApi();
			const { advisor, advisorMock, modelRegistry, settings } = createHarness();
			const summarizer = portableSummarizer("foreign-native-summarizer", "portable archived decision");
			const active: Model<"anthropic-messages"> = {
				...getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5"),
				provider,
				contextWindow: CONTEXT_WINDOW,
				compactionModel: key(summarizer),
			};
			advisor.setModel(active);
			cfgCompactionKeepRecentTokens.set(settings, 1);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([active, summarizer]);
			vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
			advisor.state.messages.push(
				{ role: "user", content: "archived readable decision", timestamp: Date.now() - 3_000 },
				usageAnchor(advisorMock, Date.now() - 2_000),
				{ role: "user", content: "retained-readable-tail", timestamp: Date.now() - 1_000 },
			);
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async () =>
					Response.json({
						output: [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_text", text: "retained-readable-tail" }],
							},
							{ type: "compaction", encrypted_content: "unreadable-native-state" },
						],
					}),
				),
			);

			await session.prompt("review after foreign-target maintenance");

			const wire = JSON.stringify(convertAnthropicMessages(advisorMock.calls[0].context.messages, active, false));
			expect(wire).toContain("portable archived decision");
			expect(count(wire, "retained-readable-tail")).toBe(1);
			expect(JSON.stringify(summarizer.calls[0].context.messages)).toContain("archived readable decision");
			expect(advisor.state.model.id).toBe(active.id);
		},
	);

	it("chooses compaction for the effective model after a promotion still overflows", async () => {
		registerMockApi();
		const { advisor, advisorMock, nativeModel, crossProviderModel, settings } = createAdvisorFallbackHarness({
			contextPromotionEnabled: true,
		});
		const summarizer = portableSummarizer("promoted-model-summarizer", "portable promoted-model summary");
		const promoted = { ...crossProviderModel, contextWindow: 200_000, compactionModel: key(summarizer) };
		const active = {
			...nativeModel,
			contextWindow: 100_000,
			contextPromotionTarget: key(promoted),
			remoteCompaction: { ...nativeModel.remoteCompaction, v2StreamingEnabled: false },
		};
		advisor.setModel(active);
		cfgCompactionKeepRecentTokens.set(settings, 1);
		vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([active, promoted, summarizer]);
		advisor.state.messages.push({ role: "user", content: "post-promotion-retained-tail", timestamp: Date.now() });
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () =>
				Response.json({ output: [{ type: "compaction", encrypted_content: "stale-model" }] }),
			),
		);

		await session.prompt("promote and compact the advisor");

		expect(advisor.state.model.id).toBe(promoted.id);
		const wire = JSON.stringify(convertAnthropicMessages(advisorMock.calls[0].context.messages, promoted, false));
		expect(wire).toContain("portable promoted-model summary");
		expect(count(wire, "post-promotion-retained-tail")).toBe(1);
	});

	it.each(["foreign", "enabled", "remote-disabled", "model-disabled"])(
		"preserves native replay across a context promotion with %s compaction",
		async policy => {
			const compatible = policy !== "foreign";
			const { advisor, advisorMock, nativeModel, crossProviderModel, sameProviderModel } =
				createAdvisorFallbackHarness({
					contextPromotionEnabled: true,
					remoteEnabled: policy !== "remote-disabled",
					sameProviderNativeEnabled: policy !== "model-disabled",
				});
			const target = { ...(compatible ? sameProviderModel : crossProviderModel), contextWindow: 1_000_000 };
			const active = {
				...nativeModel,
				contextPromotionTarget: key(target),
				remoteCompaction: { ...nativeModel.remoteCompaction, v2StreamingEnabled: false },
				compactionModel: key(target),
			};
			advisor.setModel(active);
			seedNativeHistory(advisor, advisorMock, nativeModel.provider);
			vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([active, target]);
			const compactionRequests: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_url, init) => {
					compactionRequests.push(String(init?.body));
					return Response.json({ output: nativeSummary(nativeModel.provider).providerPayload.items });
				}),
			);

			await session.prompt("review after native context promotion");

			expect(advisor.state.model.id).toBe(compatible ? target.id : active.id);
			expectNativeReplay(responsesWire(advisor.state.model, advisorMock.calls[0].context));
			expect(compactionRequests).toHaveLength(compatible ? 0 : 1);
			if (!compatible) expect(count(compactionRequests[0], "advisor-native-state")).toBe(1);
		},
	);

	it("keeps native history when only an incompatible summarizer has credentials", async () => {
		const { advisor, advisorMock, nativeModel, crossProviderModel, settings, apiKeySpy } =
			createAdvisorFallbackHarness();
		const previousMessages = seedNativeHistory(advisor, advisorMock, nativeModel.provider);
		settings.setModelRole("smol", key(crossProviderModel));
		apiKeySpy.mockImplementation(async model => (model.provider === "openai" ? undefined : "test-key"));
		const compactSpy = mockCompactResult("unreadable history was discarded");

		await session.prompt("attempt maintenance with no native credentials");

		expect(advisor.state.messages.slice(0, previousMessages.length)).toEqual(previousMessages);
		expectNativeReplay(JSON.stringify(buildOpenAiNativeHistory(advisorMock.calls[0].context.messages, nativeModel)));
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it.each(["remote-disabled", "model-disabled", "missing-native-result"])(
		"retains opaque history when native maintenance is %s",
		async policy => {
			const { advisor, advisorMock, nativeModel, sameProviderModel } = createAdvisorFallbackHarness({
				remoteEnabled: policy !== "remote-disabled",
				sameProviderNativeEnabled: false,
			});
			const active = {
				...nativeModel,
				remoteCompaction: { ...nativeModel.remoteCompaction, enabled: policy !== "model-disabled" },
			};
			advisor.setModel(active);
			vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([active, sameProviderModel]);
			const originalMessages = seedNativeHistory(advisor, advisorMock, active.provider);
			const compactSpy = mockCompactResult("placeholder-only summary discarded the native history");

			await session.prompt("review despite unavailable native maintenance");

			expect(compactSpy).toHaveBeenCalledTimes(policy === "missing-native-result" ? 1 : 0);
			expect(advisor.state.messages.slice(0, originalMessages.length)).toEqual(originalMessages);
			const wire = responsesWire(active, advisorMock.calls[0].context);
			expectNativeReplay(wire);
			expect(wire).not.toContain("placeholder-only summary");
		},
	);

	it("rejects an unreadable compaction result without replacing readable advisor history", async () => {
		const { advisor, advisorMock, modelRegistry } = createHarness();
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		advisor.state.messages.push(
			{ role: "user", content: "original-private-advisor-decision", timestamp: Date.now() - 3_000 },
			usageAnchor(advisorMock, Date.now() - 2_000),
			usageAnchor(advisorMock, Date.now() - 1_000),
		);
		const previousMessages = [...advisor.state.messages];
		mockCompactResult("unusable replacement", { preserveData: nativeSummary("openai").preserveData });

		await session.prompt("review despite an incompatible compaction result");

		expect(advisor.state.messages.slice(0, previousMessages.length)).toEqual(previousMessages);
		const sonnet = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
		const wire = JSON.stringify(convertAnthropicMessages(advisorMock.calls[0].context.messages, sonnet, false));
		expect(count(wire, "original-private-advisor-decision")).toBe(1);
		expect(wire).not.toContain("unusable replacement");
	});

	type Candidate = "native" | "same" | "cross";
	it.each<{
		name: string;
		failing: Candidate[];
		status?: number;
		swapRoles?: boolean;
		sameNativeDisabled?: boolean;
		expected: Candidate[];
		applied: boolean;
	}>([
		{
			name: "stops before crossing providers on non-auth failure",
			failing: ["native", "same"],
			expected: ["native", "same"],
			applied: false,
		},
		{
			name: "applies a successful same-provider native fallback",
			failing: ["native"],
			expected: ["native", "same"],
			applied: true,
		},
		{
			name: "skips unauthenticated candidates before the native boundary",
			failing: ["native"],
			swapRoles: true,
			expected: ["native", "same"],
			applied: true,
		},
		{
			name: "stops before a same-provider candidate with native compaction disabled",
			failing: ["native"],
			sameNativeDisabled: true,
			expected: ["native"],
			applied: false,
		},
		{
			name: "crosses providers after auth-classified native failures",
			failing: ["native", "same"],
			status: 401,
			expected: ["native", "same", "cross"],
			applied: true,
		},
	])(
		"advisor compaction candidates: $name",
		async ({ failing, status, swapRoles, sameNativeDisabled, expected, applied }) => {
			const h = createAdvisorFallbackHarness({ sameProviderNativeEnabled: sameNativeDisabled ? false : undefined });
			const models: Record<Candidate, Model> = {
				native: h.nativeModel,
				same: h.sameProviderModel,
				cross: h.crossProviderModel,
			};
			if (swapRoles) {
				h.settings.setModelRole("smol", key(h.crossProviderModel));
				h.settings.setModelRole("slow", key(h.sameProviderModel));
				h.apiKeySpy.mockImplementation(async model =>
					key(model) === key(h.crossProviderModel) ? undefined : "test-key",
				);
			}
			const failingKeys = new Set(failing.map(name => key(models[name])));
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
				if (failingKeys.has(key(model))) {
					const cause = Object.assign(new Error("native compaction failed"), status ? { status } : {});
					throw new compactionModule.NativeCompactionError(cause);
				}
				return {
					summary: "fallback summary",
					shortSummary: "fallback",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 42,
				};
			});

			await session.prompt("small current update");

			expect(compactSpy.mock.calls.map(([, model]) => key(model))).toEqual(expected.map(name => key(models[name])));
			const stored = JSON.stringify(h.advisor.state.messages);
			expect(stored.includes("fallback summary")).toBe(applied);
			if (!applied) expect(stored).toContain("prior advisor output");
			// Provider-native compaction re-issues the advisor's own request with its live system prompt.
			expect(h.advisor.state.systemPrompt.length).toBeGreaterThan(0);
			for (const call of compactSpy.mock.calls) {
				if (call[1].provider === h.nativeModel.provider)
					expect(call[5]?.remoteSystemPrompt).toEqual(h.advisor.state.systemPrompt);
			}
		},
	);

	it("replays the kept tail after a native compaction that stopped before it", async () => {
		const { advisor, nativeModel } = createAdvisorFallbackHarness();
		const compactionItem = { type: "compaction", encrypted_content: "prefix-only-state" };
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "prefix-only native summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
			preserveData: {
				openaiRemoteCompaction: {
					provider: nativeModel.provider,
					replacementHistory: [compactionItem],
					compactionItem,
				},
			},
			// The kept tail did not fit, so the native payload covers history only through the entry before it.
			providerReplayThroughEntryId: preparation.lastSummarizedEntryId,
		}));

		await session.prompt("small current update");

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const preparation = compactSpy.mock.calls[0]![0];
		expect(preparation.recentMessages.length).toBeGreaterThan(0);
		const [summary, ...rest] = advisor.state.messages;
		expect(summary?.role).toBe("compactionSummary");
		expect(rest.slice(0, preparation.recentMessages.length)).toEqual(preparation.recentMessages);
	});

	it("preserves native compaction state across advisor compactions", async () => {
		const opus46 = getBundledModel("anthropic", "claude-opus-4-6");
		if (!opus46) throw new Error("Expected bundled opus model");
		const advisorMock = createMockModel({
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW,
			responses: ["current", "second", "third"].map(n => ({ content: [`advisor reviewed ${n} update`] })),
		});
		const primary = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["primary complete"] }, { content: ["primary complete again"] }],
		});
		const { advisor, modelRegistry } = openSession(advisorMock, { modelRoles: { advisor: key(opus46) } }, primary);
		advisor.setModel(opus46);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([opus46]);
		// Opus 4-6's 1M window thresholds at 690k and only the newest usage report
		// anchors the estimate, so each anchor must clear 690k on its own.
		const seedOverflow = (base: number): void => {
			for (let i = 0; i < 2; i++) {
				const anchor = usageAnchor(advisorMock, base + i);
				advisor.state.messages.push({
					...anchor,
					usage: { ...anchor.usage, cacheRead: 950_000, totalTokens: 950_350 },
				});
			}
		};
		seedOverflow(Date.now() - 4_000);
		const nativePayload = {
			provider: "anthropic",
			content: "native advisor summary",
			encryptedContent: "enc_advisor_0",
			filesText: "<files>\n# /repo/\nold.ts (Read)\n</files>",
		};
		const nativePreserveData = {
			anthropicCompaction: { ...nativePayload, model: "claude-opus-4-6", usedTokens: 60_000 },
		};
		const compactSpy = mockCompactResult("native advisor summary", {
			shortSummary: "native advisor",
			tokensBefore: 60_000,
			preserveData: nativePreserveData,
		});
		const summaryAt = (index: number) => {
			const message = advisor.state.messages[index];
			if (message?.role !== "compactionSummary") throw new Error("Expected advisor compaction summary");
			return message;
		};

		await session.prompt("small current update");

		// The in-memory summary replays the native block on later requests...
		expect(compactSpy.mock.calls).toHaveLength(1);
		const first = summaryAt(0);
		expect(first.providerPayload).toEqual({ type: "anthropicCompaction", ...nativePayload });
		expect("preserveData" in first && first.preserveData).toEqual(nativePreserveData);
		// The rewrite marker predates the retained tail, keeping its bound thinking and cached prefix.
		expect(first.historyRewriteAt).toBeLessThan(advisor.state.messages[1]!.timestamp);
		const firstRewriteMarker = first.historyRewriteAt;

		// ...and the next maintenance round feeds it back into preparation.
		seedOverflow(Date.now());
		await session.prompt("second update");

		expect(compactSpy.mock.calls).toHaveLength(2);
		const secondPreparation = compactSpy.mock.calls[1]?.[0];
		expect(secondPreparation?.previousSummary).toBe("native advisor summary");
		expect(secondPreparation?.previousPreserveData).toEqual(nativePreserveData);
		// One stable rewrite point across compactions.
		expect(summaryAt(0).historyRewriteAt).toBe(firstRewriteMarker);
	});

	describe("during a running review", () => {
		// The first call reads and reports `cacheRead` context; the loop then continues.
		function openReview(cacheRead: number) {
			const advisorMock = createMockModel({
				provider: "anthropic",
				contextWindow: CONTEXT_WINDOW,
				responses: [
					{
						content: [{ type: "toolCall", name: "read", arguments: { path: "missing.ts" } }],
						usage: { input: 200, output: 150, cacheRead, totalTokens: cacheRead + 350 },
					},
					{ content: ["review finished"] },
				],
			});
			const opened = openSession(advisorMock, { modelRoles: { advisor: "anthropic/claude-sonnet-4-5" } });
			opened.advisor.setModel(advisorMock);
			vi.spyOn(opened.modelRegistry, "getApiKey").mockResolvedValue("test-key");
			vi.spyOn(opened.modelRegistry, "getAvailable").mockReturnValue([advisorMock]);
			const small = usageAnchor(advisorMock, Date.now() - 1_000);
			opened.advisor.state.messages.push(
				{ role: "user", content: "earlier-review-delta", timestamp: Date.now() - 3_000 },
				{ ...small, timestamp: Date.now() - 2_000, usage: { ...small.usage, cacheRead: 0, totalTokens: 350 } },
				{ ...small, usage: { ...small.usage, cacheRead: 0, totalTokens: 350 } },
			);
			return { ...opened, advisorMock };
		}

		it("summarizes earlier reviews before the next call once the review crosses the threshold", async () => {
			const { advisorMock, settings } = openReview(371_200);
			cfgCompactionKeepRecentTokens.set(settings, 1);
			mockCompactResult("mid-review summary");

			await session.prompt("current update");

			expect(advisorMock.calls).toHaveLength(2);
			const next = JSON.stringify(advisorMock.calls[1].context.messages);
			expect(next).toContain("mid-review summary");
			expect(next).not.toContain("earlier-review-delta");
			// The running review stays verbatim: its update and its read are still sent.
			expect(next).toContain("current update");
			expect(next).toContain("missing.ts");
		});

		it("stops the review at its window when compaction cannot shrink it", async () => {
			const { advisorMock, settings } = openReview(CONTEXT_WINDOW);
			cfgCompactionEnabled.set(settings, false);

			await session.prompt("current update");

			expect(advisorMock.calls).toHaveLength(1);
			expect(session.getAdvisorStats().advisors[0]?.status).toBe("running");
		});
	});

	it("ignores usage reported before the newest prune and anchors again on a later report", () => {
		const { advisor, advisorMock } = createHarness();
		const prunedAt = Date.now() - 500;
		const pruned = {
			role: "toolResult",
			toolCallId: "advisor-read-pruned",
			toolName: "read",
			content: [{ type: "text", text: "[Stale result elided - 4000 tokens]" }],
			isError: false,
			timestamp: Date.now() - 2_000,
			prunedAt,
		} as AgentMessage;
		// This report predates the rewrite, so it still counts the removed bytes.
		advisor.state.messages.push(pruned, usageAnchor(advisorMock, prunedAt - 500));
		expect(session.getAdvisorStats().contextTokens).toBeLessThan(ANCHOR_TOKENS);
		advisor.state.messages.push(usageAnchor(advisorMock, prunedAt + 500));
		expect(session.getAdvisorStats().contextTokens).toBeGreaterThanOrEqual(ANCHOR_TOKENS);
	});

	it("bounds oversized primary transcript replays after explicit prefix divergence while keeping plan-mode context and separated turn pairs (#8908)", async () => {
		const primaryLarge = createMockModel({
			provider: "anthropic",
			contextWindow: 1_000_000,
			responses: [
				{ content: ["initial turn done"] },
				{ content: ["primary done"] },
				{ content: ["incremental follow-up done"] },
			],
		});
		const advisorCalls: { newText: string; tokens: number; overrun: number | undefined }[] = [];
		const seenMessages = new WeakSet<AgentMessage>();
		const advisorSmall = createMockModel({
			provider: "anthropic",
			contextWindow: 24_000,
			handler: context => {
				const tokenizer = new Tokenizer(advisorSmall);
				const tokens = tokenizer.countMessages(context.messages);
				const overrun = countContextOverrun(context, advisorSmall, tokenizer);
				const newMessages = context.messages.filter(m => !seenMessages.has(m));
				for (const m of context.messages) seenMessages.add(m as AgentMessage);
				const newText = newMessages
					.map(m =>
						typeof m.content === "string"
							? m.content
							: Array.isArray(m.content)
								? m.content.map(b => ("text" in b ? b.text : "")).join("\n")
								: "",
					)
					.join("\n");
				advisorCalls.push({ newText, tokens, overrun });
				return { content: ["advisor reviewed bounded transcript"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models-8908-replay.yml"));
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			// Also verifies bounding works even when LLM compaction is disabled.
			"compaction.enabled": false,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryLarge, systemPrompt: [], tools: [] },
			streamFn: primaryLarge.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn: advisorSmall.stream,
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.message.includes("Advisor")) notices.push(event.message);
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		session.getAdvisorAgent()!.setModel(advisorSmall);

		// Deliver an initial turn so AdvisorRuntime advances #lastCount > 0 and snapshots #deliveredPrefix.
		await session.prompt("Initial small turn before prefix divergence.");
		expect(advisorCalls).toHaveLength(1);

		const planRule = "Plan mode rule: only edit approved-plan.md.";
		const primaryMessages: AgentMessage[] = [
			{
				role: "custom",
				customType: "plan-mode-context",
				content: planRule,
				display: false,
				timestamp: 100,
			} as AgentMessage,
		];
		for (let i = 1; i <= 18; i++) {
			const callId = `call-${i}`;
			primaryMessages.push({
				role: "user",
				content: `Turn ${i}: ` + `step-detail-${i} `.repeat(320),
				timestamp: 100 + i * 4,
			} as AgentMessage);
			primaryMessages.push({
				role: "assistant",
				content: [
					{ type: "toolCall", id: callId, name: "read", arguments: { path: `src/file-${i}.ts` } },
					{ type: "text", text: `Checked file-${i}.ts` },
				],
				api: primaryLarge.api,
				provider: primaryLarge.provider,
				model: primaryLarge.id,
				usage: {
					input: i * 1500,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: i * 1500 + 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 100 + i * 4 + 1,
			} as AgentMessage);
			// Separate the toolCall from its toolResult with an intervening steering note on Turn 18
			// so we verify groupTurnAlignedBlocks keeps non-adjacent call/result pairs together.
			if (i === 18) {
				primaryMessages.push({
					role: "user",
					content: "Intervening steering note.",
					timestamp: 100 + i * 4 + 2,
				} as AgentMessage);
			}
			primaryMessages.push({
				role: "toolResult",
				toolCallId: callId,
				toolName: "read",
				content: [{ type: "text", text: `contents of file-${i}` }],
				isError: false,
				timestamp: 100 + i * 4 + 3,
			} as AgentMessage);
		}
		// Explicitly replace the previously delivered prefix so #renderDelta detects prefix divergence
		// (the same reset trigger fired by session.shake / session.dropImages) and replays all.slice(0).
		agent.replaceMessages(primaryMessages);
		await session.prompt("Final primary verification turn.");

		expect(notices).toHaveLength(0);
		expect(advisorCalls).toHaveLength(2);
		expect(advisorCalls[1]!.overrun).toBeUndefined();
		expect(advisorCalls[1]!.tokens).toBeLessThan(advisorSmall.contextWindow);
		expect(advisorCalls[1]!.newText).toContain("[advisor-history-bounded]");
		expect(advisorCalls[1]!.newText).toContain("omitted to fit 24k advisor window");
		expect(advisorCalls[1]!.newText).toContain(planRule);
		expect(advisorCalls[1]!.newText).toContain("Final primary verification turn.");
		expect(advisorCalls[1]!.newText).toContain("Intervening steering note.");
		// Kept tail keeps assistant toolCall paired with its separated toolResult (no orphan "→ read(undefined)").
		expect(advisorCalls[1]!.newText).toContain("→ read(src/file-18.ts)");
		expect(advisorCalls[1]!.newText).not.toContain("→ read(undefined)");

		// Next turn remains incremental (does not re-send the bounded replay).
		await session.prompt("Next small turn.");
		expect(advisorCalls).toHaveLength(3);
		expect(advisorCalls[2]!.newText).toContain("Next small turn.");
		expect(advisorCalls[2]!.newText).not.toContain("Turn 18:");
	});

	it("obfuscates secrets before middle-truncating a single oversized message (#8908)", async () => {
		const secret = "sk-live-secret-9f8e7d6c5b4a3210-never-leak";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const giantReply = `head ${secret} ` + "payload line content ".repeat(5_000) + ` tail ${secret}`;
		const primaryMock = createMockModel({
			provider: "anthropic",
			contextWindow: 1_000_000,
			responses: [{ content: [giantReply] }],
		});
		const observedTexts: string[] = [];
		const advisorSmall = createMockModel({
			provider: "anthropic",
			contextWindow: 12_000,
			handler: context => {
				const tokenizer = new Tokenizer(advisorSmall);
				expect(countContextOverrun(context, advisorSmall, tokenizer)).toBeUndefined();
				observedTexts.push(
					context.messages
						.map(m =>
							typeof m.content === "string"
								? m.content
								: Array.isArray(m.content)
									? m.content.map(b => ("text" in b ? b.text : "")).join("\n")
									: "",
						)
						.join("\n"),
				);
				return { content: ["ok"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models-8908-secret.yml"));
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryMock, systemPrompt: [], tools: [] },
			streamFn: primaryMock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn: advisorSmall.stream,
			obfuscator,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		session.getAdvisorAgent()!.setModel(advisorSmall);

		await session.prompt("Short user trigger.");

		expect(observedTexts).toHaveLength(1);
		// No raw secret or partial 8-char fragment leaked through middle-truncation.
		expect(observedTexts[0]!).not.toContain(secret);
		expect(observedTexts[0]!).not.toContain("9f8e7d6c");
		expect(observedTexts[0]!).toContain("head ");
		expect(observedTexts[0]!).toContain(" tail ");
	});

	it("obfuscates and truncates an oversized toolResult in the newest block without overflowing (#8908)", async () => {
		const secret = "sk-live-tool-secret-7a6b5c4d3e2f1098-never-leak";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const primaryLarge = createMockModel({
			provider: "anthropic",
			contextWindow: 1_000_000,
			responses: [{ content: ["primary done"] }],
		});
		const observedTexts: string[] = [];
		const advisorTiny = createMockModel({
			provider: "anthropic",
			contextWindow: 12_000,
			handler: context => {
				const tokenizer = new Tokenizer(advisorTiny);
				expect(countContextOverrun(context, advisorTiny, tokenizer)).toBeUndefined();
				observedTexts.push(
					context.messages
						.map(m =>
							typeof m.content === "string"
								? m.content
								: Array.isArray(m.content)
									? m.content.map(b => ("text" in b ? b.text : "")).join("\n")
									: "",
						)
						.join("\n"),
				);
				return { content: ["ok"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models-8908-toolresult.yml"));
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryLarge, systemPrompt: [], tools: [] },
			streamFn: primaryLarge.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn: advisorTiny.stream,
			obfuscator,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		session.getAdvisorAgent()!.setModel(advisorTiny);

		const giantToolOutput = `tool-head ${secret} ` + "read result line ".repeat(6_000) + ` tool-tail ${secret}`;
		const giantDiff = `diff-head ${secret}\n` + "+added line\n".repeat(4_000) + `diff-tail ${secret}`;
		agent.replaceMessages([
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "big-edit", name: "edit", arguments: { path: "big.ts" } }],
				api: primaryLarge.api,
				provider: primaryLarge.provider,
				model: primaryLarge.id,
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 100,
			} as AgentMessage,
			{
				role: "toolResult",
				toolCallId: "big-edit",
				toolName: "edit",
				content: [{ type: "text", text: giantToolOutput }],
				details: { diff: giantDiff },
				isError: false,
				timestamp: 101,
			} as AgentMessage,
		]);

		await session.prompt("Short trigger after oversized tool result.");

		expect(observedTexts).toHaveLength(1);
		expect(observedTexts[0]!).not.toContain(secret);
		expect(observedTexts[0]!).not.toContain("7a6b5c4d");
		expect(observedTexts[0]!).toContain("→ edit(big.ts)");
	});

	it("preserves compacted advisor summary and fits oversized incoming batch into remaining window (#8908)", async () => {
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models-8908-postcompact.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "compact summary ".repeat(2_000), // ~4k tokens: compacted + retained (~14k total) + ~14k incoming > 24k window
			shortSummary: "short",
			firstKeptEntryId: "msg-6",
			tokensBefore: 22_000,
		});

		const primaryMock = createMockModel({
			provider: "anthropic",
			contextWindow: 1_000_000,
			responses: [{ content: ["primary done"] }],
		});
		const observedOverruns: Array<number | undefined> = [];
		const smallAdvisorMock = createMockModel({
			provider: "anthropic",
			contextWindow: 24_000,
			handler: context => {
				observedOverruns.push(countContextOverrun(context, smallAdvisorMock, new Tokenizer(smallAdvisorMock)));
				return { content: ["advisor ok"] };
			},
		});
		const now = Date.now();
		const seeded: AgentMessage[] = [];
		for (let i = 0; i < 4; i++) {
			seeded.push({ role: "user", content: "seeded prompt ".repeat(200), timestamp: now - 10_000 + i * 2 });
			seeded.push({
				...usageAnchor(smallAdvisorMock, now - 10_000 + i * 2 + 1),
				usage: {
					input: 19_000,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 19_100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		}
		const settings2 = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		const agent2 = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryMock, systemPrompt: [], tools: [] },
			streamFn: primaryMock.stream,
		});
		session = new AgentSession({
			agent: agent2,
			sessionManager: SessionManager.inMemory(),
			settings: settings2,
			modelRegistry,
			advisorStreamFn: smallAdvisorMock.stream,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const liveAdvisor = session.getAdvisorAgent()!;
		liveAdvisor.setModel(smallAdvisorMock);
		liveAdvisor.replaceMessages(seeded);

		await session.prompt("oversized incoming ".repeat(7_000));

		expect(observedOverruns).toEqual([undefined]);
		// Paid compaction summary is preserved while fitBatchToWindow fits incoming into remaining space.
		expect(liveAdvisor.state.messages.some(m => m.role === "compactionSummary")).toBe(true);
	});

	it.each([
		{
			toolName: "read" as const,
			seedEarlierReview: false,
			expectedCompactions: 0,
		},
		{
			toolName: "recall" as const,
			seedEarlierReview: true,
			expectedCompactions: 1,
		},
	])(
		"maintains mid-run context for $toolName loops without overflowing and caps compaction at $expectedCompactions call(s) per review (#8908)",
		async ({ toolName, seedEarlierReview, expectedCompactions }) => {
			const primaryMock = createMockModel({
				provider: "anthropic",
				contextWindow: 1_000_000,
				responses: [{ content: ["small primary turn"] }],
			});
			const observedTokens: number[] = [];
			const observedOverruns: Array<number | undefined> = [];
			let callCount = 0;
			const advisorSmall = createMockModel({
				provider: "anthropic",
				contextWindow: 20_000,
				handler: context => {
					callCount++;
					const tokenizer = new Tokenizer(advisorSmall);
					observedTokens.push(tokenizer.countMessages(context.messages));
					observedOverruns.push(countContextOverrun(context, advisorSmall, tokenizer));
					if (callCount <= 6) {
						return {
							content: [{ type: "toolCall", id: `c-${callCount}`, name: toolName, arguments: { q: callCount } }],
							// Report actual context for evictable read, and hover above compaction threshold for recall.
							usage: {
								input: toolName === "read" ? observedTokens.at(-1)! : 17_500,
								output: 20,
								cacheRead: 0,
								cacheWrite: 0,
							},
						};
					}
					return { content: ["review completed after mid-run maintenance"] };
				},
			});
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join(`models-8908-midrun-${toolName}.yml`));
			vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
			const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
				summary: "mid-run advisor summary",
				shortSummary: "mid-run summary",
				firstKeptEntryId: "msg-0",
				tokensBefore: 18_000,
			});
			const toolParams = type({ q: "number" });
			const customTool: AgentTool<typeof toolParams> = {
				name: toolName,
				label: toolName,
				description: "Mock advisor tool",
				parameters: toolParams,
				execute: async (_id, params) => ({
					content: [
						{
							type: "text",
							text:
								toolName === "read"
									? `page-${params.q} ` + "evidence token ".repeat(900)
									: `recall-${params.q} short hit`,
						},
					],
					details: {},
				}),
			};
			const settings = Settings.isolated({
				"advisor.syncBacklog": "strict",
				"advisor.evictStaleResults": true,
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
			});
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				advisorStreamFn: advisorSmall.stream,
				advisorTools: fixedAdvisorTools(customTool),
			});
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.message.includes("Advisor")) notices.push(event.message);
			});
			expect(session.setAdvisorEnabled(true)).toBe(true);
			const liveAdvisor = session.getAdvisorAgent()!;
			liveAdvisor.setModel(advisorSmall);
			if (seedEarlierReview) {
				const prior = usageAnchor(advisorSmall, Date.now() - 1_000);
				liveAdvisor.state.messages.push(
					{ role: "user", content: "earlier-review-turn", timestamp: Date.now() - 3_000 },
					{ ...prior, timestamp: Date.now() - 2_000, usage: { ...prior.usage, cacheRead: 0, totalTokens: 350 } },
					{ ...prior, usage: { ...prior.usage, cacheRead: 0, totalTokens: 350 } },
				);
			}

			await session.prompt("Small primary update.");

			expect(notices).toHaveLength(0);
			expect(callCount).toBe(7);
			expect(compactSpy).toHaveBeenCalledTimes(expectedCompactions);
			expect(observedOverruns.every(overrun => overrun === undefined)).toBe(true);
			expect(Math.max(...observedTokens)).toBeLessThan(advisorSmall.contextWindow);
		},
	);

	it("rolls back a failed review to reviewStart rather than 0 after mid-run compaction (#8908)", async () => {
		const primaryMock = createMockModel({
			provider: "anthropic",
			contextWindow: 1_000_000,
			responses: [{ content: ["primary turn"] }],
		});
		let callCount = 0;
		const advisorMock = createMockModel({
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW,
			handler: () => {
				callCount++;
				if (callCount === 1) {
					return {
						content: [{ type: "toolCall", id: "missing-1", name: "read", arguments: { path: "missing.ts" } }],
						usage: { input: 200, output: 150, cacheRead: 371_200, totalTokens: 371_550 },
					};
				}
				// Succeeding tool call wasn't terminal; fail loudly with non-retriable 400-like stopReason error.
				return {
					content: [],
					stopReason: "error",
					errorMessage: "400 Bad Request: failed mid-review after compaction",
				};
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models-8908-midrun-rollback.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "mid-review preserved summary",
			shortSummary: "mid-review summary",
			firstKeptEntryId: "msg-1",
			tokensBefore: 371_550,
		});
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 1,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryMock, systemPrompt: [], tools: [] },
			streamFn: primaryMock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn: advisorMock.stream,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const liveAdvisor = session.getAdvisorAgent()!;
		liveAdvisor.setModel(advisorMock);
		const small = usageAnchor(advisorMock, Date.now() - 1_000);
		liveAdvisor.state.messages.push(
			{ role: "user", content: "earlier-review-turn", timestamp: Date.now() - 3_000 },
			{ ...small, timestamp: Date.now() - 2_000, usage: { ...small.usage, cacheRead: 0, totalTokens: 350 } },
			{ ...small, usage: { ...small.usage, cacheRead: 0, totalTokens: 350 } },
		);

		await session.prompt("Current update whose review fails after compaction.");

		// Earlier review memory rolled forward into summary + retained tail, never wiped to [].
		expect(liveAdvisor.state.messages.length).toBeGreaterThan(0);
		expect(liveAdvisor.state.messages[0]?.role).toBe("compactionSummary");
		expect(JSON.stringify(liveAdvisor.state.messages)).toContain("mid-review preserved summary");
		expect(JSON.stringify(liveAdvisor.state.messages)).not.toContain("Current update whose review fails");
	});

	it("does not count prior advisor-history-bounded markers as omitted messages when re-fitted on retry (#8908)", async () => {
		const primaryLarge = createMockModel({
			provider: "anthropic",
			contextWindow: 1_000_000,
			responses: [{ content: ["primary done"] }],
		});
		const observedAttempts: { marker: string; realChunks: number }[] = [];
		let attempt = 0;
		const advisorSmall = createMockModel({
			provider: "anthropic",
			contextWindow: 24_000,
			handler: context => {
				attempt++;
				const markers = context.messages
					.flatMap(m => (Array.isArray(m.content) ? m.content : []))
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map(b => b.text)
					.flatMap(text => text.match(/\[advisor-history-bounded\] [^\n]+/g) ?? []);
				// Attempt 1 has 1 seeded prior user message before the delta; Attempt 2 runs on fresh context.
				const deltaChunks = attempt === 1 ? context.messages.length - 1 : context.messages.length;
				expect(markers).toHaveLength(1);
				observedAttempts.push({ marker: markers[0]!, realChunks: deltaChunks - 1 });
				if (attempt === 1) {
					return {
						content: [],
						stopReason: "error",
						errorMessage: "context_length_exceeded: input exceeds window",
					};
				}
				return { content: ["advisor recovered cleanly"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models-8908-retry-marker.yml"));
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryLarge, systemPrompt: [], tools: [] },
			streamFn: primaryLarge.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorStreamFn: advisorSmall.stream,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const liveAdvisor = session.getAdvisorAgent()!;
		liveAdvisor.setModel(advisorSmall);
		// Seed prior advisor context so attempt 1 is not `contextWasFresh`, allowing one overflowRecovery retry.
		liveAdvisor.state.messages.push({
			role: "user",
			content: "prior advisor review context",
			timestamp: 50,
		} as AgentMessage);

		const history: AgentMessage[] = [];
		for (let i = 1; i <= 26; i++) {
			history.push({
				role: "user",
				content: `Turn ${i}: ` + `step-payload-${i} `.repeat(360),
				timestamp: 100 + i * 2,
			} as AgentMessage);
			history.push({
				role: "assistant",
				content: [{ type: "text", text: `Reply ${i}: ` + `reply-payload-${i} `.repeat(180) }],
				api: primaryLarge.api,
				provider: primaryLarge.provider,
				model: primaryLarge.id,
				usage: {
					input: i * 1500,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: i * 1500 + 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 100 + i * 2 + 1,
			} as AgentMessage);
		}
		// Seed 36 messages (18 user + 18 assistant) before prompt triggers Turn 19 (+2 = 38 real messages).
		agent.replaceMessages(history);
		await session.prompt("Trigger 400 retry bounding.");
		await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true });

		expect(observedAttempts).toHaveLength(2);
		const firstCount = Number(/(\d+) earlier messages/.exec(observedAttempts[0]!.marker)?.[1] ?? "0");
		const secondCount = Number(/(\d+) earlier messages/.exec(observedAttempts[1]!.marker)?.[1] ?? "0");
		// Both passes must account for exact 54 primary messages (26*2 seeded + 2 prompted); old marker is not counted.
		expect(firstCount).toBeGreaterThan(0);
		expect(secondCount).toBeGreaterThan(firstCount);
		expect(firstCount + observedAttempts[0]!.realChunks).toBe(54);
		expect(secondCount + observedAttempts[1]!.realChunks).toBe(54);
	});
});
