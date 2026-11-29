/**
 * Contract: `--mode json` output stays linear in conversation size. Streaming
 * `message_update` events must not re-serialize the in-progress message, and
 * printed messages must not carry provider-opaque replay payloads (encrypted
 * reasoning history), which previously produced multi-GB transcripts.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { printableEvent, runPrintMode } from "../../src/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../../ai/test/helpers/deep-nesting";

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "hello" }],
	api: "openai-responses",
	provider: "openai",
	model: "gpt-test",
	usage: {} as AssistantMessage["usage"],
	stopReason: "stop",
	timestamp: 1,
	providerPayload: { type: "openaiResponsesHistory", provider: "openai", dt: true, items: [{ big: "blob" }] },
};

const wire = (event: AgentSessionEvent): unknown => JSON.parse(JSON.stringify(printableEvent(event)));

describe("printableEvent", () => {
	it.each([
		[
			{ type: "text_delta", contentIndex: 0, delta: "hel", partial: assistant },
			{ type: "text_delta", contentIndex: 0, delta: "hel" },
		],
		[
			{ type: "done", reason: "stop", message: assistant },
			{ type: "done", reason: "stop" },
		],
	] as const)("does not repeat message history in %o", (assistantMessageEvent, expected) => {
		expect(wire({ type: "message_update", message: assistant, assistantMessageEvent })).toEqual({
			type: "message_update",
			assistantMessageEvent: expected,
		});
	});

	it("strips provider replay history from message_end and agent_end without dropping visible content", () => {
		const { providerPayload: _payload, ...visible } = assistant;
		expect(wire({ type: "message_end", message: assistant })).toEqual({ type: "message_end", message: visible });
		const terminal = wire({ type: "agent_end", messages: [assistant, assistant] }) as {
			type: string;
			messages: unknown[];
		};
		expect(terminal.type).toBe("agent_end");
		expect(terminal.messages).toEqual([visible, visible]);
	});
});

describe("print mode JSON output", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// A tool call's arguments are any JSON, as deep as JSON.parse reads; every event that carries the call is written.
	it("writes an event holding a tool call nested past JSON.stringify's reach", async () => {
		const lines: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error) => void) => {
			lines.push(String(chunk));
			cb?.();
			return true;
		}) as never);
		const message: AssistantMessage = {
			...assistant,
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { note: nestedChain() } }],
			stopReason: "toolUse",
		};
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			extensionRunner: undefined,
			subscribe: (next: (event: AgentSessionEvent) => void) => {
				listener = next;
				return () => {};
			},
			settings: Settings.isolated(),
			sessionManager: {
				getHeader: () => undefined,
				buildSessionContext: () => ({ messages: [] }),
				getEntries: () => [],
				getCwd: () => process.cwd(),
				onPersistenceError: () => () => {},
				onPersistenceNotice: () => () => {},
			},
			disableStopTimeTodoReminders: () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			waitForRunEnd: async () => {},
			isRunActive: false,
			setTextOutputCommitted: () => {},
			waitForAdvisorCatchup: async () => true,
			prompt: async () => listener?.({ type: "message_end", message }),
			getLastAssistantMessage: () => message,
			dispose: async () => {},
		} as unknown as AgentSession;

		expect(await runPrintMode(session, { mode: "json", messages: ["read it"] })).toBe(0);

		const printed = lines.map(line => JSON.parse(line) as { type: string; message?: AssistantMessage });
		const content = printed.find(event => event.type === "message_end")?.message?.content[0];
		expect(content?.type === "toolCall" && nestingOf(content.arguments.note)).toEqual({
			levels: DEEP_LEVELS,
			bottom: { leaf: "bottom" },
		});
	});
});
