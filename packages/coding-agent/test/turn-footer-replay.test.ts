import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { createAssistantMessage } from "./helpers/agent-session-setup";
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

/** Every node under `node` (itself included) with native role `role`. */
function withRole(node: UiNode, role: string): UiNode[] {
	return untrack(() => {
		const own = (node.props() as { role?: unknown }).role === role ? [node] : [];
		return [...own, ...node.children().flatMap(child => withRole(child, role))];
	});
}

/** Title of every turn usage footer under `nodes`, in order. */
function footerTitles(nodes: readonly UiNode[]): unknown[] {
	return nodes.flatMap(node =>
		withRole(node, "omp.turn.usage").map(footer =>
			untrack(() => {
				const props = footer.props();
				return "title" in props ? props.title : undefined;
			}),
		),
	);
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

		// The terminal draws the same footer text right under the answer that ended each turn.
		const painted = ctx.shell.transcript
			.blocks()
			.map(block => {
				const rows = createTestTerminal(() => ({ main: [block.node] }), { columns: 120, rows: 200 })
					.screen()
					.map(line => line.trim());
				return rows.slice(0, rows.findLastIndex(line => line.length > 0) + 1);
			})
			.filter(lines => lines.some(line => line.endsWith("this turn")));
		const clock = currentTheme().symbols.symbol("icon.time");
		expect(painted.map(lines => lines.slice(-2))).toEqual([
			["One file: a.txt.", `${clock} 4.0s · 3K tok this turn`],
			["Anytime.", `${clock} 2.0s · 505 tok this turn`],
		]);
	});

	it("counts orchestration tokens in the request row as in the turn footer", () => {
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated({ "display.usage.items": [...USAGE_ITEMS] }),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const answer = assistant("Done.", 1_000, 10, AT + 1_000) as AssistantMessage;
		answer.usage = { ...answer.usage, orchestration: { input: 500, output: 5, cacheRead: 0 } };
		helpers.renderSessionContext({ messages: [user("go", AT), answer] } as unknown as SessionContext);

		const nodes = ctx.shell.transcript.blocks().map(block => block.node);
		const footer = nodes.flatMap(node => withRole(node, "omp.turn.usage"))[0];
		const props = untrack(() => footer?.props());
		expect(props && "title" in props ? props.title : undefined).toContain("(1,500 in · 15 out)");
		const screen = createTestTerminal(() => ({ main: nodes }), { columns: 120, rows: 200 })
			.screen()
			.join("\n");
		const { symbols } = currentTheme();
		expect(screen).toContain(`${symbols.symbol("icon.input")} 1.5K  ${symbols.symbol("icon.output")} 15`);
	});

	it("shows how long each API call took when request.duration is selected", () => {
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated({ "display.usage.items": ["request.duration"] }),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const answer = { ...(assistant("Done.", 1_000, 10, AT + 9_000) as AssistantMessage), duration: 8_200 };
		helpers.renderSessionContext({ messages: [user("go", AT), answer] } as unknown as SessionContext);

		const screen = createTestTerminal(() => ({ main: ctx.shell.transcript.blocks().map(block => block.node) }), {
			columns: 120,
			rows: 200,
		})
			.screen()
			.map(line => line.trim());
		expect(screen).toContain("took 8.2s");
	});

	it("shows each request's own cost when request.cost is selected", () => {
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated({ "display.usage.items": ["turn.cost", "request.cost"] }),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const priced = (message: AgentMessage, total: number): AgentMessage => {
			const answer = message as AssistantMessage;
			return { ...answer, usage: { ...answer.usage, cost: { ...answer.usage.cost, total } } };
		};
		helpers.renderSessionContext({
			messages: [
				user("list the files", AT),
				priced(assistant(call, 1_000, 10, AT + 1_000), 0.0042),
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "a.txt" }],
					isError: false,
					timestamp: AT + 2_000,
				} as unknown as AgentMessage,
				priced(assistant("One file: a.txt.", 2_000, 20, AT + 3_000), 0.45),
			],
		} as unknown as SessionContext);

		const screen = createTestTerminal(() => ({ main: ctx.shell.transcript.blocks().map(block => block.node) }), {
			columns: 120,
			rows: 200,
		})
			.screen()
			.map(line => line.trim());
		// Each request row carries its own call's cost; the footer sums the turn.
		expect(screen.filter(line => line === "$0.0042" || line === "$0.450")).toEqual(["$0.0042", "$0.450"]);
		expect(screen).toContain(`${currentTheme().symbols.symbol("icon.time")} $0.45 this turn`);
	});

	it("draws no request row when the selected request items have nothing to show", () => {
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated({ "display.usage.items": ["turn.tokens", "request.cache"] }),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [user("hi", AT), assistant("Hello.", 500, 5, AT + 1_000)],
		} as unknown as SessionContext);
		expect(ctx.shell.transcript.blocks().flatMap(block => withRole(block.node, "omp.usage.turn"))).toEqual([]);
	});

	it("draws only the selected turn items, and none while usage lines are off", () => {
		for (const [overrides, footer] of [
			[{ "display.usage.items": ["request.input"] }, undefined],
			[{ "display.usage.enabled": false }, undefined],
			[
				{ "display.usage.items": ["turn.tokens"] },
				`${currentTheme().symbols.symbol("icon.time")} 505 tok this turn`,
			],
		] as const) {
			const ctx = createInteractiveModeContext({ settings: Settings.isolated(overrides) });
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			helpers.renderSessionContext({
				messages: [user("hi", AT), assistant("Hello.", 500, 5, AT + 1_000)],
			} as unknown as SessionContext);
			const screen = ctx.shell.transcript
				.blocks()
				.flatMap(block => createTestTerminal(() => ({ main: [block.node] }), { columns: 120, rows: 200 }).screen())
				.join("\n");
			expect(screen).toContain("Hello.");
			const line = screen.split("\n").find(row => row.includes("this turn"));
			expect(line?.trim()).toBe(footer);
		}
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
	it("looks past a voice turn saved between a TTSR-rewound reply and its reminder", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				{ ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage,
				// A voice turn that finished while the rerun was delayed: display-only, outside the run.
				{
					role: "custom",
					customType: "live-transcript",
					content: "still there?",
					display: true,
					excludeFromContext: true,
					details: "user",
					timestamp: AT + 1_200,
				} as unknown as AgentMessage,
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
	it("looks past a context-excluded row flushed between a TTSR-rewound reply and its reminder", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				{ ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage,
				// A background tan dispatched mid-run: its breadcrumb is drawn when the run ends, before the rerun.
				{
					role: "custom",
					customType: "background-tan-dispatch",
					content: "Audit the docs.",
					display: true,
					excludeFromContext: true,
					attribution: "agent",
					timestamp: AT + 1_200,
				} as unknown as AgentMessage,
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
	it("keeps the turn open past a context-excluded row while the pending rewind's reminder is unsaved", async () => {
		const ctx = createInteractiveModeContext({
			session: { isStreaming: false, isTtsrAbortPending: true, ttsrAbortTarget: AT + 1_000 },
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		ctx.eventController = controller;
		controller.resetTranscriptAnchors();
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				{ ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage,
				{
					role: "custom",
					customType: "background-tan-dispatch",
					content: "Audit the docs.",
					display: true,
					excludeFromContext: true,
					attribution: "agent",
					timestamp: AT + 1_200,
				} as unknown as AgentMessage,
			],
		} as unknown as SessionContext);
		const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		expect(footers()).toEqual([]);

		await controller.handleEvent({ type: "ttsr_rewind_cancelled" });
		expect(footers()).toEqual([expect.stringContaining("210 tokens")]);
	});
	it("looks past a hidden agent record saved between a TTSR-rewound reply and its reminder", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				{ ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage,
				// A background tan finished while the rerun was delayed: its model-facing record is hidden, in context.
				{
					role: "custom",
					customType: "tan-result",
					content: "The background tan finished.",
					display: false,
					attribution: "agent",
					details: { jobId: "job-1", agentId: "tan-1", work: "Audit the docs.", failed: false, durationMs: 1 },
					timestamp: AT + 1_200,
				} as unknown as AgentMessage,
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
	it("keeps the footer of an aborted reply that a deferred rule notice follows", () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [
				user("explain", AT),
				{ ...assistant("partial", 200, 10, AT + 1_000), stopReason: "aborted" } as AgentMessage,
				{
					role: "custom",
					customType: "ttsr-injection",
					content: "Output matched a rule.",
					display: false,
					attribution: "agent",
					details: { rules: ["verify-claims"], matched: {}, deliveryId: 1 },
					timestamp: AT + 1_500,
				} as unknown as AgentMessage,
				assistant("next", 300, 10, AT + 2_000),
			],
		} as unknown as SessionContext);

		const footers = footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		expect(footers).toEqual([expect.stringContaining("210 tokens"), expect.stringContaining("310 tokens")]);
	});
	describe("a saved rewind cancellation", () => {
		const draftAndCancel = [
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
			{
				role: "custom",
				customType: "ttsr-rewind-cancelled",
				content: "",
				display: false,
				attribution: "agent",
				excludeFromContext: true,
				timestamp: AT + 1_600,
			} as unknown as AgentMessage,
			// A run no prompt starts (a voice delegation): it is a turn of its own.
			{
				role: "custom",
				customType: "live-delegation",
				content: "Run the tests.",
				display: true,
				attribution: "agent",
				timestamp: AT + 5_000,
			} as unknown as AgentMessage,
			assistant("done", 300, 10, AT + 6_000),
		];
		const render = (context: { messages: AgentMessage[]; clipped?: boolean }) => {
			const ctx = createInteractiveModeContext();
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			helpers.renderSessionContext(context as unknown as SessionContext);
			return footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		};

		it("ends the turn there when the next run has no prompt", () => {
			expect(render({ messages: [user("explain", AT), ...draftAndCancel] })).toEqual([
				expect.stringContaining("210 tokens"),
				expect.stringContaining("310 tokens"),
			]);
		});

		it("shows the next run's totals in a clipped replay that opened inside the cancelled turn", () => {
			// The draft's run started above the clip: it gets no totals; the voice run is seen whole.
			expect(render({ messages: draftAndCancel, clipped: true })).toEqual([expect.stringContaining("310 tokens")]);
		});
	});
	it("keeps the footer of an older branch's aborted reply in a replica while the session's rewind is pending", () => {
		const ctx = createInteractiveModeContext({ session: { isStreaming: true, isTtsrAbortPending: true } });
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		// A sibling branch's history ending in a reply the user aborted (the rewind page's replica).
		const steps = helpers.replaySteps(ctx, {
			messages: [user("explain", AT), { ...assistant("partial", 200, 10, AT + 1_000), stopReason: "aborted" }],
		} as unknown as SessionContext);
		while (!steps.next().done) {}

		const footers = footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		expect(footers).toEqual([expect.stringContaining("210 tokens")]);
	});
	it("closes a replica's rewound reply that no rerun followed while the live session streams", () => {
		const ctx = createInteractiveModeContext({ session: { isStreaming: true, isTtsrAbortPending: true } });
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		// History a crash left mid-rewind: the reminder was saved, the rerun never ran.
		const steps = helpers.replaySteps(ctx, {
			messages: [
				user("explain", AT),
				{ ...assistant("draft", 200, 10, AT + 1_000), stopReason: "aborted" },
				{
					role: "custom",
					customType: "ttsr-injection",
					content: "Check the claim before continuing.",
					display: false,
					attribution: "agent",
					details: { rules: ["verify-claims"], matched: {} },
					timestamp: AT + 1_500,
				},
			],
		} as unknown as SessionContext);
		while (!steps.next().done) {}

		const footers = footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
		expect(footers).toEqual([expect.stringContaining("210 tokens")]);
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

		it("keeps the turn open when the rebuild runs before the rewind's reminder is saved", async () => {
			const ctx = createInteractiveModeContext({
				session: { isStreaming: true, isTtsrAbortPending: true, ttsrAbortTarget: AT + 3_000 },
			});
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			const controller = new EventController(ctx);
			ctx.eventController = controller;
			const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
			controller.resetTranscriptAnchors();
			// The aborted reply is saved; its reminder lands only when the delayed rerun starts.
			helpers.renderSessionContext({ messages: runningTurn.messages.slice(0, -1) } as unknown as SessionContext);
			expect(footers()).toEqual([]);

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

		it("keeps the turn open when a scheduled continuation's loop ended before the rewind's rerun", async () => {
			// The aborted continuation returned and released its bracket; the coordinator's retry is still due.
			const ctx = createInteractiveModeContext({
				session: { isStreaming: false, isTtsrAbortPending: true, ttsrAbortTarget: AT + 3_000 },
			});
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			const controller = new EventController(ctx);
			ctx.eventController = controller;
			const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
			controller.resetTranscriptAnchors();
			helpers.renderSessionContext({ messages: runningTurn.messages.slice(0, -1) } as unknown as SessionContext);
			expect(footers()).toEqual([]);

			await controller.handleEvent({ type: "ttsr_rewind_cancelled" });
			expect(footers()).toEqual([expect.stringContaining("315 tokens")]);
		});

		it("keeps the turn's prompt clock across a rebuild between a continuation's loops", async () => {
			const ctx = createInteractiveModeContext({
				session: { isStreaming: false, isTtsrAbortPending: true, ttsrAbortTarget: AT + 3_000 },
			});
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			const controller = new EventController(ctx);
			ctx.eventController = controller;
			const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
			controller.resetTranscriptAnchors();
			helpers.renderSessionContext({ messages: runningTurn.messages.slice(0, -1) } as unknown as SessionContext);

			// The turn ran from its prompt (AT) to the rewound reply's completion (AT + 4s).
			await controller.handleEvent({ type: "ttsr_rewind_cancelled" });
			expect(footers()).toEqual(["This turn: 4.0s · 315 tokens (300 in · 15 out)"]);
		});

		it("keeps the turn open on the empty aborted tail of a tool-use response the pending rewind interrupted", async () => {
			// The rule fired after the response ended with `toolUse`: the loop unwinds through the tool and appends an
			// empty aborted tail, while the pending rewind still names the tool-use response.
			const ctx = createInteractiveModeContext({
				session: { isStreaming: false, isTtsrAbortPending: true, ttsrAbortTarget: AT + 1_000 },
			});
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			const controller = new EventController(ctx);
			ctx.eventController = controller;
			const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
			controller.resetTranscriptAnchors();
			const tail = { ...assistant("", 100, 5, AT + 3_000), content: [], stopReason: "aborted" } as AgentMessage;
			helpers.renderSessionContext({
				messages: [...runningTurn.messages.slice(0, 3), tail],
			} as unknown as SessionContext);
			expect(footers()).toEqual([]);

			await controller.handleEvent({ type: "ttsr_rewind_cancelled" });
			expect(footers()).toEqual([expect.stringContaining("210 tokens")]);
		});

		it("closes an older aborted reply when the pending rewind interrupted a newer, unsaved response", async () => {
			// A bare resume after the user aborted a reply: a rule interrupts the resumed response, which is
			// not saved yet when the rebuild runs, so the history still ends at the older aborted reply.
			const ctx = createInteractiveModeContext({
				session: { isStreaming: true, isTtsrAbortPending: true, ttsrAbortTarget: AT + 5_000 },
			});
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
			const controller = new EventController(ctx);
			ctx.eventController = controller;
			const footers = () => footerTitles(ctx.shell.transcript.blocks().map(block => block.node));
			controller.resetTranscriptAnchors();
			helpers.renderSessionContext({
				messages: [user("explain", AT), { ...assistant("partial", 200, 10, AT + 1_000), stopReason: "aborted" }],
			} as unknown as SessionContext);

			// The user's abort ended that turn: its footer stays, and the resumed run is not counted into it.
			expect(footers()).toEqual([expect.stringContaining("210 tokens")]);
		});
	});
});
