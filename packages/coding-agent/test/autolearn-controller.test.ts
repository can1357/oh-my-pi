import { describe, expect, it, mock as spyFunction } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentOptions, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	FetchImpl,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
	Usage,
} from "@oh-my-pi/pi-ai";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { ResponseInput, ResponseOutputItem } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AutoLearnController, buildAutoLearnInstructions } from "@oh-my-pi/pi-coding-agent/autolearn/controller";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type AutoLearnCaptureRunnerOptions,
	type AutoLearnCaptureStop,
	createAutoLearnCaptureRunner,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { restoreEnvValue } from "./helpers/settings-test-state";

import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";

class FakeSession {
	readonly listeners: Array<(event: AgentSessionEvent) => void> = [];
	readonly captures: string[] = [];
	planEnabled = false;
	goalEnabled = false;
	captureGate: Promise<void> | undefined;
	captureError: Error | undefined;

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.push(listener);
		return () => {};
	}

	async capture(content: string): Promise<void> {
		this.captures.push(content);
		const gate = this.captureGate;
		const error = this.captureError;
		if (gate) await gate;
		if (error) throw error;
	}

	getPlanModeState(): { enabled: boolean } | undefined {
		return this.planEnabled ? { enabled: true } : undefined;
	}

	getGoalModeState(): { enabled: boolean } | undefined {
		return this.goalEnabled ? { enabled: true } : undefined;
	}

	emit(event: AgentSessionEvent): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const listener of [...this.listeners]) listener(event);
	}

	agentStart(): void {
		this.emit({ type: "agent_start" });
	}

	turn(n: number, messages: AgentMessage[] = []): void {
		for (let i = 0; i < n; i++) {
			this.emit({ type: "tool_execution_end", toolCallId: `t${i}`, toolName: "read", result: null });
		}
		this.emit({ type: "agent_end", messages });
	}
}

function attach(session: FakeSession, settings: Settings): void {
	new AutoLearnController({
		session: session as unknown as AgentSession,
		settings,
		capture: content => session.capture(content),
	});
}

function makeSession(overrides: Record<string, unknown> = {}): FakeSession {
	const session = new FakeSession();
	attach(session, Settings.isolated({ "autolearn.enabled": true, "autolearn.autoContinue": true, ...overrides }));
	return session;
}

