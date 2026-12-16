/**
 * An OpenAI remote compaction stores the compacted history in an opaque, provider-bound payload and only a placeholder
 * summary. A model that cannot replay that payload must read the history behind it instead of the placeholder, from
 * the first request after the switch, and a target too small for that history must compact it before sending: the
 * model that reads the compaction hands off in one request, and the target summarizes the history itself only when
 * that handoff fails. A session-only switch onto such a target lands at once and leaves that compaction to the
 * target's next turn.
 */
import { beforeAll, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, compactionResult, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";
const HANDOFF_GOAL = "Continue from the handoff";
const HANDOFF = `## Goal\n${HANDOFF_GOAL}`;

const gpt = getBundledModel("openai", "gpt-5.4")!;
const claude = getBundledModel("anthropic", "claude-opus-5-5")!;
const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };

function gptReply(text: string, input: number) {
	const usage = { ...assistantMessage().usage, input, output: 0, totalTokens: input };
	return assistantMessage(text, { api: gpt.api, provider: gpt.provider, model: gpt.id, usage });
}

/** `turns` GPT turns behind an OpenAI remote compaction, then one kept reply (the small post-compaction usage). */
function seedRemoteCompaction(turns: number): SessionManager {
	const sessionManager = SessionManager.inMemory();
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage(userMessage(`${FACT} ${i}: ${filler}`));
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

	function startSession(turns: number, settings: Record<string, unknown> = {}) {
		const sessionManager = seedRemoteCompaction(turns);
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

	it("hands off from the model that reads the compaction before the first request to a target that cannot hold the history behind it", async () => {
		const { session, sessionManager, mock, compactSpy } = startSession(160, {
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.idleEnabled": false,
		});
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);

		await session.setModel(smallClaude);
		await session.prompt("What came before the compaction?");

		// One request by the model that reads the compaction, over its compact context.
		expect(handoffSpy).toHaveBeenCalledTimes(1);
		const [context, handoffModel] = handoffSpy.mock.calls[0]!;
		expect(handoffModel.provider).toBe("openai");
		expect(countFacts(JSON.stringify(context.messages))).toBe(0);
		expect(JSON.stringify(context.messages)).toContain(NATIVE_STATE);
		expect(compactSpy).not.toHaveBeenCalled();
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("handoff");

		const toClaude = JSON.stringify(mock.calls[0]!.context.messages);
		expect(toClaude).toContain(HANDOFF_GOAL);
		expect(toClaude).not.toContain(PLACEHOLDER);
		expect(countFacts(toClaude)).toBeLessThan(80);
	});

	it("hands off from the newest model that reads the compaction, past a newer one that cannot", async () => {
		const { session, sessionManager } = startSession(160, {
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.idleEnabled": false,
		});
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);
		// Claude (credentialed by the harness) answered after the compaction: the newest model on the branch, but no
		// reader of it.
		sessionManager.appendMessage(userMessage("And now?"));
		sessionManager.appendMessage(
			assistantMessage("Claude reply.", { api: claude.api, provider: claude.provider, model: claude.id }),
		);

		await session.setModel(smallClaude);
		await session.prompt("What came before the compaction?");

		expect(handoffSpy).toHaveBeenCalledTimes(1);
		expect(handoffSpy.mock.calls[0]![1].provider).toBe("openai");
	});

	it("leaves the history to the target when offline mode keeps requests on its provider", async () => {
		const { session, compactSpy } = startSession(160, {
			"compaction.methodOrder": ["soft"],
			"models.offline": true,
		});
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext");

		await session.setModel(smallClaude);
		await session.prompt("What came before the compaction?");

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy.mock.calls[0]![1].provider).toBe("anthropic");
	});

	it("summarizes the history with the target when that handoff fails", async () => {
		const { session, mock, compactSpy } = startSession(160, { "compaction.methodOrder": ["soft"] });
		const handoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockRejectedValue(new Error("usage limit reached"));

		await session.setModel(smallClaude);
		await session.prompt("What came before the compaction?");

		expect(handoffSpy).toHaveBeenCalledTimes(1);
		expect(handoffSpy.mock.calls[0]![1].provider).toBe("openai");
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
		// Well under the default idle threshold, but over the target's own compaction trigger.
		const { session, sessionManager, compactSpy } = startSession(160, {
			"compaction.methodOrder": ["remote", "soft"],
		});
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
		// No handoff reaches the target, so its own methods compact the history.
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockRejectedValue(new Error("usage limit reached"));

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
