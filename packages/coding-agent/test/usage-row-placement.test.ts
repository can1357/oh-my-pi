import type { Model } from "@oh-my-pi/pi-ai";
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

// 4242 → "4.2K": distinctive enough not to collide with a read group's render.
const USAGE_INPUT = 4242;
const USAGE_LABEL = "4.2K";
// Fixed local wall-clock time so the rendered stamp is deterministic across time zones.
// Single-digit month/day/hour/minute/second exercise the formatter's zero-padding.
const USAGE_TS = new Date(2026, 0, 2, 3, 4, 5).getTime();
const USAGE_TS_LABEL = "2026-01-02 03:04:05";
const SECOND_USAGE_TS = new Date(2026, 0, 2, 3, 4, 6).getTime();
const SECOND_USAGE_TS_LABEL = "2026-01-02 03:04:06";
const SUBSCRIPTION_MODEL = { provider: "test", id: "test" } as unknown as Model;

type Assistant = Extract<AgentMessage, { role: "assistant" }>;

function assistant(content: Assistant["content"], input = USAGE_INPUT, timestamp = USAGE_TS, cost?: number): Assistant {
	const message = createAssistantMessage("done");
	return {
		...message,
		content,
		timestamp,
		usage: {
			...message.usage,
			input,
			output: 7,
			totalTokens: input + 7,
			...(cost !== undefined
				? { cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } }
				: {}),
		},
	};
}

function readTurn(
	id = "r1",
	path = "src/foo.ts",
	input = USAGE_INPUT,
	timestamp = USAGE_TS,
	cost?: number,
): AgentMessage[] {
	return [
		assistant([{ type: "toolCall", id, name: "read", arguments: { path } }], input, timestamp, cost),
		{
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: "line1\nline2" }],
			timestamp,
			isError: false,
		},
	];
}

function replay(
	messages: AgentMessage[],
	showTokenUsage = true,
	showRequestCost?: boolean,
	usingSubscription = false,
) {
	const ctx = createInteractiveModeContext({
		...(usingSubscription
			? {
					viewSession: {
						modelRegistry: {
							find: () => SUBSCRIPTION_MODEL,
							isUsingSubscription: () => true,
						},
					},
				}
			: {}),
		settings: Settings.isolated({
			"display.showTokenUsage": showTokenUsage,
			...(showRequestCost === undefined ? {} : { "display.showRequestCost": showRequestCost }),
		}),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	helpers.renderSessionContext({ messages } as SessionContext);
	return blockTexts(ctx);
}

/** The transcript's blocks, each painted on its own as plain rows. */
function blockTexts(ctx: InteractiveModeContext): string[] {
	return ctx.shell.transcript.blocks().map(block =>
		createTestTerminal(() => ({ main: [block.node] }), {
			columns: 120,
			rows: 200,
		})
			.screen()
			.join("\n"),
	);
}

describe("UiHelpers.renderSessionContext token-usage row placement", () => {
	it("interleaves consecutive read-only turns with their paths in one group", () => {
		const blocks = replay([...readTurn(), ...readTurn("r2", "src/bar.ts", 2121, SECOND_USAGE_TS)]);
		const groups = blocks.filter(text => text.includes("src/foo.ts"));
		expect(groups).toHaveLength(1);
		expect(blocks.filter(text => text.includes(USAGE_LABEL))).toEqual(groups);
		const lines = groups[0]!.split("\n");
		const fooIndex = lines.findIndex(line => line.includes("src/foo.ts"));
		const firstUsageIndex = lines.findIndex(line => line.includes(USAGE_TS_LABEL));
		const barIndex = lines.findIndex(line => line.includes("src/bar.ts"));
		const secondUsageIndex = lines.findIndex(line => line.includes(SECOND_USAGE_TS_LABEL));
		expect(fooIndex).toBeLessThan(firstUsageIndex);
		expect(firstUsageIndex).toBeLessThan(barIndex);
		expect(barIndex).toBeLessThan(secondUsageIndex);
	});

	it("shows request costs on grouped read-only calls", () => {
		const blocks = replay(readTurn("r1", "src/foo.ts", USAGE_INPUT, USAGE_TS, 0.0012345));
		expect(blocks.some(text => text.includes("src/foo.ts") && text.includes("$0.0012"))).toBe(true);
	});
	it("uses the subscription unit for grouped request estimates", () => {
		const blocks = replay(readTurn("r1", "src/foo.ts", USAGE_INPUT, USAGE_TS, 0.0012345), true, undefined, true);
		const grouped = blocks.find(text => text.includes("src/foo.ts"));
		expect(grouped).toContain("S0.0012");
		expect(grouped).not.toContain("$0.0012");
	});

	it("hides request costs on grouped read-only calls when disabled", () => {
		const blocks = replay(readTurn("r1", "src/foo.ts", USAGE_INPUT, USAGE_TS, 0.0012345), true, false, true);
		expect(blocks.some(text => text.includes("$0.0012") || text.includes("S0.0012"))).toBe(false);
	});

	it("hides request costs on grouped read-only calls when disabled", () => {
		const blocks = replay(readTurn("r1", "src/foo.ts", USAGE_INPUT, USAGE_TS, 0.0012345), true, false, true);
		expect(blocks.some(text => text.includes("$0.0012") || text.includes("S0.0012"))).toBe(false);
	});

	it("renders no usage row when showTokenUsage is off", () => {
		const blocks = replay(readTurn(), false);
		expect(blocks.some(text => text.includes(USAGE_LABEL))).toBe(false);
		// Last block is the read group, not a usage row.
		expect(blocks.at(-1)).toContain("src/foo.ts");
	});

	it("keeps a standalone usage row, with the turn's local timestamp, below a non-read turn", () => {
		const blocks = replay([assistant([{ type: "text", text: "done" }])]);
		expect(blocks[0]).toContain("done");
		expect(blocks.at(-1)).toContain(USAGE_TS_LABEL);
		expect(blocks.at(-1)).toContain(USAGE_LABEL);
		expect(blocks.at(-1)).not.toContain("done");
	});
});
