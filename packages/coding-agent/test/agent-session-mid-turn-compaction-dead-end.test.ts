import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	compactionResult,
	inlineExtensionRunner,
	toolCallResponse,
	useSessionHarness,
	stubTool,
} from "./helpers/agent-session-8";

const DEAD_END_WARNING = "Compaction freed too little context to make progress";

/** Threshold-tripping tool-call turns, then a final answer. */
function toolLoop(...ids: string[]): MockResponse[] {
	const turns = ids.map((id): MockResponse => ({ ...toolCallResponse("noop", {}, id), usage: { input: 190_000 } }));
	return [...turns, { content: ["done"] }];
}

describe("AgentSession mid-turn compaction dead-end", () => {
	const harness = useSessionHarness();

	/**
	 * A `session_before_compact` hook answers, so viable compactions make no LLM call; an async `message_end` hook
	 * keeps each turn off the branch until its persistence settles.
	 */
	async function createSession(options: MockModelOptions & { thresholdTokens?: number }) {
		harness.authStorage.keys.setRuntime("mock", "test-key");
		const mock = createMockModel(options);
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("message_end", async () => {
				await Promise.resolve();
			});
			pi.on("session_before_compact", event => ({ compaction: compactionResult(event.preparation) }));
		});
		const { session } = harness.create({
			mock,
			model: mock,
			sessionManager,
			tools: [stubTool("noop")],
			agent: { convertToLlm },
			config: { extensionRunner },
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": options.thresholdTokens ?? 100_000,
				"compaction.midTurnEnabled": true,
				"compaction.autoContinue": false,
				"todo.enabled": false,
			},
		});
		const state = { session, mock, notices: [] as string[], compactionStarts: 0, compactionResults: 0 };
		session.subscribe(event => {
			if (event.type === "notice") state.notices.push(event.message);
			else if (event.type === "auto_compaction_start") state.compactionStarts++;
			else if (event.type === "auto_compaction_end" && event.result) state.compactionResults++;
		});
		return state;
	}

	it("compacts older reasoning before continuing a long turn with the full output allowance", async () => {
		const olderThinking = `older-step ${"r".repeat(87_382)}`;
		const latestThinking = `latest-step ${"r".repeat(67_448)}`;
		const thinkingTurn = (thinking: string, id: string, input: number, output: number): MockResponse => ({
			content: [
				{ type: "thinking", thinking },
				{ type: "toolCall", id, name: "noop", arguments: {} },
			],
			usage: { input, output },
		});
		const state = await createSession({
			contextWindow: 117_120,
			maxTokens: 55_000,
			thresholdTokens: 45_000,
			responses: [
				thinkingTurn(olderThinking, "first", 44_654, 22_608),
				thinkingTurn(latestThinking, "second", 44_806, 18_840),
				{ content: ["done"] },
			],
		});

		await state.session.prompt("Continue the review");
		const continued = state.mock.calls[2]!;
		const continuedThinking = continued.context.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.filter(block => block.type === "thinking").map(block => block.thinking)
				: [],
		);
		expect(continuedThinking).not.toContain(olderThinking);
		expect(continuedThinking).toContain(latestThinking);
		expect(continued.options?.maxTokens ?? state.session.model?.maxTokens).toBe(55_000);
		expect(state.compactionResults).toBe(2);
		expect(state.notices.filter(message => message.includes(DEAD_END_WARNING))).toEqual([]);
	});

	it("reports a turn without a cut point once and continues without another attempt", async () => {
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const state = await createSession({ responses: toolLoop("noop-1", "noop-2", "noop-3") });
		const notices = [expect.stringContaining(DEAD_END_WARNING), expect.stringContaining("Compaction failed")];

		await state.session.prompt("Run the tools before answering");
		expect(state.mock.calls).toHaveLength(4);
		expect(state.notices).toEqual(notices);
		expect(state.compactionStarts).toBe(1);
	});
});
