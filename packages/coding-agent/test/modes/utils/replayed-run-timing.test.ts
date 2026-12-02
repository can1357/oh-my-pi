/**
 * Contract: a transcript rebuild times what ran from history, as live: a tool card from its
 * persisted `tool_execution_start` to its result's time (playing none of the live result's
 * effects), a thought by the duration the stream stamped on its block. Tern's work fold reads
 * those times as its steps' and runs'.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { isSettled, type UiNode } from "@oh-my-pi/pi-tui";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

const STARTED = Date.parse("2026-12-01T07:57:31.070Z");

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

/** One call of `name` and its result 1.5s after `STARTED`, the request having begun 4s before it. */
function turn(name: string, args: Record<string, unknown>, details?: unknown): AgentMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name, arguments: args }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			timestamp: STARTED - 4_000,
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: name,
			content: [{ type: "text", text: "ok" }],
			details,
			isError: false,
			timestamp: STARTED + 1_500,
		},
	];
}

/** Rebuilds `messages`, the session holding the call's start marker when `started`; returns its card. */
function replay(messages: AgentMessage[], started: boolean): PendingTool {
	const ctx = createInteractiveModeContext();
	if (started) {
		ctx.viewSession.sessionManager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "call-1",
			toolName: "bash",
			startedAt: new Date(STARTED).toISOString(),
		});
	}
	new UiHelpers(ctx).renderSessionContext({ messages } as SessionContext);
	for (const block of ctx.shell.transcript.blocks()) {
		const entry = ctx.transcriptEntry(block);
		if (entry?.kind === "tool") return entry.tool;
	}
	throw new Error("The rebuild drew no tool card");
}

describe("replayed tool cards", () => {
	it("time their run from the persisted start to the result, and go untimed without a start", () => {
		const timed = replay(turn("bash", { command: "make" }), true);
		expect(timed.call?.state().elapsedMs).toBe(1_500);
		const untimed = replay(turn("bash", { command: "make" }), false);
		expect(untimed.call?.state().elapsedMs).toBeUndefined();
	});

	it("settle a todo that completed tasks at once, striking nothing", () => {
		const details = { phases: [], completedTasks: [{ content: "Ship it" }] };
		const todo = replay(turn("todo", { ops: [] }, details), true);
		expect(todo.call?.state().elapsedMs).toBe(1_500);
		expect(isSettled(todo.block.node)).toBe(true);
	});
});

describe("replayed thoughts", () => {
	it("read the time the stream stamped on them, and none without a stamp", () => {
		const reply = (duration?: number): AgentMessage => ({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Weighing the options.", ...(duration === undefined ? {} : { duration }) },
				{ type: "text", text: "Done." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: STARTED,
		});
		/** The `took` the replayed thought's section sends Tern. */
		const took = (message: AgentMessage): unknown => {
			const ctx = createInteractiveModeContext();
			new UiHelpers(ctx).renderSessionContext({ messages: [message] } as SessionContext);
			const find = (node: UiNode): UiNode | undefined => {
				const props = node.props();
				if ("role" in props && props.role === "omp.thinking") return node;
				return node.children().reduce<UiNode | undefined>((found, child) => found ?? find(child), undefined);
			};
			for (const block of ctx.shell.transcript.blocks()) {
				const props = find(block.node)?.props();
				if (props) return "took" in props ? props.took : undefined;
			}
			throw new Error("The rebuild drew no thought");
		};
		expect(took(reply(12_400))).toBe(12_400);
		expect(took(reply())).toBeUndefined();
	});
});
