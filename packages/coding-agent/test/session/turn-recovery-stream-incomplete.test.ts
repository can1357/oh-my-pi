import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

const STREAM_INCOMPLETE_MESSAGE = "stream_incomplete: upstream reset";
const WEBSOCKET_CLOSED_MESSAGE = "Upstream websocket closed before response.completed (close_code=1000)";
const STREAM_INCOMPLETE_ERROR_ID = AIError.create(AIError.Flag.Transient);

const ACTIVE_MODEL = buildModel({
	api: "openai-responses",
	provider: "codex-lb",
	id: "gpt-6-sol",
	name: "GPT-6 Sol",
	baseUrl: "https://example.invalid/v1",
	contextWindow: 200_000,
	maxTokens: 8_192,
	input: ["text"],
	reasoning: true,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

const CODEX_MODEL = (() => {
	const found = getBundledModel("openai-codex", "gpt-6-astra");
	if (!found) throw new Error("Expected bundled model openai-codex/gpt-6-astra");
	return found;
})();

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	tempDir = TempDir.createSync("pi-turn-recovery-stream-incomplete-");
	authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
	modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
});

afterAll(() => {
	authStorage.close();
	tempDir.removeSync();
});

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "thinking", thinking: "partial reasoning" }],
		api: "openai-responses",
		provider: "codex-lb",
		model: "gpt-6-sol",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorId: 0,
		errorMessage: STREAM_INCOMPLETE_MESSAGE,
		timestamp: Date.now(),
		...overrides,
	};
}

function failUnexpected(name: string): never {
	throw new Error(`Unexpected TurnRecoveryHost call: ${name}`);
}

interface ScheduledRequest {
	source: string;
	delayMs?: number;
	generation?: number;
	shouldContinue?: () => boolean;
	beforeContinue?: () => void;
	onSkip?: () => void;
	onError?: (error: unknown) => void;
}

interface RecoveryCalls {
	appended: AgentMessage[];
	continued: ScheduledRequest[];
	events: AgentSessionEvent[];
}

function recovery(
	options: {
		textOutputCommitted?: boolean;
		calls?: RecoveryCalls;
		promptSequence?: () => number;
		model?: Model;
	} = {},
): TurnRecovery {
	const calls = options.calls;
	const agent = new Agent({
		initialState: { model: options.model ?? ACTIVE_MODEL },
	});
	const originalAppend = agent.appendMessage.bind(agent);
	agent.appendMessage = (message: AgentMessage) => {
		if (!calls) failUnexpected("agent.appendMessage");
		calls.appended.push(message);
		originalAppend(message);
	};
	const host: TurnRecoveryHost = {
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({
			"retry.modelFallback": false,
			"retry.fallbackChains": {},
		}),
		modelRegistry,
		configWarnings: [],
		model: () => options.model ?? ACTIVE_MODEL,
		contextFitsModel: () => true,
		textOutput: () => (options.textOutputCommitted ? "committed" : "buffered"),
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 1,
		promptSequence: options.promptSequence ?? (() => 1),
		sessionId: () => "stream-incomplete-test",
		emitSessionEvent: async event => {
			calls?.events.push(event);
		},
		scheduleAgentContinue: request => {
			calls?.continued.push(request);
		},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		persistedAssistantEntryId: () => undefined,
		sessionMessageAlreadyPersisted: () => false,
		setModelWithProviderSessionReset: () => failUnexpected("setModelWithProviderSessionReset"),
		resolveActiveEditMode: () => failUnexpected("resolveActiveEditMode"),
		reconcileHead: () => failUnexpected("reconcileHead"),
		forceHeadFold: () => failUnexpected("forceHeadFold"),
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: () => failUnexpected("runAutoCompaction"),
		shakeForRequestBodyReadTimeout: async () => false,
		withBranchTransition: <T>(operation: () => T): T => operation(),
	};
	return new TurnRecovery(host);
}

describe("TurnRecovery stream_incomplete retry gate", () => {
	it("retries a thinking-only OpenAI Responses stream_incomplete failure", () => {
		expect(recovery().isRetryableError(assistant())).toBe(true);
	});

	it("does not retry the same failure after committed assistant text", () => {
		expect(
			recovery({ textOutputCommitted: true }).isRetryableError(
				assistant({
					content: [
						{ type: "thinking", thinking: "partial reasoning" },
						{ type: "text", text: "committed answer" },
					],
				}),
			),
		).toBe(false);
	});
});

