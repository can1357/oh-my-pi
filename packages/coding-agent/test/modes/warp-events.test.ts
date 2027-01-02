import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import type {
	AgentEndEvent,
	AgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	MessageStartEvent,
	SessionBranchEvent,
	SessionStartEvent,
	SessionSwitchEvent,
	ToolApprovalRequestedEvent,
	ToolExecutionStartEvent,
} from "../../src/extensibility/extensions/types";
import type { GoalUpdatedEvent } from "../../src/extensibility/shared-events";
import { createWarpEventBridgeExtension, createWarpEventEmitter } from "../../src/modes/warp-events";
import { SILENT_ABORT_MARKER, SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "../../src/session/messages";
import type { Goal } from "../../src/tools/details/goal";
import { startActiveTerminal } from "../helpers/active-terminal";

const protocol = "WARP_CLI_AGENT_PROTOCOL_VERSION";
const originalProtocol = process.env[protocol];
const originalTmux = Bun.env.TMUX;
const project = path.basename(process.cwd());
const OSC_PREFIX = "\x1b]777;notify;warp://cli-agent;";
const sessionId = "session-123";

type BridgeEvent =
	| AgentEndEvent
	| AgentStartEvent
	| GoalUpdatedEvent
	| InputEvent
	| MessageStartEvent
	| SessionBranchEvent
	| SessionStartEvent
	| SessionSwitchEvent
	| ToolApprovalRequestedEvent
	| ToolExecutionStartEvent;

function captureWarp() {
	const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	return {
		write,
		bodies: () =>
			write.mock.calls.map(
				([osc]) => JSON.parse(String(osc).slice(OSC_PREFIX.length, -1)) as Record<string, unknown>,
			),
	};
}

function user(text: string, attribution?: "agent" | "user"): MessageStartEvent {
	return { type: "message_start", message: { role: "user", content: text, attribution, timestamp: 0 } };
}

function skill(content: string, attribution: "agent" | "user"): MessageStartEvent {
	return {
		type: "message_start",
		message: {
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content,
			display: true,
			attribution,
			timestamp: 0,
		},
	};
}

function bridge(cwd = process.cwd()) {
	const { write, bodies } = captureWarp();
	let id = sessionId;
	type Handler = (event: BridgeEvent, context: ExtensionContext) => void;
	const handlers = new Map<string, Handler>();
	createWarpEventBridgeExtension()({
		on: (event: string, handler: Handler) => handlers.set(event, handler),
	} as unknown as ExtensionAPI);
	const context = { sessionManager: { getSessionId: () => id, getCwd: () => cwd } } as unknown as ExtensionContext;
	function send(event: BridgeEvent) {
		const handler = handlers.get(event.type);
		if (handler) handler(event, context);
		else if (event.type !== "agent_start" && event.type !== "input")
			throw new Error(`Missing bridge handler: ${event.type}`);
	}
	send({ type: "session_start" });
	return {
		write,
		bodies,
		send,
		setSession(next: string) {
			id = next;
		},
		finish(
			text: string,
			stopReason: AssistantMessage["stopReason"] = "stop",
			errorMessage?: string,
			willContinue?: boolean,
		) {
			const message = {
				role: "assistant",
				content: text ? [{ type: "text", text }] : [],
				stopReason,
				errorMessage,
			} as AssistantMessage;
			send({ type: "agent_end", messages: [message], willContinue });
		},
	};
}

function envelope(cwd = process.cwd()) {
	return { v: 1, agent: "omp", session_id: sessionId, cwd, project: path.basename(cwd), plugin_version: VERSION };
}

beforeEach(() => {
	process.env[protocol] = "1";
	delete Bun.env.TMUX;
});

afterEach(() => {
	vi.restoreAllMocks();
	if (originalProtocol === undefined) delete process.env[protocol];
	else process.env[protocol] = originalProtocol;
	if (originalTmux === undefined) delete Bun.env.TMUX;
	else Bun.env.TMUX = originalTmux;
});

describe("Warp CLI-agent events", () => {
	it("emits the OSC 777 wire envelope and preserves the session cwd", () => {
		const cwd = "/tmp/session-project-root";
		const { write, bodies } = bridge(cwd);
		expect(bodies()).toEqual([{ event: "session_start", ...envelope(cwd) }]);
		write.mockClear();
		createWarpEventEmitter({ sessionId, getCwd: () => cwd })?.emit({ event: "stop" });
		expect(write).toHaveBeenCalledWith(`${OSC_PREFIX}${JSON.stringify({ event: "stop", ...envelope(cwd) })}\x07`);
	});

	it.each([
		["stop", true],
		["stop_failure", true],
		["permission_request", true],
		["question_asked", true],
		["custom_event", false],
	])("wraps %s for tmux with outer BEL only for attention events", (event, attention) => {
		const { write } = captureWarp();
		Bun.env.TMUX = "/tmp/tmux-test/default,1,0";
		createWarpEventEmitter({ sessionId })?.emit({ event });
		const osc = String(write.mock.calls[0]?.[0]);
		expect(osc).toStartWith("\x1bPtmux;");
		expect(osc).toEndWith(attention ? "\x07\x1b\\\x07" : "\x07\x1b\\");
	});

	it.each([undefined, "0", "not-a-number"])("does not emit for protocol version %s", version => {
		const { write } = captureWarp();
		if (version === undefined) delete process.env[protocol];
		else process.env[protocol] = version;
		expect(createWarpEventEmitter({ sessionId })).toBeUndefined();
		expect(write).not.toHaveBeenCalled();
	});

	it("associates each stop with the last admitted prompt, not a continuation or queued input", () => {
		const { send, finish, write, bodies } = bridge();
		write.mockClear();
		send(user("A"));
		send({ type: "agent_start" });
		send({ type: "input", text: "B", source: "interactive" });
		finish("answer A");
		send(user("B"));
		finish("answer B");
		send(user("C"));
		send(user("D"));
		finish("answer D");
		expect(bodies().map(({ event, query, response }) => [event, query, response])).toEqual([
			["prompt_submit", "A", undefined],
			["stop", "A", "answer A"],
			["prompt_submit", "B", undefined],
			["stop", "B", "answer B"],
			["prompt_submit", "C", undefined],
			["prompt_submit", "D", undefined],
			["stop", "D", "answer D"],
		]);
	});

	it.each([
		["user prompt", user("user prompt"), user("agent steer", "agent")],
		["skill body", skill("skill body", "user"), skill("auto skill", "agent")],
	] as const)("submits %s but does not replace it with an agent-attributed steer", (query, prompt, steer) => {
		const { send, finish, write, bodies } = bridge();
		write.mockClear();
		send(prompt);
		send(steer);
		finish("answer");
		expect(bodies()).toEqual([
			expect.objectContaining({ event: "prompt_submit", query, project }),
			expect.objectContaining({ event: "stop", query, response: "answer", project }),
		]);
	});

	it.each([
		["error", "rate limited", "", "rate limited", "error"],
		["error", "rate limited", "visible text", "visible text", "error"],
		["aborted", SILENT_ABORT_MARKER, "", "", undefined],
		["aborted", USER_INTERRUPT_LABEL, "", "", undefined],
		["aborted", "provider cancelled stream", "", "provider cancelled stream", "aborted"],
	] as const)("maps %s/%s to the public stop event", (reason, message, text, response, errorType) => {
		const { send, finish, bodies } = bridge();
		send(user("prompt"));
		finish(text, reason, message);
		const terminal = bodies().at(-1);
		expect(terminal).toMatchObject({ event: errorType ? "stop_failure" : "stop", query: "prompt", response });
		if (errorType) expect(terminal?.error_type).toBe(errorType);
		else expect(terminal).not.toHaveProperty("error_type");
	});

	it("suppresses a stop while a turn will continue", () => {
		const { send, finish, bodies } = bridge();
		send(user("retry me"));
		finish("", "error", "rate limited", true);
		expect(bodies().map(body => body.event)).toEqual(["session_start", "prompt_submit"]);
		finish("", "error", "rate limited");
		expect(bodies().at(-1)).toMatchObject({ event: "stop_failure", query: "retry me", response: "rate limited" });
	});

	it("caps query and response at 200 Unicode code points", () => {
		const { send, finish, bodies } = bridge();
		const query = `${"q".repeat(199)}😀`;
		const response = `${"a".repeat(199)}😀`;
		send(user(`${query}tail`));
		finish(`${response}tail`);
		expect(bodies().slice(1)).toEqual([
			expect.objectContaining({ event: "prompt_submit", query }),
			expect.objectContaining({ event: "stop", query, response }),
		]);
	});

	it.each([
		{ type: "session_switch", reason: "new", previousSessionFile: undefined },
		{ type: "session_branch", reason: "branch", previousSessionFile: undefined },
	] as const)("resets the emitter and query after $type", transition => {
		const { send, finish, setSession, write, bodies } = bridge();
		send(user("old prompt"));
		setSession("new-id");
		write.mockClear();
		send(transition);
		finish("orphan stop");
		expect(bodies()).toEqual([
			expect.objectContaining({ event: "session_start", session_id: "new-id", project }),
			expect.objectContaining({ event: "stop", session_id: "new-id", response: "orphan stop", project }),
		]);
		expect(bodies()[1]).not.toHaveProperty("query");
	});

	it("reports a question only when ask waits for the user, not while an active goal answers it", () => {
		const { send, bodies, setSession } = bridge();
		const questions = () => bodies().filter(body => body.event === "question_asked").length;
		const ask = () => send({ type: "tool_execution_start", toolCallId: "call", toolName: "ask", args: {} });
		const setGoal = (status: Goal["status"], enabled: boolean) => {
			const goal: Goal = {
				id: "g",
				objective: "ship it",
				status,
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 0,
				updatedAt: 0,
			};
			send({ type: "goal_updated", goal, state: { enabled, mode: "active", goal } });
		};

		ask();
		expect(questions()).toBe(1);
		setGoal("active", true);
		ask();
		expect(questions()).toBe(1);
		// Out of budget the goal is still enabled, but ask opens its dialog again.
		setGoal("budget-limited", true);
		ask();
		expect(questions()).toBe(2);
		setGoal("active", true);
		setSession("next");
		send({ type: "session_start" });
		ask();
		expect(questions()).toBe(3);
	});

	it("maps approval requests to Warp permission requests", () => {
		const { send, bodies } = bridge();
		send({
			type: "tool_approval_requested",
			sessionId,
			approvalId: "approval-123",
			toolCallId: "call",
			toolName: "bash",
			approvalMode: "always-ask",
			prompt: { full: "Allow tool: bash", compact: "Allow tool: bash" },
			safetyChecks: false,
			answerable: true,
		});
		expect(bodies().at(-1)).toEqual({
			event: "permission_request",
			tool_name: "bash",
			summary: "omp wants to run bash",
			...envelope(),
		});
	});
});

it.each([false, true])("routes OSC through the active terminal, not directly to stdout (tmux: %s)", async tmux => {
	if (tmux) Bun.env.TMUX = "/tmp/tmux-test/default,1,0";
	const harness = await startActiveTerminal();
	try {
		createWarpEventEmitter({ sessionId })?.emit({ event: "stop" });
		expect(harness.routed).toHaveLength(1);
		expect(harness.routed[0]).toContain(OSC_PREFIX);
		expect(harness.direct.join("")).not.toContain("]777;");
	} finally {
		harness.dispose();
	}
});
