/**
 * The session cost the status bar shows used to be a hand-rolled loop over
 * session entries that only counted `assistant` messages. A `task` subagent reports its spend
 * in a toolResult, so every delegated dollar was missing.
 *
 * It now reads the session manager's cumulative rollup, which folds in `task`
 * tool results and spans every entry in the session rather than the live
 * transcript window, so compaction does not roll the totals back.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { disposeStatusLines, lineText, statusLine } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	disposeStatusLines();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function usage(total: number): Usage {
	return {
		input: 1_000,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1_100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
	};
}

/** A cost-only status line over a real session whose transcript `write` appends. */
async function costLine(
	write: (manager: SessionManager, assistant: (cost: number, timestamp: number) => AssistantMessage) => void,
) {
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	const target = modelRegistry.getAll().find(candidate => (candidate.contextWindow ?? 0) > 0) as Model;
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	write(manager, (cost, timestamp) => ({
		role: "assistant",
		content: [{ type: "text", text: "step" }],
		api: target.api,
		provider: target.provider,
		model: target.id,
		timestamp,
		stopReason: "stop",
		usage: usage(cost),
	}));
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model: target,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
	});
	cleanups.push(() => session.dispose());
	return statusLine(session, { preset: "custom", leftSegments: ["cost"], rightSegments: [] });
}

describe("status bar session cost", () => {
	it("counts a task toolResult's usage in the session total", async () => {
		const line = await costLine((manager, assistant) => {
			manager.appendMessage({ role: "user", content: "delegate this", timestamp: 1 });
			manager.appendMessage({
				...assistant(1, 2),
				content: [{ type: "toolCall", id: "call-1", name: "task", arguments: { prompt: "work" } }],
				stopReason: "toolUse",
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "task",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: 3,
				details: { usage: usage(2) },
			});
		});
		// $1 from the parent's assistant turn plus $2 from the subagent task result.
		expect(line.facts().usage.cost).toBeCloseTo(3);
		// The bar shows the parent's own spend and the delegated spend beside it.
		expect(lineText(line)).toContain("$1.00 (+2.00)");
	});

	it("keeps pre-compaction cost in the session total", async () => {
		const line = await costLine((manager, assistant) => {
			manager.appendMessage({ role: "user", content: "long work", timestamp: 1 });
			manager.appendMessage(assistant(4, 2));
			// Compaction keeps only the last exchange, so the $4 turn drops out of the
			// live context without ever being refunded from the session's spend.
			const keptEntryId = manager.appendMessage(assistant(2, 3));
			manager.appendCompaction("summary of the long work", "summary", keptEntryId, 5_000, { tokensAfter: 5_000 });
			manager.appendMessage({ role: "user", content: "carry on", timestamp: 4 });
			manager.appendMessage(assistant(1, 5));
		});
		expect(line.facts().usage.cost).toBeCloseTo(7);
		expect(lineText(line)).toContain("$7.00");
	});
});
