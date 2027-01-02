import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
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
});
