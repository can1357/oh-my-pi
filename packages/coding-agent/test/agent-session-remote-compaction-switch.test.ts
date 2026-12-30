/**
 * An OpenAI remote compaction stores the compacted history in an opaque, provider-bound payload and only a placeholder
 * summary. A model that cannot replay that payload must read the history behind it instead of the placeholder, from
 * the first request after the switch, and a target too small for that history must compact it before sending. A
 * session-only switch onto such a target lands at once and leaves that compaction to the target's next turn.
 */
import { beforeAll, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	appendTrimmableTurn,
	assistantMessage,
	compactionResult,
	useSessionHarness,
	userMessage,
} from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";

const gpt = getBundledModel("openai", "gpt-5.4")!;
const claude = getBundledModel("anthropic", "claude-opus-5-5")!;
const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };

function gptReply(text: string, input: number) {
	const usage = { ...assistantMessage().usage, input, output: 0, totalTokens: input };
	return assistantMessage(text, { api: gpt.api, provider: gpt.provider, model: gpt.id, usage });
}

/**
 * `trimmableTurns` turns of tool output and `turns` GPT turns behind an OpenAI remote compaction, then one kept reply
 * (the small post-compaction usage).
 */
function seedRemoteCompaction(turns: number, trimmableTurns: number): SessionManager {
	const sessionManager = SessionManager.inMemory();
	for (let i = 0; i < trimmableTurns; i++) appendTrimmableTurn(sessionManager);
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage(userMessage(`${FACT} ${i}: ${filler}`));
		if (i === 0) {
			sessionManager.appendMessage({
				...gptReply("", 100),
				content: [],
				stopReason: "error",
				retryRecovery: { kind: "auto-retry", status: "superseded", attempt: 1, recovery: "plain", note: "retried" },
			});
		}
		lastId = sessionManager.appendMessage(gptReply(`reply ${i}: ${filler}`, 1_000 + i * 400));
	}
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	sessionManager.appendCompaction(PLACEHOLDER, "Remote compaction", lastId, turns * 400, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: { provider: gpt.provider, replacementHistory: [compactionItem], compactionItem },
		},
	});
	sessionManager.appendMessage(userMessage("After compaction."));
	sessionManager.appendMessage(gptReply("Post-compaction reply.", 2_000));
	return sessionManager;
}

function countFacts(text: string): number {
	return text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
}

