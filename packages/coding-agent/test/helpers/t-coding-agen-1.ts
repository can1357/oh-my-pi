import { afterEach, beforeAll, beforeEach, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { initTheme } from "../../src/ui/theme/service";
import type { Deep } from "./interactive-mode-context";

export type SessionEventOf<T extends AgentSessionEvent["type"]> = Extract<AgentSessionEvent, { type: T }>;
/** Any subset of an event's fields, at any depth. */
export type EventFields<T extends AgentSessionEvent["type"]> = Deep<Omit<SessionEventOf<T>, "type">>;

/** Zero-usage assistant message; a string becomes one text block (`""` → no blocks). */
export function assistant(
	content: string | AssistantMessage["content"] = [],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content !== "string" ? content : content ? [{ type: "text", text: content }] : [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
		...overrides,
	};
}

/** Build a session event of `type` from the fields a test cares about. */
export function sessionEvent<T extends AgentSessionEvent["type"]>(type: T, fields?: EventFields<T>): SessionEventOf<T> {
	return { type, ...fields } as unknown as SessionEventOf<T>;
}

/** Feed a session event built by {@link sessionEvent} to `controller`. */
export function emit<T extends AgentSessionEvent["type"]>(
	controller: EventController,
	type: T,
	fields?: EventFields<T>,
): Promise<void> {
	return controller.handleEvent(sessionEvent(type, fields));
}

/**
 * Context overrides tracking displayable thinking like InteractiveMode does: the first non-blank
 * thinking block flips it on. Getters must survive, so add other overrides with `Object.assign`.
 */
export function thinkingTracker() {
	let seen = false;
	return {
		noteDisplayableThinkingContent: vi.fn((message: AssistantMessage) => {
			if (seen || !message.content.some(block => block.type === "thinking" && block.thinking.trim() !== "")) {
				return false;
			}
			seen = true;
			return true;
		}),
		get hasDisplayableThinkingContent() {
			return seen;
		},
		get effectiveHideThinkingBlock() {
			return !seen;
		},
	};
}

/** Theme once; fresh in-memory settings per test; optional fake timers; mocks restored after each test. */
export function useEventControllerEnv({ smoothStreaming = false, fakeTimers = false } = {}): void {
	beforeAll(() => {
		initTheme();
	});
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": smoothStreaming } });
		if (fakeTimers) vi.useFakeTimers();
	});
	afterEach(() => {
		if (fakeTimers) vi.useRealTimers();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});
}