describe("TurnRecovery stream_incomplete after committed text", () => {
	const textOnly: AssistantMessage["content"] = [{ type: "text", text: "committed answer" }];
	const thinkingAndText: AssistantMessage["content"] = [
		{ type: "thinking", thinking: "partial reasoning" },
		{ type: "text", text: "committed answer" },
	];

	for (const errorMessage of [STREAM_INCOMPLETE_MESSAGE, WEBSOCKET_CLOSED_MESSAGE]) {
		for (const [label, content] of [
			["text", textOnly],
			["thinking+text", thinkingAndText],
		] as const) {
			it(`continues a ${label} turn that failed with ${JSON.stringify(errorMessage)}`, () => {
				const calls: RecoveryCalls = { appended: [], continued: [], events: [] };
				const subject = recovery({ textOutputCommitted: true, calls });
				const message = assistant({ content: [...content], errorId: STREAM_INCOMPLETE_ERROR_ID, errorMessage });
				expect(subject.isRetryableError(message)).toBe(false);
				expect(subject.handleCommittedTextStreamStall(message)).toBe(true);
				expect(calls.continued).toEqual([
					expect.objectContaining({ source: "stream-stall-continue", delayMs: 2_000 }),
				]);
				expect(calls.events).toEqual([
					expect.objectContaining({ type: "auto_retry_start", attempt: 1, maxAttempts: 5, delayMs: 2_000 }),
				]);
				// The reminder is appended only once the delayed continuation actually starts,
				// so a cancelled wait leaves nothing behind.
				expect(calls.appended).toEqual([]);
				calls.continued[0]?.beforeContinue?.();
				expect(calls.appended).toEqual([expect.objectContaining({ role: "developer" })]);
				expect(calls.events.at(-1)).toEqual({ type: "auto_retry_end", success: true, attempt: 1 });
			});
		}
	}

	it("closes the wait notice when a paced continuation is skipped", () => {
		const calls: RecoveryCalls = { appended: [], continued: [], events: [] };
		let sequence = 1;
		const subject = recovery({ textOutputCommitted: true, calls, promptSequence: () => sequence });
		const message = assistant({ content: [...textOnly], errorId: STREAM_INCOMPLETE_ERROR_ID });
		expect(subject.handleCommittedTextStreamStall(message)).toBe(true);
		expect(calls.continued[0]?.shouldContinue?.()).toBe(true);
		sequence = 2;
		expect(calls.continued[0]?.shouldContinue?.()).toBe(false);
		calls.continued[0]?.onSkip?.();
		expect(calls.events.at(-1)).toMatchObject({ type: "auto_retry_end", success: false, attempt: 1 });
		expect(calls.appended).toEqual([]);
	});

	it("keeps local idle-watchdog stalls immediate and capped at 3 without retry wait events", () => {
		const calls: RecoveryCalls = { appended: [], continued: [], events: [] };
		const subject = recovery({ textOutputCommitted: true, calls });
		const message = assistant({
			content: [...textOnly],
			errorId: STREAM_INCOMPLETE_ERROR_ID,
			errorMessage: "Anthropic stream stalled while waiting for the next event",
		});
		for (let i = 0; i < 3; i++) {
			expect(subject.handleCommittedTextStreamStall(message)).toBe(true);
		}
		expect(subject.handleCommittedTextStreamStall(message)).toBe(false);
		expect(calls.continued).toHaveLength(3);
		expect(calls.continued.every(request => request.delayMs === undefined)).toBe(true);
		expect(calls.events).toEqual([]);
	});

	it("keeps Codex steer rejections immediate and capped at 3 without retry wait events", () => {
		const calls: RecoveryCalls = { appended: [], continued: [], events: [] };
		const subject = recovery({ textOutputCommitted: true, calls, model: CODEX_MODEL });
		const message = assistant({
			content: [...textOnly],
			api: CODEX_MODEL.api,
			provider: CODEX_MODEL.provider,
			model: CODEX_MODEL.id,
			errorMessage:
				"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
		});
		for (let i = 0; i < 3; i++) {
			expect(subject.handleCommittedTextStreamStall(message)).toBe(true);
		}
		expect(subject.handleCommittedTextStreamStall(message)).toBe(false);
		expect(calls.continued).toHaveLength(3);
		expect(calls.continued.every(request => request.delayMs === undefined)).toBe(true);
		expect(calls.events).toEqual([]);
	});

	it("does not continue a turn that carries a tool call", () => {
		const subject = recovery({ textOutputCommitted: true, calls: { appended: [], continued: [], events: [] } });
		const message = assistant({
			content: [...textOnly, { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "true" } }],
			errorId: STREAM_INCOMPLETE_ERROR_ID,
		});
		expect(subject.handleCommittedTextStreamStall(message)).toBe(false);
	});

	it("does not treat a terminal stream_incomplete-free error as a transport drop", () => {
		const subject = recovery({ textOutputCommitted: true, calls: { appended: [], continued: [], events: [] } });
		const message = assistant({
			content: [...textOnly],
			errorId: STREAM_INCOMPLETE_ERROR_ID,
			errorMessage: "server_error: upstream returned an internal error",
		});
		expect(subject.handleCommittedTextStreamStall(message)).toBe(false);
	});

	it("continues when the stream-drop diagnostic is only in errorClassificationMessage", () => {
		const calls: RecoveryCalls = { appended: [], continued: [], events: [] };
		const subject = recovery({ textOutputCommitted: true, calls });
		const message = assistant({
			content: [...textOnly],
			errorId: STREAM_INCOMPLETE_ERROR_ID,
			errorMessage: "Request failed",
			errorClassificationMessage: STREAM_INCOMPLETE_MESSAGE,
		});
		expect(subject.handleCommittedTextStreamStall(message)).toBe(true);
		expect(calls.continued).toEqual([expect.objectContaining({ source: "stream-stall-continue", delayMs: 2_000 })]);
	});
});