async function settleCaptures(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function sse(events: object[]): Response {
	return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

function googleInteractionsModel(): Model<"google-generative-ai"> {
	return buildModel({
		id: "gemini-3.5-flash",
		name: "Gemini 3.5 Flash",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8_192,
	});
}

function storedAssistant(responseId: string): AssistantMessage {
	return {
		role: "assistant",
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-3.5-flash",
		content: [{ type: "text", text: "Primary answer" }],
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: 2,
		responseId,
		providerPayload: { type: "openaiResponsesHistory", items: [{ id: "primary-native-item" }] },
	};
}

function interactionsResponse(): Response {
	const events = [
		{ event_type: "interaction.created", interaction: { id: "capture-interaction", status: "in_progress" } },
		{ event_type: "step.start", index: 0, step: { type: "model_output" } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: "Captured." } },
		{ event_type: "step.stop", index: 0 },
		{
			event_type: "interaction.completed",
			interaction: {
				id: "capture-interaction",
				status: "completed",
				usage: { total_input_tokens: 10, total_output_tokens: 2, total_tokens: 12 },
			},
		},
	];
	return sse(events);
}

describe("AutoLearnController", () => {
	it("needs autoContinue and resets counts per turn", () => {
		const passive = makeSession({ "autolearn.autoContinue": false });
		passive.turn(5);
		expect(passive.captures).toHaveLength(0);
		const active = makeSession();
		active.turn(4);
		active.turn(3);
		expect(active.captures).toHaveLength(0);
		active.turn(5);
		expect(active.captures).toHaveLength(1);
	});

	it("discards plan-mode tool calls rather than leaking them into the next turn", () => {
		const session = makeSession();
		session.planEnabled = true;
		session.turn(5);
		session.planEnabled = false;
		session.turn(1);
		expect(session.captures).toHaveLength(0);
	});

	it("stops auto-continuing when disabled mid-session and discards skipped calls", () => {
		const session = new FakeSession();
		const settings = Settings.isolated({ "autolearn.autoContinue": true });
		cfgAutolearnEnabled.set(settings, true);
		attach(session, settings);
		session.turn(5);
		expect(session.captures).toHaveLength(1);
		cfgAutolearnEnabled.set(settings, false);
		session.turn(5);
		expect(session.captures).toHaveLength(1);
		cfgAutolearnEnabled.set(settings, true);
		session.turn(1);
		expect(session.captures).toHaveLength(1);
	});

	it.each(["active", "completed"] as const)(
		"does not nudge a %s goal turn or suppress the next ordinary turn",
		goal => {
			const session = makeSession();
			session.goalEnabled = true;
			if (goal === "completed") {
				session.agentStart();
				session.goalEnabled = false;
			}
			session.turn(5);
			expect(session.captures).toHaveLength(0);
			session.goalEnabled = false;
			session.agentStart();
			session.turn(5);
			expect(session.captures).toHaveLength(1);
		},
	);

	it.each([true, false])("coalesces only eligible stops during capture (eligible=%s)", async eligible => {
		const session = makeSession();
		const release = Promise.withResolvers<void>();
		session.captureGate = release.promise;
		session.turn(5);
		session.turn(eligible ? 5 : 4);
		session.turn(eligible ? 5 : 4);
		expect(session.captures).toHaveLength(1);
		session.captureGate = undefined;
		release.resolve();
		await settleCaptures();
		expect(session.captures).toHaveLength(eligible ? 2 : 1);
		session.turn(5);
		await settleCaptures();
		expect(session.captures).toHaveLength(eligible ? 3 : 2);
	});

	it("clears the in-flight guard after failure", async () => {
		const session = makeSession();
		session.captureError = new Error("capture failed");
		session.turn(5);
		await settleCaptures();
		session.captureError = undefined;
		session.turn(5);
		await settleCaptures();
		expect(session.captures).toHaveLength(2);
	});

	it("uses a configured minimum but does not capture aborted turns", () => {
		const session = makeSession({ "autolearn.minToolCalls": 2 });
		const aborted: AssistantMessage = { ...storedAssistant("partial"), stopReason: "aborted" };
		session.turn(2, [aborted]);
		expect(session.captures).toHaveLength(0);
		session.turn(2);
		expect(session.captures).toHaveLength(1);
	});
});

describe("isolated auto-learn capture", () => {
	const text = (text: string) => [{ type: "text" as const, text }];
	const manageSkillTool = tool("manage_skill", "Manage reusable skills");
	const readTool = tool("read", "Read files");

	function tool(name: string, description: string, overrides: Partial<AgentTool> = {}): AgentTool {
		return {
			name,
			label: name,
			description,
			parameters: type({}),
			execute: async () => ({ content: text("captured") }),
			...overrides,
		};
	}

	function source(model: Model, tools: AgentTool[], options?: AgentOptions, messages: AgentMessage[] = []): Agent {
		return new Agent({
			initialState: { model, systemPrompt: ["Primary system prompt"], tools, messages },
			convertToLlm,
			...options,
		});
	}

	type CaptureOptions = Partial<
		Pick<AutoLearnCaptureRunnerOptions, "onSkillMutated" | "onCaptureStopped" | "createSessionId" | "settings">
	> & {
		onCreate?: (options: AgentOptions) => void;
	};
	function captureRunner(
		streamFn: StreamFn,
		sourceAgent: Agent,
		tools = [manageSkillTool],
		{ onCreate, ...options }: CaptureOptions = {},
	) {
		return createAutoLearnCaptureRunner({
			sourceAgent,
			settings: Settings.isolated(),
			captureTools: () => tools,
			createAgent: agentOptions => {
				onCreate?.(agentOptions);
				return new Agent({ ...agentOptions, convertToLlm, streamFn });
			},
			...options,
		});
	}

	/** What a provider serializes from a request's tools: the wire fields of `Tool`, in order. */
	function wireView(tools: readonly Tool[] | undefined): string {
		return JSON.stringify(
			(tools ?? []).map(t => ({
				name: t.name,
				description: t.description,
				parameters: t.parameters,
				strict: t.strict,
				deferLoading: t.deferLoading,
				customFormat: t.customFormat,
				customWireName: t.customWireName,
				native: t.native,
				examples: t.examples,
			})),
		);
	}

	it("advertises the primary turn's tool list byte for byte, so the capture request reuses its prompt cache", async () => {
		const mock = createMockModel({
			responses: [{ content: ["Primary answer."] }, { content: ["Nothing to keep."] }],
		});
		const readTool: AgentTool = { ...tool("read", "Read files"), intent: "require" };
		const learnTool = tool("learn", "Remember a fact");
		const sourceAgent = source(mock, [readTool, learnTool, manageSkillTool], {
			streamFn: mock.stream,
			sessionId: "primary-session",
			promptCacheKey: "primary-cache",
		});
		await sourceAgent.prompt("Earlier task");
		const runCapture = captureRunner(mock.stream, sourceAgent, [learnTool, manageSkillTool]);

		await runCapture("Automated capture prompt");

		expect(mock.calls).toHaveLength(2);
		const [primary, capture] = mock.calls;
		expect(wireView(capture?.context.tools)).toBe(wireView(primary?.context.tools));
		expect(capture?.context.tools?.map(t => t.name)).toEqual(["read", "learn", "manage_skill"]);
		// Routed to the primary prompt's cache, under its own provider session (#10869).
		expect(primary?.options?.promptCacheKey).toBe("primary-cache");
		expect(capture?.options?.promptCacheKey).toBe("primary-cache");
		expect(capture?.options?.sessionId).not.toBe("primary-session");
	});

	it("advertises the primary's pinned tool specs while a live tool change is held", async () => {
		const mock = createMockModel({
			responses: [{ content: ["Primary answer."] }, { content: ["Nothing to keep."] }],
		});
		const liveRead = tool("read", "Read files");
		const sourceAgent = source(mock, [liveRead, manageSkillTool], { streamFn: mock.stream });
		sourceAgent.commitWireTools();
		await sourceAgent.prompt("Earlier task");
		// A held change: the live spec moved, the primary's committed head did not.
		liveRead.description = "Read files, reshaped by a setting";
		const runCapture = captureRunner(mock.stream, sourceAgent, [manageSkillTool]);

		await runCapture("Automated capture prompt");

		const [primary, capture] = mock.calls;
		expect(wireView(capture?.context.tools)).toBe(wireView(primary?.context.tools));
		expect(capture?.context.tools?.find(t => t.name === "read")?.description).toBe("Read files");
	});

	it("refuses a call to a non-capture tool without running any of its code", async () => {
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call_read", name: "read", arguments: {} }] },
				{ content: ["Stopping."] },
			],
		});
		const execute = spyFunction(async () => ({ content: text("file contents") }));
		const openArgStream = spyFunction(() => undefined);
		const blockedRead = { ...readTool, execute, openArgStream };
		const sourceAgent = source(mock, [blockedRead, manageSkillTool]);
		const runCapture = captureRunner(mock.stream, sourceAgent, [manageSkillTool]);

		await runCapture("Automated capture prompt");

		expect(execute).not.toHaveBeenCalled();
		expect(openArgStream).not.toHaveBeenCalled();
		const followUp = mock.calls[1]?.context.messages ?? [];
		const refusal = followUp.find((m): m is ToolResultMessage => m.role === "toolResult");
		expect(refusal?.toolName).toBe("read");
		expect(refusal?.isError).toBe(true);
		expect(JSON.stringify(refusal?.content)).toContain("auto-learn capture");
		expect(JSON.stringify(refusal?.content)).not.toContain("file contents");
	});

	it("reports each completed skill mutation of the capture turn and nothing else", async () => {
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call_create", name: "manage_skill", arguments: { name: "fresh" } },
						{ type: "toolCall", id: "call_shadow", name: "manage_skill", arguments: { name: "authored" } },
						{ type: "toolCall", id: "call_learn", name: "learn", arguments: { name: "kept" } },
						{ type: "toolCall", id: "call_lesson", name: "learn", arguments: {} },
					],
				},
				{ content: ["Stopping."] },
			],
		});
		const manage = {
			...manageSkillTool,
			parameters: type({ name: "string" }),
			execute: async (_id: string, { name }: { name: string }) => ({
				content: text("create skill"),
				isError: name === "authored",
				details: { action: "create", name, shadowed: name === "authored" },
			}),
		} as AgentTool;
		const learnTool = tool("learn", "Remember a fact", {
			parameters: type({ "name?": "string" }),
			execute: async (_id, params) => ({
				content: text("record lesson"),
				details: { skill: (params as { name?: string }).name ?? null, action: "update" },
			}),
		});
		const sourceAgent = source(mock, [learnTool, manage]);
		const mutations: Array<{ name: string; action: string }> = [];
		const runCapture = captureRunner(mock.stream, sourceAgent, [learnTool, manage], {
			onSkillMutated: mutation => mutations.push(mutation),
		});

		await runCapture("Automated capture prompt");

		expect(mutations).toEqual([
			{ name: "fresh", action: "create" },
			{ name: "kept", action: "update" },
		]);
	});

	const replayCases: ReadonlyArray<{
		label: string;
		api: "openai-responses" | "openrouter";
		history: "native" | "native-payload-only" | "signature-only" | "cross-model" | "encrypted-reasoning-floor";
		connectionBound: boolean;
		sourceCold?: boolean;
		expectSourceReasoning: boolean;
	}> = [
		{
			label: "openai-responses native history (payload-only, resumed session)",
			api: "openai-responses",
			history: "native-payload-only",
			connectionBound: false,
			expectSourceReasoning: true,
		},
		{
			label: "openrouter responses native history",
			api: "openrouter",
			history: "native",
			connectionBound: false,
			expectSourceReasoning: true,
		},
		{
			label: "openai-responses signature-only history",
			api: "openai-responses",
			history: "signature-only",
			connectionBound: false,
			expectSourceReasoning: true,
		},
		{
			label: "openai-responses cross-model history",
			api: "openai-responses",
			history: "cross-model",
			connectionBound: false,
			expectSourceReasoning: false,
		},
		{
			label: "openai-responses connection-bound native history",
			api: "openai-responses",
			history: "native",
			connectionBound: true,
			expectSourceReasoning: false,
		},
		{
			label: "openai-responses closed cold primary state",
			api: "openai-responses",
			history: "native",
			connectionBound: false,
			sourceCold: true,
			expectSourceReasoning: false,
		},
		{
			label: "openai-responses encrypted-reasoning floor across models",
			api: "openai-responses",
			history: "encrypted-reasoning-floor",
			connectionBound: false,
			expectSourceReasoning: false,
		},
	];
	for (const { label, api, history, connectionBound, sourceCold, expectSourceReasoning } of replayCases) {
		it(`keeps inherited ${label} aligned with primary and stable after a capture tool round`, async () => {
			const baseModel = buildModel({
				id: "gpt-5-mini",
				name: "Capture test",
				api,
				provider: "capture-test",
				baseUrl: "https://example.invalid/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			});
			const model = connectionBound
				? {
						...baseModel,
						compat: { ...baseModel.compat, connectionBoundNativeHistory: true },
					}
				: baseModel;
			const sourceReasoning = {
				type: "reasoning" as const,
				id: "rs_source",
				encrypted_content: "enc_source",
				summary: [],
			};
			const sourceMessageItem = {
				type: "message" as const,
				id: "msg_source",
				role: "assistant" as const,
				status: "completed" as const,
				phase: "commentary" as const,
				content: [{ type: "output_text" as const, text: "Checking source", annotations: [] }],
			};
			const sourceToolCallItem = {
				type: "function_call" as const,
				id: "fc_source",
				call_id: "call_read",
				name: "read",
				arguments: "{}",
			};
			const sourceAssistant: AssistantMessage = {
				role: "assistant",
				api,
				provider: model.provider,
				model: history === "cross-model" ? "other-model" : model.id,
				content: [
					{
						type: "thinking",
						thinking: "Source reasoning",
						thinkingSignature: history === "native-payload-only" ? undefined : JSON.stringify(sourceReasoning),
					},
					{
						type: "text",
						text: "Checking source",
						textSignature: JSON.stringify({ v: 1, id: "msg_source", phase: "commentary" }),
					},
					{ type: "toolCall", id: "call_read|fc_source", name: "read", arguments: {} },
				],
				responseId: "response_source",
				providerPayload:
					history === "signature-only"
						? undefined
						: createOpenAIResponsesHistoryPayload(model.provider, [
								sourceReasoning,
								sourceMessageItem,
								sourceToolCallItem,
							]),
				usage: ZERO_USAGE,
				stopReason: "toolUse",
				timestamp: 2,
			};
			const learnTool = tool("learn", "Record a lesson");
			let learned = 0;
			learnTool.execute = async () => {
				learned++;
				return { content: [{ type: "text", text: "Lesson recorded" }] };
			};
			const sourceProviderState = new Map<string, ProviderSessionState>();
			const sourceUserMessage: AgentMessage = {
				role: "user",
				content: "Inspect source",
				providerPayload:
					history === "signature-only"
						? undefined
						: createOpenAIResponsesHistoryPayload(model.provider, [
								{
									type: "message",
									role: "user",
									content: [{ type: "input_text", text: "Inspect source (native)" }],
								},
							]),
				timestamp: 1,
			};
			const recoveryMessages: AgentMessage[] = [];
			if (history === "encrypted-reasoning-floor") {
				// The marker suppresses earlier blobs only; later same-model history must still replay.
				const floorPayload = createOpenAIResponsesHistoryPayload(model.provider, [
					{
						type: "message",
						id: "msg_floor",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Recovered without refused reasoning", annotations: [] }],
					},
				]);
				floorPayload.encryptedReasoningFloor = true;
				const freshReasoning = {
					...sourceReasoning,
					id: "rs_fresh",
					encrypted_content: "enc_fresh",
				};
				recoveryMessages.push(
					{ role: "user", content: "Try another model", timestamp: 4 },
					{
						role: "assistant",
						api,
						provider: model.provider,
						model: "other-model",
						content: [{ type: "text", text: "Recovered without refused reasoning" }],
						providerPayload: floorPayload,
						usage: ZERO_USAGE,
						stopReason: "stop",
						timestamp: 5,
					},
					{ role: "user", content: "Switch back", timestamp: 6 },
					{
						role: "assistant",
						api,
						provider: model.provider,
						model: model.id,
						content: [
							{
								type: "thinking",
								thinking: "Fresh reasoning",
								thinkingSignature: JSON.stringify(freshReasoning),
							},
							{ type: "text", text: "Fresh answer" },
						],
						providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
							freshReasoning,
							{
								type: "message",
								id: "msg_fresh",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "Fresh answer", annotations: [] }],
							},
						]),
						usage: ZERO_USAGE,
						stopReason: "stop",
						timestamp: 7,
					},
				);
			}
			const sourceAgent = source(model, [readTool, learnTool], { providerSessionState: sourceProviderState }, [
				sourceUserMessage,
				sourceAssistant,
				{
					role: "toolResult",
					toolCallId: "call_read|fc_source",
					toolName: "read",
					content: text("Source inspected"),
					isError: false,
					timestamp: 3,
				},
				...recoveryMessages,
			]);
			const original = structuredClone(sourceAgent.state.messages);
			type RecordedRequest = {
				input: ResponseInput;
				tools: unknown;
				instructions: unknown;
				prompt_cache_key: string;
			};
			const captureReasoning: ResponseOutputItem = {
				...sourceReasoning,
				id: "rs_capture",
				encrypted_content: "enc_capture",
			};
			const makeFetch = (target: RecordedRequest[]): FetchImpl => {
				const fn: FetchImpl = async (_input, init) => {
					target.push(JSON.parse(String(init?.body)));
					const items: ResponseOutputItem[] =
						target.length === 1
							? [
									captureReasoning,
									{
										type: "function_call",
										id: "fc_learn",
										call_id: "call_learn",
										name: "learn",
										arguments: "{}",
									},
								]
							: [
									{
										type: "message",
										id: "msg_capture",
										role: "assistant",
										status: "completed",
										content: [{ type: "output_text", text: "Captured", annotations: [] }],
									},
								];
					const events = [
						{ type: "response.created", response: { id: `response_capture_${target.length}` } },
						...items.flatMap((item, output_index) => [
							{ type: "response.output_item.added", output_index, item },
							{ type: "response.output_item.done", output_index, item },
						]),
						{
							type: "response.completed",
							response: { id: `response_capture_${target.length}`, status: "completed", output: items },
						},
					];
					return sse(events);
				};
				return Object.assign(fn, { preconnect: fetch.preconnect });
			};
			const primaryRequests: RecordedRequest[] = [];
			const primaryFetch = makeFetch(primaryRequests);
			const runPrimary = () =>
				streamOpenAIResponses(
					model as Model<"openai-responses">,
					{
						systemPrompt: sourceAgent.state.systemPrompt,
						messages: convertToLlm([
							...sourceAgent.state.messages,
							{
								role: "user",
								content: "Follow-up prompt",
								timestamp: history === "encrypted-reasoning-floor" ? 8 : 4,
							},
						]),
					},
					{
						apiKey: "test-key",
						fetch: primaryFetch,
						providerSessionState: sourceProviderState,
						statefulResponses: false,
					},
				).result();
			if (sourceCold) {
				await runPrimary();
				for (const state of sourceProviderState.values()) state.close();
				primaryRequests.length = 0;
			} else {
				await runPrimary();
			}
			const requests: RecordedRequest[] = [];
			const fetchMock = makeFetch(requests);
			const runCapture = captureRunner(
				(_model, context, options) =>
					streamOpenAIResponses(model as Model<"openai-responses">, context, {
						...options,
						apiKey: "test-key",
						fetch: fetchMock,
						statefulResponses: false,
					}),
				sourceAgent,
				[learnTool, manageSkillTool],
			);
			const env = "PI_OPENROUTER_RESPONSES";
			const previous = Bun.env[env];
			if (api === "openrouter") Bun.env[env] = "1";
			try {
				await runCapture("Record the lesson");
			} finally {
				if (api === "openrouter") restoreEnvValue(env, previous);
			}
			if (sourceCold) {
				await runPrimary();
			}
			expect(primaryRequests).toHaveLength(1);
			expect(requests).toHaveLength(2);
			const [primary] = primaryRequests;
			const [first, second] = requests;
			expect(second.input.slice(0, first.input.length)).toEqual(first.input);
			expect(second.tools).toEqual(first.tools);
			expect(second.instructions).toEqual(first.instructions);
			expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
			if (expectSourceReasoning) {
				expect(first.input.slice(0, -1)).toEqual(primary.input.slice(0, -1));
				expect(first.input).toContainEqual(
					expect.objectContaining({
						type: "reasoning",
						encrypted_content: "enc_source",
						summary: [],
					}),
				);
				if (history !== "signature-only") {
					expect(JSON.stringify(first.input)).toContain("Inspect source (native)");
				}
			} else {
				expect(JSON.stringify(second.input)).not.toContain("enc_source");
				if (sourceCold || history === "cross-model" || history === "encrypted-reasoning-floor") {
					expect(first.input.slice(0, -1)).toEqual(primary.input.slice(0, -1));
				}
				if (connectionBound || sourceCold) {
					expect(JSON.stringify(first.input)).not.toContain("Inspect source (native)");
				}
				if (history === "encrypted-reasoning-floor") {
					expect(JSON.stringify(primary.input)).not.toContain("enc_source");
					expect(JSON.stringify(first.input)).not.toContain("enc_source");
					expect(first.input).toContainEqual(
						expect.objectContaining({
							type: "reasoning",
							encrypted_content: "enc_fresh",
							summary: [],
						}),
					);
				}
			}
			expect(second.input.slice(first.input.length)).toContainEqual(
				expect.objectContaining({
					type: "reasoning",
					encrypted_content: "enc_capture",
					summary: [],
				}),
			);
			expect(second.input).toContainEqual({
				type: "function_call_output",
				call_id: "call_learn",
				output: "Lesson recorded",
			});
			if (history !== "cross-model") {
				expect(first.input).toContainEqual(expect.objectContaining({ role: "assistant", phase: "commentary" }));
			}
			expect(learned).toBe(1);
			expect(sourceAgent.state.messages).toEqual(original);
		});
	}

	it("advertises the primary tools and sends full Google context without the primary anchor", async () => {
		const model = googleInteractionsModel();
		const primaryAssistant = storedAssistant("primary-interaction");
		const sourceProviderState = new Map<string, ProviderSessionState>();
		const sourceAgent = source(model, [readTool, manageSkillTool], { providerSessionState: sourceProviderState }, [
			{ role: "user", content: "Earlier task", timestamp: 1 },
			primaryAssistant,
		]);
		const queuedUserMessage: AgentMessage = {
			role: "user",
			content: "Concurrent user correction",
			timestamp: 3,
		};
		sourceAgent.steer(queuedUserMessage);
		let primaryEvents = 0;
		sourceAgent.subscribe(() => primaryEvents++);

		let requestBody = "";
		const fetchMock: FetchImpl = async (_input, init) => {
			requestBody = String(init?.body ?? "");
			return interactionsResponse();
		};
		Object.assign(fetchMock, { preconnect: fetch.preconnect });
		let captureOptions: AgentOptions | undefined;
		const runCapture = captureRunner(
			(_model, context, options) =>
				streamGoogle(model, context, { ...options, apiKey: "test-key", fetch: fetchMock }),
			sourceAgent,
			[manageSkillTool],
			{
				onCreate: options => {
					captureOptions = options;
				},
			},
		);
		await runCapture("Automated capture prompt");

		expect(captureOptions?.sessionId).not.toBe(sourceAgent.sessionId);
		expect(captureOptions?.providerSessionState).not.toBe(sourceProviderState);
		expect(captureOptions?.providerSessionState?.size).toBe(0);
		const detached = captureOptions?.initialState?.messages?.find(message => message.role === "assistant");
		expect(detached?.responseId).toBeUndefined();
		expect(detached?.providerPayload).toBeUndefined();
		expect(requestBody).not.toContain("previous_interaction_id");
		expect(requestBody).toContain("Earlier task");
		expect(requestBody).toContain("Automated capture prompt");
		expect(requestBody).toContain("manage_skill");
		expect(requestBody).not.toContain('"name":"learn"');
		expect(requestBody).toContain('"name":"read"');
		expect(sourceAgent.state.messages).toHaveLength(2);
		const sourceAssistant = sourceAgent.state.messages.find(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(sourceAssistant?.responseId).toBe("primary-interaction");
		expect(sourceAgent.peekSteeringQueue()).toEqual([queuedUserMessage]);
		expect(primaryEvents).toBe(0);
	});

	it("keeps source credentials and account metadata while using a fresh transport session", async () => {
		const captureMock = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["Captured."] }],
		});
		const credentialsBySession = new Map([
			["primary-affinity", "primary-key"],
			["capture-transport", "other-key"],
		]);
		const accountsBySession = new Map([
			["primary-affinity", "account-primary"],
			["capture-transport", "account-other"],
		]);
		const resolvedAffinities: string[] = [];
		const sourceAgent = new Agent({
			sessionId: "primary-affinity",
			getApiKey: () => async () => {
				const affinity = sourceAgent.sessionId ?? "";
				resolvedAffinities.push(affinity);
				return credentialsBySession.get(affinity);
			},
			initialState: { model: captureMock, systemPrompt: ["Test"], tools: [manageSkillTool] },
		});
		sourceAgent.setMetadataResolver(() => {
			const account = accountsBySession.get(sourceAgent.sessionId ?? "");
			return account ? { user_id: account } : undefined;
		});
		const runCapture = captureRunner(captureMock.stream, sourceAgent, [manageSkillTool], {
			createSessionId: () => "capture-transport",
		});

		await runCapture("Capture with source affinity");

		expect(captureMock.calls[0]?.options?.sessionId).toBe("capture-transport");
		expect(resolvedAffinities).toEqual(["primary-affinity"]);
		expect(captureMock.calls[0]?.options?.metadata).toEqual({ user_id: "account-primary" });
	});

	it("aborts a blocked detached capture and closes its provider state", async () => {
		const model = googleInteractionsModel();
		const sourceAgent = source(model, [manageSkillTool]);
		const streamStarted = Promise.withResolvers<void>();
		const captureMock = createMockModel({
			responses: [
				() => {
					streamStarted.resolve();
					return { content: ["Blocked capture"], delayMs: 60_000 };
				},
			],
		});
		let providerState: Map<string, ProviderSessionState> | undefined;
		let closeCalls = 0;
		const runCapture = captureRunner(captureMock.stream, sourceAgent, [manageSkillTool], {
			onCreate: options => {
				providerState = options.providerSessionState;
				providerState?.set("blocked", { close: () => closeCalls++ });
			},
		});
		const controller = new AbortController();

		const capture = runCapture("Capture before disposal", controller.signal);
		await streamStarted.promise;
		controller.abort();
		await capture;

		expect(closeCalls).toBe(1);
		expect(providerState?.size).toBe(0);
	});

	it("stops a capture whose model keeps repeating the same learn call", async () => {
		const learnCall = { type: "toolCall", name: "learn", arguments: { memory: "Capture complete; stop." } } as const;
		const mock = createMockModel({ handler: () => ({ content: [".", learnCall] }) });
		const execute = spyFunction(async () => ({ content: text("Lesson stored.") }));
		const learnTool = tool("learn", "Remember a fact", { parameters: type({ memory: "string" }), execute });
		const stops: AutoLearnCaptureStop[] = [];
		const runCapture = captureRunner(mock.stream, source(mock, [learnTool]), [learnTool], {
			settings: Settings.isolated({ "model.toolCallLoopGuard.threshold": 3 }),
			onCaptureStopped: stop => stops.push(stop),
		});

		await runCapture("Automated capture prompt");

		expect(mock.calls).toHaveLength(3);
		expect(execute).toHaveBeenCalledTimes(3);
		expect(stops).toEqual([{ reason: "repeated-tool-call", toolName: "learn", count: 3 }]);
	});

	it.each([
		{ label: "the default ten", settings: {}, requests: 10 },
		{ label: "autolearn.maxTurns", settings: { "autolearn.maxTurns": 4 }, requests: 4 },
	])(
		"stops a capture whose calls never repeat at $label model requests, with the loop guard off",
		async ({ settings, requests }) => {
			let turn = 0;
			const mock = createMockModel({
				handler: () => ({
					content: [{ type: "toolCall", name: "learn", arguments: { memory: `Lesson ${++turn}` } }],
				}),
			});
			const learn = tool("learn", "Remember a fact", { parameters: type({ memory: "string" }) });
			const stops: AutoLearnCaptureStop[] = [];
			const runCapture = captureRunner(mock.stream, source(mock, [learn]), [learn], {
				settings: Settings.isolated({ ...settings, "model.toolCallLoopGuard.enabled": false }),
				onCaptureStopped: stop => stops.push(stop),
			});

			await runCapture("Automated capture prompt");

			expect(mock.calls).toHaveLength(requests);
			expect(stops).toEqual([{ reason: "turn-limit", turns: requests }]);
		},
	);
});

describe("buildAutoLearnInstructions", () => {
	it.each([true, false])("requires manage_skill (learn=%s)", learn => {
		expect(buildAutoLearnInstructions({ manageSkill: false, learn })).toBeNull();
	});

	it("adds the long-term memory guidance only when learn is available", () => {
		expect(buildAutoLearnInstructions({ manageSkill: true, learn: true })).toContain("long-term memory");
		expect(buildAutoLearnInstructions({ manageSkill: true, learn: false })).not.toContain("long-term memory");
	});
});
