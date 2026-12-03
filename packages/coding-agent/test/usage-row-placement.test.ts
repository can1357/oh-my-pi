import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { RequestBillingMode } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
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

function assistant(
	content: Assistant["content"],
	options: {
		input?: number;
		output?: number;
		timestamp?: number;
		cost?: number;
		billingMode?: RequestBillingMode;
		credentialId?: number;
	} = {},
): Assistant {
	const input = options.input ?? USAGE_INPUT;
	const output = options.output ?? 7;
	const message = createAssistantMessage("done");
	return {
		...message,
		content,
		timestamp: options.timestamp ?? USAGE_TS,
		...(options.billingMode !== undefined ? { billingMode: options.billingMode } : {}),
		...(options.credentialId !== undefined ? { credentialId: options.credentialId } : {}),
		usage: {
			...message.usage,
			input,
			output,
			totalTokens: input + output,
			...(options.cost !== undefined
				? { cost: { input: options.cost, output: 0, cacheRead: 0, cacheWrite: 0, total: options.cost } }
				: {}),
		},
	};
}

function readTurn(
	id = "r1",
	path = "src/foo.ts",
	options: {
		input?: number;
		output?: number;
		timestamp?: number;
		cost?: number;
		billingMode?: RequestBillingMode;
		credentialId?: number;
	} = {},
): AgentMessage[] {
	const timestamp = options.timestamp ?? USAGE_TS;
	return [
		assistant([{ type: "toolCall", id, name: "read", arguments: { path } }], { ...options, timestamp }),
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
	options: { showTokenUsage?: boolean; showRequestCost?: boolean; authStorage?: AuthStorage } = {},
) {
	const ctx = createInteractiveModeContext({
		...(options.authStorage ? { viewSession: { modelRegistry: { authStorage: options.authStorage } } } : {}),
		settings: Settings.isolated({
			"display.showTokenUsage": options.showTokenUsage ?? true,
			...(options.showRequestCost === undefined ? {} : { "display.showRequestCost": options.showRequestCost }),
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
		const blocks = replay([...readTurn(), ...readTurn("r2", "src/bar.ts", { input: 2121, timestamp: SECOND_USAGE_TS })]);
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

	it("shows request costs on grouped read-only calls using the turn's billing mode", () => {
		const metered = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, billingMode: "metered" }));
		expect(metered.some(text => text.includes("src/foo.ts") && text.includes("$0.0012"))).toBe(true);

		const sub = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, billingMode: "subscription" }));
		const grouped = sub.find(text => text.includes("src/foo.ts"));
		expect(grouped).toContain("S0.0012");
		expect(grouped).not.toContain("$0.0012");
	});

	it("hides request costs on grouped read-only calls when disabled", () => {
		const blocks = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, billingMode: "subscription" }), {
			showRequestCost: false,
		});
		expect(blocks.some(text => text.includes("$0.0012") || text.includes("S0.0012"))).toBe(false);
	});

	it("keeps persisted billing units across replay even after credentials change", async () => {
		const auth = createInMemoryAuthStorage();
		try {
			await auth.credentials.set("anthropic", {
				type: "oauth",
				access: "tok",
				refresh: "ref",
				expires: Date.now() + 60_000,
			});
			const storedId = auth.credentials.list("anthropic")[0]!.id;

			// A metered turn stays `$` even when the provider pool now holds a subscription.
			const metered = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, billingMode: "metered" }), {
				authStorage: auth,
			});
			expect(metered.find(text => text.includes("src/foo.ts"))).toContain("$0.0012");

			// A legacy turn without `billingMode` resolves its exact stored `credentialId`.
			const legacy = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, credentialId: storedId }), {
				authStorage: auth,
			});
			expect(legacy.find(text => text.includes("src/foo.ts"))).toContain("S0.0012");

			// After logout, persisted `billingMode` survives while an unattributed legacy row omits the unit.
			await auth.credentials.remove("anthropic");
			const persisted = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, billingMode: "subscription" }), {
				authStorage: auth,
			});
			expect(persisted.find(text => text.includes("src/foo.ts"))).toContain("S0.0012");

			const orphaned = replay(readTurn("r1", "src/foo.ts", { cost: 0.0012345, credentialId: storedId }), {
				authStorage: auth,
			});
			const orphanedGroup = orphaned.find(text => text.includes("src/foo.ts"));
			expect(orphanedGroup).not.toContain("$0.0012");
			expect(orphanedGroup).not.toContain("S0.0012");
		} finally {
			auth.close();
		}
	});

	it("retains cost-only rows with zero token counts when request costs are enabled", () => {
		const costOnly = assistant([{ type: "text", text: "done" }], {
			input: 0,
			output: 0,
			cost: 0.0012345,
			billingMode: "metered",
		});
		expect(replay([costOnly]).at(-1)).toContain("$0.0012");
		expect(replay([costOnly], { showRequestCost: false }).some(text => text.includes("$0.0012"))).toBe(false);
	});

	it("renders no usage row when showTokenUsage is off", () => {
		const blocks = replay(readTurn(), { showTokenUsage: false });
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