describe("switch after an OpenAI remote compaction", () => {
	const harness = useSessionHarness();
	beforeAll(() => harness.authStorage.keys.setRuntime("openai", "test-key"));

	function startSession(turns: number, settings: Record<string, unknown> = {}, trimmableTurns = 0) {
		const sessionManager = seedRemoteCompaction(turns, trimmableTurns);
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation(async (preparation, model) =>
				compactionResult(preparation, `summary by ${model.provider}`),
			);
		const created = harness.create({
			mock: { handler: { content: ["ok"] } },
			model: gpt,
			messages: sessionManager.buildSessionContext().messages,
			sessionManager,
			settings: { "compaction.enabled": true, ...settings },
			agent: { convertToLlm },
		});
		return { ...created, compactSpy };
	}

	it("sends the history behind the compaction to Claude, and the native payload after a switch back", async () => {
		const { session, mock } = startSession(6, { "compaction.enabled": false });

		await session.setModel(claude);
		await session.prompt("What came before the compaction?");
		const toClaude = JSON.stringify(mock.calls[0]!.context.messages);
		expect(countFacts(toClaude)).toBe(6);
		expect(toClaude).not.toContain(PLACEHOLDER);
		expect(toClaude).not.toContain(NATIVE_STATE);
		expect(toClaude).toContain("Post-compaction reply.");

		await session.setModel(gpt);
		await session.prompt("Continue.");
		const toGpt = JSON.stringify(mock.calls[1]!.context.messages);
		expect(countFacts(toGpt)).toBe(0);
		expect(toGpt).toContain(PLACEHOLDER);
	});

	it("counts a hidden failed attempt together with the reply that a model switch brings back", async () => {
		const { session } = startSession(2, { "compaction.enabled": false });
		// GPT reads the native payload, so only the reply after the compaction is live.
		expect(session.getSessionStats().tokens.input).toBe(2_000);

		await session.setModel(claude);
		expect(session.getSessionStats().tokens.input).toBe(100 + 1_000 + 1_400 + 2_000);

		await session.setModel(gpt);
		expect(session.getSessionStats().tokens.input).toBe(2_000);
	});

	it("compacts the history before the first request to a target whose window cannot hold it", async () => {
		const { session, mock, compactSpy } = startSession(160, { "compaction.methodOrder": ["soft"] });

		await session.setModel({ ...claude, contextWindow: 64_000, maxTokens: 8_000 });
		await session.prompt("What came before the compaction?");

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const [preparation, compactionModel] = compactSpy.mock.calls[0]!;
		expect(compactionModel.provider).toBe("anthropic");
		expect(countFacts(JSON.stringify(preparation.messagesToSummarize))).toBeGreaterThan(80);
		expect(preparation.previousSummary).toBeUndefined();

		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("summary by anthropic");
		expect(sent).not.toContain(PLACEHOLDER);
		expect(countFacts(sent)).toBeLessThan(80);
	});

	it("/switch onto history behind the compaction that the target cannot hold lands at once and owes a model-switch pass", async () => {
		// Well under the default idle threshold, but over the target's own compaction trigger, with enough tool output
		// for a shake to pay off.
		const { session, sessionManager, compactSpy } = startSession(
			160,
			{ "compaction.methodOrder": ["remote", "soft"] },
			8,
		);
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext");
		// The viewed usage fits the target; the history behind the compaction does not.
		expect(session.getContextUsage()!.tokens).toBeLessThan(64_000);

		await new SelectorController(createInteractiveModeContext({ session })).switchSessionModel(smallClaude);

		expect(session.model?.provider).toBe("anthropic");
		expect(handoffSpy).not.toHaveBeenCalled();
		expect(compactSpy).not.toHaveBeenCalled();
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("remote");
		expect(countFacts(JSON.stringify(session.agent.state.messages))).toBe(160);
		const pending = session.getPendingColdCompaction();
		expect(pending?.reason).toBe("model-switch");
		expect(pending?.methods).toContain("shake");
	});

	// Claude's native lane sends the history to Claude itself, which rejects more than its window holds.
	it.each([
		["skips it for history over the window", smallClaude, {}, "soft"],
		[
			"keeps it for history the window holds",
			{ ...claude, contextWindow: 200_000 },
			{ "compaction.thresholdTokens": 20_000 },
			"remote",
		],
	] as const)("Claude's native remote compaction %s", async (_label, target, extra, method) => {
		const { session, sessionManager, compactSpy } = startSession(160, {
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.idleEnabled": false,
			...extra,
		});

		await session.setModel(target);
		await session.prompt("What came before the compaction?");

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe(method);
	});

	// Native lanes run before a configured endpoint, so an endpoint does not make the remote method portable.
	it.each([
		["no remote endpoint", {}],
		["a remote endpoint", { "compaction.remoteEndpoint": "https://compactor.invalid/summarize" }],
	])("skips the OpenAI remote method for a reader that cannot replay it, with %s", async (_label, extra) => {
		const { session, sessionManager, compactSpy } = startSession(160, {
			"compaction.methodOrder": ["remote", "soft"],
			...extra,
		});

		// The history behind the compaction fits the reader, so the configured methods run.
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext");

		const result = await session.compact(undefined, { readerModel: claude });

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(result.summary).toBe("summary by openai");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		// Soft summarization re-expands the history behind the remote boundary.
		expect(countFacts(JSON.stringify(compactSpy.mock.calls[0]![0].messagesToSummarize))).toBeGreaterThan(0);
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("soft");
	});
});
