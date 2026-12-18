/** Shared builders for the event/btw controller tests. */
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { createModeTerminal } from "./mode-terminal";

export const zeroUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** An Anthropic assistant message with `content`, `stopReason: "stop"` and zero usage. */
export function assistantMessage(
	content: AssistantMessage["content"] | string = [],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

export interface ModeFixture {
	readonly mode: InteractiveMode;
	readonly session: AgentSession;
	/** Feeds events to the mode's own event controller. */
	send(...events: object[]): Promise<void>;
}

/**
 * Registers hooks building a fresh tool-less claude-sonnet-4-5 {@link AgentSession} and its
 * {@link InteractiveMode} per test. `streaming` pins `isStreaming` true and treats every tool as a built-in.
 */
export function useInteractiveMode(options: { streaming?: boolean; initialized?: boolean } = {}): ModeFixture {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let settingsDir: TempDir;
	let tempDir: TempDir;
	let mode: InteractiveMode;
	let session: AgentSession;

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		settingsDir = TempDir.createSync("pi-mode-fixture-settings-");
		await Settings.init({ inMemory: true, cwd: settingsDir.path() });
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	});
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-mode-fixture-");
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		if (options.streaming) vi.spyOn(session, "hasBuiltInTool").mockReturnValue(true);
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		if (options.initialized) mode.isInitialized = true;
		if (options.streaming) Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	});
	afterEach(async () => {
		mode?.stop();
		vi.restoreAllMocks();
		await session?.dispose();
		tempDir?.removeSync();
	});
	afterAll(() => {
		authStorage.close();
		settingsDir.removeSync();
		resetSettingsForTest();
	});

	return {
		get mode() {
			return mode;
		},
		get session() {
			return session;
		},
		send: (...events) => feed(mode.eventController, ...events),
	};
}
/** Hands each event to `controller.handleEvent`, awaiting each in turn. */
export async function feed(controller: EventController, ...events: object[]): Promise<void> {
	for (const event of events) await controller.handleEvent(event as AgentSessionEvent);
}

/** A `message_update` carrying `message` and its optional assistant sub-event (`partial` is `message`). */
export function messageUpdate(message: AssistantMessage, sub?: Record<string, unknown>): AgentSessionEvent {
	const assistantMessageEvent = sub ? { ...sub, partial: message } : undefined;
	return { type: "message_update", message, assistantMessageEvent } as AgentSessionEvent;
}

export function toolStart(toolCallId: string, toolName: string, args: Record<string, unknown> = {}): AgentSessionEvent {
	return { type: "tool_execution_start", toolCallId, toolName, args };
}

/** A `tool_execution_end` whose result is one text part plus `details`. */
export function toolEnd(
	toolCallId: string,
	toolName: string,
	text: string,
	options: { details?: unknown; isError?: boolean } = {},
): AgentSessionEvent {
	const result = { content: [{ type: "text", text }], details: options.details ?? {} };
	return { type: "tool_execution_end", toolCallId, toolName, result, isError: options.isError ?? false };
}
