import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TURN_METER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/turn-meter";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { PruneContextTool } from "@oh-my-pi/pi-coding-agent/tools/prune-context";
import { TempDir } from "@oh-my-pi/pi-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

const emptySchema = type({});

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts.join("\n");
}

function toolCallResponse(id: string, name: string, args: Record<string, unknown>) {
	return {
		content: [{ type: "toolCall" as const, id, name, arguments: args }],
		stopReason: "toolUse" as const,
	};
}

function echoTool(text: string): AgentTool<typeof emptySchema, unknown> {
	return {
		name: "echo_probe",
		label: "Echo",
		description: "Return probe text",
		parameters: emptySchema,
		approval: "read",
		async execute() {
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}

async function createSessionHarness(options: {
	responses: MockResponseSource;
	tools?: AgentTool[];
	settingsOverrides?: Record<string, unknown>;
	persistSession?: boolean;
}) {
	const tempDir = TempDir.createSync("@pi-turn-meter-prune-");
	const workdir = path.join(tempDir.path(), "work");
	await fs.mkdir(workdir, { recursive: true });
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	const sessionManager = options.persistSession
		? SessionManager.create(workdir, path.join(tempDir.path(), "sessions"))
		: SessionManager.inMemory(workdir);
	const mock = createMockModel({ responses: options.responses });
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const overrides = {
		"compaction.enabled": false,
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.maxDelayMs": 10,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...options.settingsOverrides,
	};
	const agentDir = path.join(tempDir.path(), "agent");
	const settings = options.persistSession
		? await Settings.loadIsolated({ cwd: workdir, agentDir, inMemory: true, overrides })
		: Settings.isolated(overrides);
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const tools = options.tools ?? [];
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	cleanups.push(() => {
		void session.dispose();
	});
	return { session, mock };
}

describe("turn resource meter and prune_context on AgentSession", () => {
	it("appends a hidden per-turn resource meter on continuing tool turns without triggering a phantom turn", async () => {
		const { session, mock } = await createSessionHarness({
			tools: [echoTool("probe ok") as AgentTool],
			settingsOverrides: { "context.turnMeter": true },
			responses: [toolCallResponse("call_1", "echo_probe", {}), { content: ["DONE"], stopReason: "stop" }],
		});

		await session.prompt("run probe");
		await session.waitForIdle();

		// Exactly 2 calls: no extra phantom turn triggered by the meter.
		expect(mock.calls).toHaveLength(2);
		const secondCallTexts = mock.calls[1]!.context.messages.map(messageText);
		expect(secondCallTexts.some(text => text.startsWith("[meter] turn 1 | context "))).toBe(true);

		const meterMessages = session.messages.filter(
			message => message.role === "custom" && message.customType === TURN_METER_MESSAGE_TYPE,
		);
		expect(meterMessages).toHaveLength(1);
		if (meterMessages[0]?.role === "custom") {
			expect(meterMessages[0].display).toBe(false);
		}
	});

	it("omits the turn resource meter by default", async () => {
		const { session, mock } = await createSessionHarness({
			tools: [echoTool("probe ok") as AgentTool],
			responses: [toolCallResponse("call_1", "echo_probe", {}), { content: ["DONE"], stopReason: "stop" }],
		});

		await session.prompt("run probe");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(
			session.messages.some(message => message.role === "custom" && message.customType === TURN_METER_MESSAGE_TYPE),
		).toBe(false);
	});

	it("restores turn meter counter across persisted reload and resets on newSession", async () => {
		const { session, mock } = await createSessionHarness({
			tools: [echoTool("ok") as AgentTool],
			persistSession: true,
			settingsOverrides: { "context.turnMeter": true },
			responses: [
				toolCallResponse("call_m1", "echo_probe", {}),
				{ content: ["FIRST_DONE"], stopReason: "stop" },
				toolCallResponse("call_m2", "echo_probe", {}),
				{ content: ["RELOADED_DONE"], stopReason: "stop" },
				toolCallResponse("call_m3", "echo_probe", {}),
				{ content: ["FRESH_DONE"], stopReason: "stop" },
			],
		});

		await session.prompt("turn 1");
		await session.waitForIdle();
		const firstMeter = session.sessionManager
			.getBranch()
			.find(entry => entry.type === "custom_message" && entry.customType === TURN_METER_MESSAGE_TYPE);
		expect(firstMeter?.type === "custom_message" ? String(firstMeter.content) : "").toContain("turn 1 |");

		// Reloading the same session preserves the persisted turn meter count (next tool turn is turn 2).
		await session.switchSession(session.sessionFile!);
		await session.prompt("turn 2 after reload");
		await session.waitForIdle();
		const reloadedMeters = mock.calls[3]!.context.messages.map(messageText).filter(text => text.includes("turn 2 |"));
		expect(reloadedMeters).toHaveLength(1);

		// Starting a brand new session resets the counter back to turn 1.
		await session.newSession();
		await session.prompt("turn 1 in fresh session");
		await session.waitForIdle();
		const freshMeters = mock.calls[5]!.context.messages.map(messageText).filter(text => text.includes("turn 1 |"));
		expect(freshMeters).toHaveLength(1);
	});

	it("reports active work time on the meter, not the idle gap before a resume", async () => {
		const hourMs = 3_600_000;
		let toolRunMs = 60_000;
		const slowTool: AgentTool<typeof emptySchema, unknown> = {
			name: "echo_probe",
			label: "Echo",
			description: "Return probe text after simulated work",
			parameters: emptySchema,
			approval: "read",
			async execute() {
				setSystemTime(new Date(Date.now() + toolRunMs));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		setSystemTime(new Date("2026-01-05T09:00:00Z"));
		cleanups.push(() => setSystemTime());
		const { session } = await createSessionHarness({
			tools: [slowTool as AgentTool],
			persistSession: true,
			settingsOverrides: { "context.turnMeter": true },
			responses: [
				toolCallResponse("call_day1", "echo_probe", {}),
				{ content: ["DAY1_DONE"], stopReason: "stop" },
				toolCallResponse("call_day2", "echo_probe", {}),
				{ content: ["DAY2_DONE"], stopReason: "stop" },
			],
		});

		await session.prompt("day 1");
		await session.waitForIdle();
		// Resumed the next morning: 16 idle hours after the persisted meter.
		setSystemTime(new Date(Date.now() + 16 * hourMs));
		await session.switchSession(session.sessionFile!);
		toolRunMs = 30_000;
		await session.prompt("day 2");
		await session.waitForIdle();

		const elapsed = session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "custom_message" &&
				entry.customType === TURN_METER_MESSAGE_TYPE &&
				typeof entry.content === "string"
					? [entry.content.split(" | ").at(-1)]
					: [],
			);
		// Day 2 adds its 30s tool run to day 1's minute of work.
		expect(elapsed).toEqual(["1.0m", "1.5m"]);
	});

	it("wires PruneContextTool through AgentSession and rolls back the prune on HTTP 400 provider rejection", async () => {
		const bulkyPayload = `BULKY_HEADER\n${"x".repeat(4000)}\nBULKY_FOOTER`;
		const bulkyTool: AgentTool<typeof emptySchema, unknown> = {
			name: "dump_log",
			label: "Dump Log",
			description: "Emit a bulky log",
			parameters: emptySchema,
			approval: "read",
			async execute() {
				return { content: [{ type: "text", text: bulkyPayload }], details: {} };
			},
		};

		const sessionRef: { current?: AgentSession } = {};
		const pruneTool = PruneContextTool.createIf({
			getContextPruneHost: () => sessionRef.current?.getContextPruneHost(),
		});
		if (!pruneTool) throw new Error("Expected PruneContextTool to initialize");

		const { session, mock } = await createSessionHarness({
			tools: [bulkyTool as AgentTool, pruneTool as AgentTool],
			responses: [
				toolCallResponse("call_bulky", "dump_log", {}),
				toolCallResponse("call_prune", "prune_context", {
					mode: "elide",
					toolCallIds: ["call_bulky"],
					summary: "build log archived",
				}),
				// Provider rejects the pruned history with 400 invalid_request_error.
				{
					content: [],
					stopReason: "error",
					errorMessage: "HTTP 400 invalid_request_error: messages.2.content malformed after edit",
				},
				// Retry after automatic rollback succeeds.
				{ content: ["RECOVERED"], stopReason: "stop" },
			],
		});
		sessionRef.current = session;

		await session.prompt("dump and prune");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		// Call 3 saw the pruned placeholder before 400 rejection.
		const call3Bulky = mock.calls[2]!.context.messages.find(
			message => message.role === "toolResult" && message.toolCallId === "call_bulky",
		);
		expect(call3Bulky ? messageText(call3Bulky) : "").toContain("build log archived");

		// Call 4 saw the rolled-back original bulky payload.
		const call4Bulky = mock.calls[3]!.context.messages.find(
			message => message.role === "toolResult" && message.toolCallId === "call_bulky",
		);
		expect(call4Bulky ? messageText(call4Bulky) : "").toContain("BULKY_HEADER");
		expect(call4Bulky ? messageText(call4Bulky) : "").toContain("BULKY_FOOTER");
	});
});

function requireBundled(provider: string, id: string): Model {
	const found = getBundledModel(provider, id);
	if (!found) throw new Error(`Expected bundled ${provider}/${id}`);
	return found;
}

const model = requireBundled("anthropic", "claude-sonnet-4-5");
const mini = requireBundled("openai", "gpt-4o-mini");

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let recoveryTempDir: TempDir;
let recoveryAuthStorage: AuthStorage;
let recoveryModelRegistry: ModelRegistry;

beforeAll(async () => {
	recoveryTempDir = TempDir.createSync("@pi-turn-recovery-prune-rollback-");
	recoveryAuthStorage = await AuthStorage.create(recoveryTempDir.join("testauth.db"));
	recoveryAuthStorage.keys.setRuntime("anthropic", "test-key");
	recoveryModelRegistry = new ModelRegistry(recoveryAuthStorage, recoveryTempDir.join("models.yml"), {
		settings: Settings.isolated(),
	});
});

afterAll(() => {
	recoveryAuthStorage.close();
	recoveryTempDir.removeSync();
});

function providerError(
	errorMessage: string,
	errorStatus?: number,
	overrides?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage,
		errorStatus,
		timestamp: Date.now(),
		...overrides,
	};
}

interface ScheduledContinue {
	source: string;
	shouldContinue?: () => boolean;
}

interface HostFixture {
	messages: AgentMessage[];
	continues: string[];
	scheduledContinues: ScheduledContinue[];
	events: AgentSessionEvent[];
	rollbackCalls: number;
	responsesResets: string[];
	host: TurnRecoveryHost;
}

function createHost(options: {
	currentModel?: Model;
	maxRetries?: number;
	hasPendingPruneRollback?: () => boolean;
	rollbackPendingPrune?: (reason: string) => Promise<boolean>;
}): HostFixture {
	const messages: AgentMessage[] = [];
	const fixture = {
		messages,
		continues: [],
		scheduledContinues: [],
		events: [],
		rollbackCalls: 0,
		responsesResets: [],
	} as unknown as HostFixture;
	const settings = Settings.isolated({
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": options.maxRetries ?? 3,
		"retry.maxDelayMs": 1_000,
		"retry.modelFallback": false,
	});
	const activeModel = options.currentModel ?? model;
	fixture.host = {
		agent: {
			state: { messages },
			appendMessage: (message: AgentMessage) => messages.push(message),
			replaceMessages: (next: AgentMessage[]) => {
				messages.splice(0, messages.length, ...next);
			},
		} as never,
		sessionManager: {
			getSessionId: () => "test-session",
			getBranchView: () => [],
			getLastModelChangeRole: () => undefined,
		} as never,
		settings,
		modelRegistry: recoveryModelRegistry,
		configWarnings: [],
		model: () => activeModel,
		contextFitsModel: () => true,
		textOutputCommitted: () => true,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		sessionId: () => "test-session",
		emitSessionEvent: async event => {
			fixture.events.push(event);
		},
		scheduleAgentContinue: continueOptions => {
			fixture.continues.push(continueOptions.source);
			fixture.scheduledContinues.push({
				source: continueOptions.source,
				shouldContinue: continueOptions.shouldContinue,
			});
		},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		persistedAssistantEntryId: () => undefined,
		sessionMessageAlreadyPersisted: () => false,
		setModelWithProviderSessionReset: async () => {},
		resolveActiveEditMode: () => "hashline",
		syncAfterModelChange: async () => {},
		resetCurrentResponsesProviderSession: reason => {
			fixture.responsesResets.push(reason);
		},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => false,
		withBashBranchTransition: <T>(operation: () => T): T => operation(),
		hasPendingPruneRollback: options.hasPendingPruneRollback,
		rollbackPendingPrune: options.rollbackPendingPrune
			? async (reason: string) => {
					fixture.rollbackCalls++;
					return options.rollbackPendingPrune!(reason);
				}
			: undefined,
	};
	return fixture;
}

describe("prune rollback on provider rejection", () => {
	it("rolls back a pending prune once and retries immediately", async () => {
		let pendingPrune = true;
		const failed = providerError(
			"400 invalid_request_error: messages.1: tool_use ids without tool_result blocks",
			400,
		);
		const fixture = createHost({
			hasPendingPruneRollback: () => pendingPrune,
			rollbackPendingPrune: async () => {
				pendingPrune = false;
				return true;
			},
		});
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(recovery.canRecoverRejectedContext(failed)).toBe(true);
		expect(await recovery.handleRetryableError(failed)).toBe(true);
		expect(fixture.rollbackCalls).toBe(1);
		expect(fixture.continues).toEqual(["automatic-retry"]);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);
		expect(fixture.events.some(event => event.type === "notice" && event.level === "warning")).toBe(true);

		const second = providerError("400 invalid_request_error: messages.1: unexpected role", 400);
		fixture.messages.push(second);
		expect(recovery.canRecoverRejectedContext(second)).toBe(false);
		expect(recovery.isRetryableError(second)).toBe(false);
		expect(fixture.rollbackCalls).toBe(1);
	});

	it("stops cleanly when a pending prune rollback declines", async () => {
		const failed = providerError("400 invalid_request_error: messages.1: unexpected role", 400);
		const fixture = createHost({
			hasPendingPruneRollback: () => true,
			rollbackPendingPrune: async () => false,
		});
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(failed)).toBe(false);
		expect(fixture.rollbackCalls).toBe(1);
		expect(fixture.continues).toHaveLength(0);
	});

	it("gives prune rollback its own once-per-prompt allowance even with maxRetries: 0", async () => {
		let pendingPrune = true;
		const fixture = createHost({
			maxRetries: 0,
			hasPendingPruneRollback: () => pendingPrune,
			rollbackPendingPrune: async () => {
				pendingPrune = false;
				return true;
			},
		});
		const failed = providerError("400 invalid_request_error: messages.1: unexpected role", 400);
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(failed)).toBe(true);
		expect(recovery.attempt).toBe(0);
		expect(fixture.continues).toEqual(["automatic-retry"]);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);

		// Settling a healthy turn closes the context-repair retry saga cleanly.
		await recovery.onAssistantSettledSuccessfully({
			...providerError("", undefined),
			stopReason: "stop",
			errorMessage: undefined,
			content: [{ type: "text", text: "Recovered answer" }],
		});
		expect(fixture.events).toContainEqual(
			expect.objectContaining({ type: "auto_retry_end", success: true, attempt: 1 }),
		);
		expect(recovery.isRetrying).toBe(false);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(false);
	});

	it("settles a queued prune repair when the retry is cancelled, even with no transient attempts", async () => {
		let pendingPrune = true;
		const fixture = createHost({
			maxRetries: 0,
			hasPendingPruneRollback: () => pendingPrune,
			rollbackPendingPrune: async () => {
				pendingPrune = false;
				return true;
			},
		});
		const failed = providerError("400 invalid_request_error: messages.1: unexpected role", 400);
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(failed)).toBe(true);
		const queued = fixture.scheduledContinues[0]!;
		expect(queued.shouldContinue?.()).toBe(true);
		recovery.abortRetry();
		expect(queued.shouldContinue?.()).toBe(false);
		await recovery.finishAbortedRetry();

		expect(fixture.events.filter(event => event.type === "auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" },
		]);
	});

	it("preserves ordinary OpenAI Responses stale-item 400 retry when no prune is pending", async () => {
		const responsesModel: Model = { ...mini, api: "openai-responses" };
		const staleItemError = providerError(
			"HTTP 400: Item with id 'rs_0123456789' not found. Items are not persisted when `store` is set to false.",
			400,
			{ api: "openai-responses", provider: responsesModel.provider, model: responsesModel.id },
		);
		const fixture = createHost({
			currentModel: responsesModel,
			hasPendingPruneRollback: () => false,
			rollbackPendingPrune: async () => false,
		});
		fixture.messages.push(staleItemError);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(recovery.canRecoverRejectedContext(staleItemError)).toBe(false);
		expect(recovery.isRetryableError(staleItemError)).toBe(true);
		expect(await recovery.handleRetryableError(staleItemError)).toBe(true);
		expect(fixture.rollbackCalls).toBe(0);
		expect(fixture.responsesResets).toEqual(["stale replay error"]);
		expect(fixture.continues).toEqual(["automatic-retry"]);
	});
});
