import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { footerTitles, withRole } from "./helpers/turn-footers";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const AT = new Date(2026, 0, 2, 3, 4, 5).getTime();

const user = (content: string, timestamp: number): AgentMessage => ({ role: "user", content, timestamp });
const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } } as const;

function assistant(content: string | typeof call, input: number, output: number, timestamp: number): AgentMessage {
	const message = createAssistantMessage(typeof content === "string" ? content : "");
	return {
		...message,
		...(typeof content === "string" ? {} : { content: [content], stopReason: "toolUse" }),
		usage: { ...message.usage, input, output, totalTokens: input + output },
		timestamp,
		completedAt: timestamp + 1_000,
	};
}

/** Every `text` prop under `node` (text and prose nodes), joined. */
function texts(node: UiNode): string {
	return untrack(() => {
		const text = (node.props() as { text?: unknown }).text;
		return [typeof text === "string" ? text : "", ...node.children().map(texts)].join(" ");
	});
}

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => resetSettingsForTest());

describe("rebuilt transcript turn footers", () => {
	it("gives every turn's answer its footer, with that turn's totals", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [
				user("list the files", AT),
				assistant(call, 1_000, 10, AT + 1_000),
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "a.txt" }],
					isError: false,
					timestamp: AT + 2_000,
				} as unknown as AgentMessage,
				assistant("One file: a.txt.", 2_000, 20, AT + 3_000),
				user("thanks", AT + 10_000),
				assistant("Anytime.", 500, 5, AT + 11_000),
			],
		} as unknown as SessionContext);

		// Each footer sits in the block of the answer that ended its turn, carrying the whole turn's totals.
		const footers = ctx.shell.transcript.blocks().flatMap(block =>
			withRole(block.node, "omp.turn.usage").map(footer => ({
				title: (footer.props() as { title?: unknown }).title,
				answer: texts(block.node),
			})),
		);
		expect(footers).toEqual([
			{
				title: expect.stringContaining("3,030 tokens"),
				answer: expect.stringContaining("One file: a.txt."),
			},
			{
				title: expect.stringContaining("505 tokens"),
				answer: expect.stringContaining("Anytime."),
			},
		]);
	});
	it("keeps a TTSR-rewound reply inside its turn: one footer, on the rerun, with both requests", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const rewound = { ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage;
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				rewound,
				{
					role: "custom",
					customType: "ttsr-injection",
					content: "Check the claim before continuing.",
					display: false,
					attribution: "agent",
					details: { rules: ["verify-claims"], matched: {} },
					timestamp: AT + 1_500,
				} as unknown as AgentMessage,
				assistant("final", 300, 10, AT + 2_000),
			],
		} as unknown as SessionContext);

		const footers = footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		expect(footers).toEqual([expect.stringContaining("520 tokens")]);
	});
	it("closes the turn on a TTSR-rewound reply whose rerun never came", () => {
		const render = (after: AgentMessage[]) => {
			const ctx = createInteractiveModeContext();
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			helpers.renderSessionContext({
				messages: [
					user("explain", AT),
					{ ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage,
					{
						role: "custom",
						customType: "ttsr-injection",
						content: "Check the claim before continuing.",
						display: false,
						attribution: "agent",
						details: { rules: ["verify-claims"], matched: {} },
						timestamp: AT + 1_500,
					} as unknown as AgentMessage,
					...after,
				],
			} as unknown as SessionContext);
			return footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		};

		// The next prompt starts a new turn: the rewound request was the last of its own.
		expect(render([user("next", AT + 10_000), assistant("next", 300, 10, AT + 11_000)])).toEqual([
			expect.stringContaining("210 tokens"),
			expect.stringContaining("310 tokens"),
		]);
		// The transcript ends there and no run streams: no rerun is coming.
		expect(render([])).toEqual([expect.stringContaining("210 tokens")]);
	});
	it("keeps the footer of an Esc-aborted reply that a judged rule warning follows", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const interrupted = { ...assistant("partial", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage;
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				interrupted,
				{
					role: "custom",
					customType: "ttsr-injection",
					content: "An earlier answer broke a rule.",
					display: false,
					attribution: "agent",
					details: { rules: ["verify-claims"] },
					timestamp: AT + 1_500,
				} as unknown as AgentMessage,
				assistant("next", 300, 10, AT + 2_000),
			],
		} as unknown as SessionContext);

		const footers = footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		expect(footers).toEqual([expect.stringContaining("210 tokens"), expect.stringContaining("310 tokens")]);
	});
	describe("a mid-turn rebuild while a TTSR-rewound reply awaits its rerun", () => {
		// A running turn: one tool-use request, then a reply a stream rule rewound.
		const runningTurn = {
			messages: [
				user("list the files", AT),
				assistant(call, 100, 5, AT + 1_000),
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "a.txt" }],
					isError: false,
					timestamp: AT + 2_000,
				} as unknown as AgentMessage,
				{ ...assistant("draft", 200, 10, AT + 3_000), stopReason: "aborted" } as AgentMessage,
				{
					role: "custom",
					customType: "ttsr-injection",
					content: "Check the claim before continuing.",
					display: false,
					attribution: "agent",
					details: { rules: ["verify-claims"], matched: {} },
					timestamp: AT + 3_500,
				} as unknown as AgentMessage,
			],
		} as unknown as SessionContext;
		const setup = () => {
			const ctx = createInteractiveModeContext({ session: { isStreaming: true } });
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			const controller = new EventController(ctx);
			ctx.eventController = controller;
			const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
			return { ctx, helpers, controller, footers };
		};

		it("hands the replayed requests and rewound reply to a controller that focus attach reset", async () => {
			const { helpers, controller, footers } = setup();
			controller.resetTranscriptAnchors();
			helpers.renderSessionContext(runningTurn);
			// The rerun may still come: the turn stays open.
			expect(footers()).toEqual([]);

			// The rerun never comes: the turn closes on the rewound reply with both requests it made.
			await controller.handleEvent({ type: "ttsr_rewind_cancelled" });
			expect(footers()).toEqual([expect.stringContaining("315 tokens")]);
		});

		it("keeps the controller's own count on an in-place rebuild and closes on the redrawn reply", async () => {
			const { ctx, helpers, controller, footers } = setup();
			controller.resetTranscriptAnchors();
			helpers.renderSessionContext(runningTurn);
			// An in-place rebuild redraws the same committed messages; the controller was not reset and
			// already counts both requests.
			ctx.shell.transcript.clear();
			helpers.renderSessionContext(runningTurn);
			expect(footers()).toEqual([]);

			await controller.handleEvent({ type: "ttsr_rewind_cancelled" });
			expect(footers()).toEqual([expect.stringContaining("315 tokens")]);
		});
	});
});
