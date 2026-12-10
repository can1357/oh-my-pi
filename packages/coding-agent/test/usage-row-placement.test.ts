import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STEP_SUMMARY_PURPOSE } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { STEP_SUMMARY_MARKER } from "../src/ui/overlays/panels/usage-row";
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
		settings: Settings.isolated({ "display.showTokenUsage": showTokenUsage }),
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

	/** A session holding a prompt, then `bashTurn`, with `reply` saved as the step's caption. */
	function sessionWithCaption(reply = CAPTION, stopReason: Assistant["stopReason"] = "stop") {
		const sessionManager = SessionManager.inMemory(process.cwd());
		const promptId = sessionManager.appendMessage({ role: "user", content: "run the checks", timestamp: 1 });
		for (const message of bashTurn) sessionManager.appendMessage(message);
		journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" })?.({
			...createAssistantMessage(reply),
			stopReason,
		});
		const captionId = sessionManager.getEntries().find(entry => entry.type === "model_usage")?.id;
		return { sessionManager, promptId, captionId: captionId! };
	}

	/** The usage row of `bashTurn` as rebuilt from `sessionManager`'s selected branch. */
	function rebuiltUsageRow(
		sessionManager: SessionManager,
		options: { stepSummaries?: boolean; obfuscator?: SecretObfuscator } = {},
	): string | undefined {
		const ctx = createInteractiveModeContext({
			sessionManager,
			session: { obfuscator: options.obfuscator },
			settings: Settings.isolated({
				"display.showTokenUsage": true,
				"display.stepSummaries": options.stepSummaries ?? true,
			}),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		helpers.renderSessionContext({ messages: bashTurn } as SessionContext);
		return blockTexts(ctx).find(text => text.includes(USAGE_LABEL));
	}

	it("shows the caption saved for a step on its rebuilt usage row", () => {
		const row = rebuiltUsageRow(sessionWithCaption().sessionManager);
		expect(row).toContain(`${STEP_SUMMARY_MARKER} ${CAPTION}`);
		expect(row).toContain(USAGE_TS_LABEL);
	});

	it("leaves the usage row bare while display.stepSummaries is off", () => {
		const row = rebuiltUsageRow(sessionWithCaption().sessionManager, { stepSummaries: false });
		expect(row).toContain(USAGE_TS_LABEL);
		expect(row).not.toContain(CAPTION);
	});

	it("leaves the usage row bare for a caption whose request failed", () => {
		const row = rebuiltUsageRow(sessionWithCaption("402 Insufficient Balance", "error").sessionManager);
		expect(row).toContain(USAGE_TS_LABEL);
		expect(row).not.toContain(STEP_SUMMARY_MARKER);
	});

	it("hides a caption saved for a step a rewind left off the branch, and shows it again once reselected", () => {
		const { sessionManager, promptId, captionId } = sessionWithCaption();
		// Rewind to the prompt and re-run the step: the re-run carries the same stamp but is not the captioned step.
		sessionManager.branch(promptId);
		for (const message of bashTurn) sessionManager.appendMessage(message);

		const rewound = rebuiltUsageRow(sessionManager);
		expect(rewound).toContain(USAGE_TS_LABEL);
		expect(rewound).not.toContain(CAPTION);

		sessionManager.branch(captionId);
		expect(rebuiltUsageRow(sessionManager)).toContain(`${STEP_SUMMARY_MARKER} ${CAPTION}`);
	});

	it("shows a caption the session kept as a secret placeholder with the secret restored", () => {
		const secret = "stepdigestfixture".repeat(2);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const { sessionManager } = sessionWithCaption(`Rotated ${obfuscator.obfuscate(secret)}`);
		expect(JSON.stringify(sessionManager.getEntries())).not.toContain(secret);

		expect(rebuiltUsageRow(sessionManager, { obfuscator })).toContain(`Rotated ${secret}`);
	});
});
