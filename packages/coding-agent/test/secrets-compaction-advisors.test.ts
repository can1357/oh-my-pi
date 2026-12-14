import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	NativeCompactionError,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AdvisorNote } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const API_SOURCE = "omp-test/secrets-compaction-advisors";
const SECRET = "synthetic-compaction-advisor-secret-9417";
const PLACEHOLDER_KEY = "Q".repeat(43);
const CONTEXT_WINDOW = 372_000;
const ANCHOR_TOKENS = 371_200 + 200 + 150;

function makeObfuscator() {
	const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }], PLACEHOLDER_KEY);
	return { obfuscator, placeholder: obfuscator.obfuscate(SECRET) };
}

function usageAnchor(model: Model, timestamp: number, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 200,
			output: 150,
			cacheRead: 371_200,
			cacheWrite: 0,
			totalTokens: ANCHOR_TOKENS,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function makeOpenAiV2Model(): Model<"openai-responses"> {
	return buildModel({
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
		remoteCompaction: { enabled: true, v2StreamingEnabled: true },
	});
}

function makeAnthropicNativeModel(): Model<"anthropic-messages"> {
	return buildModel({
		id: "claude-fable-5",
		name: "Claude Fable 5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	});
}

function makePreparation(settings: Partial<CompactionPreparation["settings"]> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [{ role: "user", content: "earlier history", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "recent turn", timestamp: 2 }],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: true, ...settings },
	};
}

describe("compaction and advisor secret boundaries", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-secrets-compaction-advisors-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		try {
			await session?.dispose();
			session = undefined;
		} finally {
			unregisterCustomApis(API_SOURCE);
			vi.restoreAllMocks();
		}
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	it("masks configured secrets in advise notes before persisting to the primary transcript", async () => {
		const { obfuscator, placeholder } = makeObfuscator();
		const primaryMock = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["primary complete"] }],
		});
		const advisorMock = createMockModel({
			provider: "anthropic",
			responses: [
				{
					content: [
						{
							type: "toolCall",
							name: "advise",
							arguments: { note: `Do not hardcode ${SECRET} in config.`, severity: "concern" },
						},
					],
				},
			],
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"advisor.continueSeverity": "blocker",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			obfuscator,
			advisorStreamFn: advisorMock.stream,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.setAdvisorEnabled(true)).toBe(true);

		await session.prompt("check the config change");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		const persistedCards = sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom_message" && entry.customType === "advisor");
		expect(persistedCards.length).toBeGreaterThan(0);
		const persistedSerialized = JSON.stringify(persistedCards);
		expect(persistedSerialized).toContain(placeholder);
		expect(persistedSerialized).not.toContain(SECRET);

		const liveCards = session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "advisor",
		);
		expect(liveCards.length).toBeGreaterThan(0);
		const liveSerialized = JSON.stringify(liveCards);
		expect(liveSerialized).toContain(placeholder);
		expect(liveSerialized).not.toContain(SECRET);
	});

	it("masks configured secrets in nit advise notes routed through the aside queue", async () => {
		const { obfuscator, placeholder } = makeObfuscator();
		const advisorReviewStarted = Promise.withResolvers<void>();
		const releaseAdvisor = Promise.withResolvers<void>();
		const secondTurnStarted = Promise.withResolvers<void>();
		const releaseSecondTurn = Promise.withResolvers<void>();

		let primaryTurn = 0;
		const primaryMock = createMockModel({
			provider: "anthropic",
			handler: async () => {
				primaryTurn++;
				if (primaryTurn === 1) return { content: ["first primary answer"] };
				if (primaryTurn === 2) {
					secondTurnStarted.resolve();
					await releaseSecondTurn.promise;
					return { content: ["second primary answer"] };
				}
				return { content: ["follow-up acknowledged"] };
			},
		});
		let advisorTurn = 0;
		const advisorMock = createMockModel({
			provider: "anthropic",
			handler: async () => {
				advisorTurn++;
				if (advisorTurn === 1) {
					advisorReviewStarted.resolve();
					await releaseAdvisor.promise;
					return {
						content: [
							{
								type: "toolCall",
								name: "advise",
								arguments: { note: `Avoid logging ${SECRET} in debug mode.`, severity: "nit" },
							},
						],
					};
				}
				return { content: [] };
			},
		});

		const sessionManager = SessionManager.inMemory(tempDir.path());
		const settings = Settings.isolated({
			"advisor.syncBacklog": "off",
			"advisor.continueSeverity": "blocker",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			obfuscator,
			advisorStreamFn: advisorMock.stream,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.setAdvisorEnabled(true)).toBe(true);

		const enqueuedAside = Promise.withResolvers<AdvisorNote>();
		const originalEnqueue = session.yieldQueue.enqueue.bind(session.yieldQueue);
		vi.spyOn(session.yieldQueue, "enqueue").mockImplementation((kind, entry) => {
			if (kind === "advisor") enqueuedAside.resolve(entry as AdvisorNote);
			originalEnqueue(kind, entry);
		});

		await session.prompt("first task");
		await advisorReviewStarted.promise;

		const secondPrompt = session.prompt("second task");
		await secondTurnStarted.promise;
		releaseAdvisor.resolve();

		const asideNote = await enqueuedAside.promise;
		expect(asideNote.note).toContain(placeholder);
		expect(asideNote.note).not.toContain(SECRET);

		releaseSecondTurn.resolve();
		await secondPrompt;
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		const persistedBranch = JSON.stringify(sessionManager.getBranch());
		expect(persistedBranch).toContain(placeholder);
		expect(persistedBranch).not.toContain(SECRET);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain(SECRET);
	});

	it("enforces the secret boundary for advisor compaction when AgentSession has no stream overrides", async () => {
		registerMockApi(API_SOURCE);
		const { obfuscator, placeholder } = makeObfuscator();
		const compactionPrompts: string[] = [];
		const isCompaction = (messages: unknown) => JSON.stringify(messages).includes("<conversation>");

		const primaryMock = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["primary complete"] }],
		});
		const advisorMock = createMockModel({
			provider: "anthropic",
			contextWindow: CONTEXT_WINDOW,
			handler: context => {
				const serialized = JSON.stringify(context.messages);
				if (isCompaction(context.messages)) {
					compactionPrompts.push(serialized);
					return { content: [`Advisor compaction summary echoing ${SECRET}`] };
				}
				return { content: ["advisor reviewed update"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 1,
			"contextPromotion.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			modelRoles: { advisor: "anthropic/claude-sonnet-4-5" },
		});
		// Deliberately omit both `sideStreamFn` and `advisorStreamFn` to exercise the
		// unconfigured-stream fallback (`completeWithSecretBoundary` + `completeSimple`).
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			obfuscator,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to be active");

		advisor.setModel(advisorMock);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([advisorMock]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		advisor.state.messages.push(
			{ role: "user", content: `Investigate leak of ${SECRET}`, timestamp: Date.now() - 3_000 },
			usageAnchor(advisorMock, Date.now() - 2_000, `Checked ${SECRET}`),
			{ role: "user", content: "retained advisor message", timestamp: Date.now() - 1_000 },
		);

		await session.prompt("trigger advisor compaction");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		expect(compactionPrompts.length).toBeGreaterThan(0);
		expect(compactionPrompts.some(text => text.includes(placeholder))).toBe(true);
		expect(compactionPrompts.every(text => !text.includes(SECRET))).toBe(true);

		const summaryMessage = advisor.state.messages[0];
		expect(summaryMessage?.role).toBe("compactionSummary");
		const serializedSummary = JSON.stringify(summaryMessage);
		expect(serializedSummary).toContain(placeholder);
		expect(serializedSummary).not.toContain(SECRET);
		expect(JSON.stringify(advisor.state.messages)).not.toContain(SECRET);
	});

	it("masks primary compaction output when AgentSession has no sideStreamFn override", async () => {
		registerMockApi(API_SOURCE);
		const { obfuscator, placeholder } = makeObfuscator();
		const compactionPrompts: string[] = [];
		const isCompaction = (messages: unknown) => JSON.stringify(messages).includes("<conversation>");

		const primaryMock = createMockModel({
			provider: "anthropic",
			contextWindow: 100_000,
			handler: context => {
				const serialized = JSON.stringify(context.messages);
				if (isCompaction(context.messages)) {
					compactionPrompts.push(serialized);
					return { content: [`Primary compaction summary echoing ${SECRET}`] };
				}
				return { content: ["primary turn reply"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 1,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		// Deliberately omit `sideStreamFn` so `AgentSession.#sideStreamFn` wraps raw `streamSimple`.
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry,
			obfuscator,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([primaryMock]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");

		await session.prompt(`Rotate ${SECRET} now`);
		await session.prompt("follow up question");

		const result = await session.compact();

		expect(compactionPrompts.length).toBeGreaterThan(0);
		expect(compactionPrompts.some(text => text.includes(placeholder))).toBe(true);
		expect(compactionPrompts.every(text => !text.includes(SECRET))).toBe(true);
		expect(result.summary).toContain(placeholder);
		expect(result.summary).not.toContain(SECRET);
		if (result.shortSummary) expect(result.shortSummary).not.toContain(SECRET);

		const persistedCompactions = sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(persistedCompactions).toHaveLength(1);
		expect(JSON.stringify(persistedCompactions[0])).toContain(placeholder);
		expect(JSON.stringify(persistedCompactions[0])).not.toContain(SECRET);
	});

	it("sanitizes V2 HTTP error bodies and fallback catch logs even when V1 fallback succeeds", async () => {
		const { obfuscator, placeholder } = makeObfuscator();
		const model = makeOpenAiV2Model();
		const warnCalls: unknown[][] = [];
		vi.spyOn(logger, "warn").mockImplementation((...args: unknown[]) => {
			warnCalls.push(args);
		});

		const fetchImpl: FetchImpl = async input => {
			const url = String(input);
			if (url.endsWith("/responses")) {
				return new Response(JSON.stringify({ error: { message: `V2 rejected ${SECRET}` } }), {
					status: 400,
					statusText: "Bad Request",
					headers: { "content-type": "application/json" },
				});
			}
			if (url.endsWith("/responses/compact")) {
				return Response.json({
					output: [{ type: "compaction", encrypted_content: "enc-v1-fallback" }],
				});
			}
			throw new Error(`Unexpected compaction URL: ${url}`);
		};

		const result = await compact(makePreparation(), model, "openai-test-key", undefined, undefined, {
			fetch: fetchImpl,
			maskError: text => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
		});

		expect(result.preserveData).toBeDefined();
		expect(warnCalls.some(args => args[0] === "V2 remote compaction failed")).toBe(true);
		expect(
			warnCalls.some(args => args[0] === "OpenAI V2 remote compaction failed, falling back to V1 remote compaction"),
		).toBe(true);
		const serializedLogs = JSON.stringify(warnCalls);
		expect(serializedLogs).toContain(placeholder);
		expect(serializedLogs).not.toContain(SECRET);
	});

	it("sanitizes native compaction logs through SessionMaintenance while preserving error classification", async () => {
		const { obfuscator, placeholder } = makeObfuscator();
		const v2Model = makeOpenAiV2Model();
		const turnMock = createMockModel({
			provider: "openai",
			responses: [
				{ content: ["turn 1"] },
				{ content: ["turn 2"] },
				{ content: ["soft fallback summary"] },
				{ content: ["short summary"] },
				{ content: ["continued"] },
			],
		});
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.remoteStreamingV2Enabled": true,
			"compaction.keepRecentTokens": 1,
			"contextPromotion.enabled": false,
			"retry.enabled": true,
			"todo.enabled": false,
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "openai-test-key",
				initialState: { model: v2Model, systemPrompt: [], tools: [] },
				streamFn: turnMock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry,
			obfuscator,
			sideStreamFn: turnMock.stream,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([v2Model]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("openai-test-key");
		vi.spyOn(session.agent, "continue").mockResolvedValue();

		await session.prompt("first turn");
		await session.prompt("second turn");

		const warnCalls: unknown[][] = [];
		vi.spyOn(logger, "warn").mockImplementation((...args: unknown[]) => {
			warnCalls.push(args);
		});
		const urls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async input => {
				const url = String(input);
				urls.push(url);
				if (url.endsWith("/responses")) {
					return new Response(JSON.stringify({ error: { message: `V2 transport rejected ${SECRET}` } }), {
						status: 400,
						statusText: "Bad Request",
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(JSON.stringify({ error: { message: `V1 rejected ${SECRET}` } }), {
					status: 400,
					statusText: "Bad Request",
					headers: { "content-type": "application/json" },
				});
			}),
		);

		const end = Promise.withResolvers<{ aborted: boolean; result: unknown; errorMessage?: string }>();
		session.subscribe(event => {
			if (event.type !== "auto_compaction_end") return;
			if (!event.aborted && (event.result !== undefined || event.skipped === true)) {
				end.resolve({ aborted: event.aborted, result: event.result, errorMessage: event.errorMessage });
			}
		});

		const thresholdMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Done." }],
			api: v2Model.api,
			provider: v2Model.provider,
			model: v2Model.id,
			stopReason: "stop",
			usage: {
				input: 390_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 390_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message: thresholdMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [thresholdMessage] });

		const outcome = await end.promise;

		expect(outcome.aborted).toBe(false);
		expect(outcome.result).toBeDefined();
		expect(urls.some(url => url.endsWith("/responses"))).toBe(true);
		expect(urls.some(url => url.endsWith("/responses/compact"))).toBe(true);
		expect(
			warnCalls.some(args => args[0] === "OpenAI V2 remote compaction failed, falling back to V1 remote compaction"),
		).toBe(true);
		expect(warnCalls.some(args => args[0] === "OpenAI remote compaction failed")).toBe(true);
		// Reached only when SessionMaintenance's error redaction preserves NativeCompactionError and transportRetried.
		expect(
			warnCalls.some(args => args[0] === "Provider-native auto-compaction failed, advancing to the next method"),
		).toBe(true);
		const serializedLogs = JSON.stringify(warnCalls);
		expect(serializedLogs).toContain(placeholder);
		expect(serializedLogs).not.toContain(SECRET);
	});

	it("sanitizes Anthropic native compaction failure logs while preserving auth classification on the thrown error", async () => {
		const { obfuscator, placeholder } = makeObfuscator();
		const model = makeAnthropicNativeModel();
		const warnCalls: unknown[][] = [];
		vi.spyOn(logger, "warn").mockImplementation((...args: unknown[]) => {
			warnCalls.push(args);
		});

		let thrown: unknown;
		try {
			await compact(makePreparation({ remoteStreamingV2Enabled: false }), model, "test-key", undefined, undefined, {
				maskError: text => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
				oneshotRetry: false,
				completeImpl: async () => ({
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					errorMessage: `Anthropic auth rejected ${SECRET}`,
					errorStatus: 401,
					timestamp: Date.now(),
				}),
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(NativeCompactionError);
		const nativeErr = thrown as NativeCompactionError;
		expect(AIError.is(AIError.classify(nativeErr.cause, model.api), AIError.Flag.AuthFailed)).toBe(true);
		expect(warnCalls.some(args => args[0] === "Anthropic server-side compaction failed")).toBe(true);
		const serializedLogs = JSON.stringify(warnCalls);
		expect(serializedLogs).toContain(placeholder);
		expect(serializedLogs).not.toContain(SECRET);
	});
});
