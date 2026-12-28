import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STEP_SUMMARY_PURPOSE } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import { STEP_SUMMARY_MARKER } from "@oh-my-pi/pi-coding-agent/utils/caption";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { DEFAULT_USAGE_ITEMS, USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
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

type Assistant = Extract<AgentMessage, { role: "assistant" }>;

/** Whether `text` holds a request usage row: the turn footer also counts tokens, so its line is skipped. */
function hasUsageRow(text: string): boolean {
	return text.split("\n").some(line => line.includes(USAGE_LABEL) && !line.includes("this turn"));
}

function assistant(content: Assistant["content"], input = USAGE_INPUT, timestamp = USAGE_TS): Assistant {
	const message = createAssistantMessage("done");
	return { ...message, content, timestamp, usage: { ...message.usage, input, output: 7, totalTokens: input + 7 } };
}

function readTurn(id = "r1", path = "src/foo.ts", input = USAGE_INPUT, timestamp = USAGE_TS): AgentMessage[] {
	return [
		assistant([{ type: "toolCall", id, name: "read", arguments: { path } }], input, timestamp),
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

function replay(messages: AgentMessage[], showTokenUsage = true) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({
			"display.usage.items": showTokenUsage ? [...USAGE_ITEMS] : [...DEFAULT_USAGE_ITEMS],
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
		expect(blocks.filter(hasUsageRow)).toEqual(groups);
		const lines = groups[0]!.split("\n");
		const fooIndex = lines.findIndex(line => line.includes("src/foo.ts"));
		const firstUsageIndex = lines.findIndex(line => line.includes(USAGE_TS_LABEL));
		const barIndex = lines.findIndex(line => line.includes("src/bar.ts"));
		const secondUsageIndex = lines.findIndex(line => line.includes(SECOND_USAGE_TS_LABEL));
		expect(fooIndex).toBeLessThan(firstUsageIndex);
		expect(firstUsageIndex).toBeLessThan(barIndex);
		expect(barIndex).toBeLessThan(secondUsageIndex);
	});

	it("renders no usage row when showTokenUsage is off", () => {
		const blocks = replay(readTurn(), false);
		expect(blocks.some(hasUsageRow)).toBe(false);
		// Last block is the read group, not a usage row.
		expect(blocks.at(-1)).toContain("src/foo.ts");
	});

	it("keeps a standalone usage row, with the turn's local timestamp, below a non-read turn", () => {
		const blocks = replay([assistant([{ type: "text", text: "done" }])]);
		expect(blocks[0]).toContain("done");
		expect(blocks.at(-1)).toContain(USAGE_TS_LABEL);
		expect(hasUsageRow(blocks.at(-1) ?? "")).toBe(true);
		expect(blocks.at(-1)).not.toContain("done");
	});
});

describe("UiHelpers.renderSessionContext step captions", () => {
	const bashTurn: Message[] = [
		assistant([{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "bun check" } }]),
		{
			role: "toolResult",
			toolCallId: "b1",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			timestamp: USAGE_TS,
			isError: false,
		},
	];

	const CAPTION = "Ran the build checks";

	/** A session holding a prompt, then `bashTurn`, with the step's caption saved. */
	function sessionWithCaption(): SessionManager {
		const sessionManager = SessionManager.inMemory(process.cwd());
		sessionManager.appendMessage({ role: "user", content: "run the checks", timestamp: 1 });
		for (const message of bashTurn) sessionManager.appendMessage(message);
		journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" })?.(
			createAssistantMessage(CAPTION),
		);
		return sessionManager;
	}

	/** The usage row of `bashTurn` as rebuilt from `sessionManager`'s selected branch. */
	function rebuiltUsageRow(sessionManager: SessionManager, stepSummaries: boolean): string | undefined {
		const ctx = createInteractiveModeContext({
			sessionManager,
			settings: Settings.isolated({
				"display.usage.items": [...USAGE_ITEMS],
				"display.stepSummaries": stepSummaries,
			}),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		helpers.renderSessionContext({ messages: bashTurn } as SessionContext);
		return blockTexts(ctx).find(hasUsageRow);
	}

	it("shows the caption saved for a step on its rebuilt usage row", () => {
		const row = rebuiltUsageRow(sessionWithCaption(), true);
		expect(row).toContain(`${STEP_SUMMARY_MARKER} ${CAPTION}`);
		expect(row).toContain(USAGE_TS_LABEL);
	});

	it("leaves the usage row bare while display.stepSummaries is off", () => {
		const row = rebuiltUsageRow(sessionWithCaption(), false);
		expect(row).toContain(USAGE_TS_LABEL);
		expect(row).not.toContain(CAPTION);
	});
});
