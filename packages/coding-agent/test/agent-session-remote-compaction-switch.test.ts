/**
 * An OpenAI remote compaction stores the compacted history in an opaque, provider-bound payload and only a placeholder
 * summary. A model that cannot replay that payload must read the history behind it instead of the placeholder, from
 * the first request after the switch, and a target too small for that history must compact it before sending. A
 * session-only switch onto such a target hands off from the model that reads the compaction first.
 */
import { beforeAll, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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

function requestText(context: Context | undefined): string {
	return JSON.stringify(context?.messages ?? []);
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

	/** A selector controller whose `/compact` runs the session's real compaction. */
	function selectorFor(session: AgentSession): SelectorController {
		return new SelectorController(
			createInteractiveModeContext({
				session,
				handleCompactCommand: async (_instructions, mode, beforeFlush, options) => {
					let outcome: compactionModule.CompactionOutcome = "ok";
					try {
						await session.compact(undefined, { ...options, mode });
					} catch {
						outcome = "failed";
					}
					await beforeFlush?.(outcome);
					return outcome;
				},
			}),
		);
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

	it("hands off before a /switch onto history behind the compaction that the target cannot hold", async () => {
		const { session } = startSession(160, { "compaction.methodOrder": ["remote", "soft"] });
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);
		// The viewed usage fits the target; the history behind the compaction does not.
		expect(session.getContextUsage()!.tokens).toBeLessThan(64_000);

		await selectorFor(session).switchSessionModel(smallClaude);

		// One request by the model that reads the compaction, over its compact context.
		expect(handoffSpy).toHaveBeenCalledTimes(1);
		const [context, handoffModel] = handoffSpy.mock.calls[0]!;
		expect(handoffModel.provider).toBe("openai");
		expect(countFacts(requestText(context))).toBe(0);
		expect(session.model?.provider).toBe("anthropic");
		const toClaude = JSON.stringify(session.agent.state.messages);
		expect(toClaude).toContain(HANDOFF_GOAL);
		expect(toClaude).not.toContain(PLACEHOLDER);
		expect(countFacts(toClaude)).toBeLessThan(160);
	});

	it("still switches when that handoff fails, leaving the history to the target", async () => {
		const { session, sessionManager, compactSpy } = startSession(160, {
			"compaction.methodOrder": ["remote", "soft"],
		});
		const limit = new Error("usage limit reached");
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockRejectedValue(limit);
		compactSpy.mockRejectedValue(limit);

		await selectorFor(session).switchSessionModel(smallClaude);

		expect(session.model?.provider).toBe("anthropic");
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("remote");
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

	it.each([
		["an incompatible outer primary", claude, "soft"],
		["compatible retained primaries", gpt, "remote"],
	] as const)("keeps nested fallback compaction readable by %s", async (_label, primaryModel, expectedMethod) => {
		harness.modelRegistry.clearSuppressedSelectors();
		const availableModel = getBundledModel("openai", "gpt-4o-mini")!;
		const refusalModel = getBundledModel("openai", "gpt-4o")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const available = `${availableModel.provider}/${availableModel.id}`;
		const refusal = `${refusalModel.provider}/${refusalModel.id}`;
		const portableSummary = "Portable summary preserves the earlier work.";
		const sessionManager = SessionManager.inMemory(harness.cwd);
		for (let i = 0; i < 6; i++) {
			sessionManager.appendMessage(userMessage(`${FACT} ${i}: ${"context ".repeat(100)}`));
			sessionManager.appendMessage(
				assistantMessage(`Completed earlier work ${i}`, {
					api: primaryModel.api,
					provider: primaryModel.provider,
					model: primaryModel.id,
				}),
			);
		}
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
			const native = preparation.settings.remoteEnabled;
			const result = compactionResult(preparation, native ? PLACEHOLDER : portableSummary);
			if (native) {
				const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
				result.preserveData = {
					openaiRemoteCompaction: {
						provider: model.provider,
						replacementHistory: [compactionItem],
						compactionItem,
					},
				};
			}
			return result;
		});
		const { session, agent, mock } = harness.create({
			model: primaryModel,
			messages: sessionManager.buildSessionContext().messages,
			sessionManager,
			agent: { convertToLlm },
			mock: {
				responses: [
					{ throw: "Unable to connect. Is the computer able to access the url?" },
					{ content: ["The availability fallback completed the request"] },
					{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
					{ stopReason: "aborted" },
					{ content: ["The refusal fallback completed the interrupted request"] },
					{ content: ["The original primary resumed"] },
				],
			},
			settings: {
				"retry.enabled": true,
				"retry.maxRetries": 0,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { [primary]: [available], [available]: [refusal] },
				"retry.fallbackRevertPolicy": "cooldown-expiry",
				"retry.refusalFallbackRevertPolicy": "after-success",
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
			},
		});
		let requestedModel: Model | undefined;
		agent.streamFn = (model, context, options) => {
			requestedModel = model;
			return mock.stream(model, context, options);
		};

		await session.prompt("Complete the first request");
		await session.waitForIdle();
		expect(session.model?.id).toBe(availableModel.id);
		await session.prompt("Start another request");
		await session.waitForIdle();
		expect(session.model?.id).toBe(refusalModel.id);

		await session.compact();
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe(expectedMethod);

		await session.prompt("Complete the interrupted request");
		await session.waitForIdle();
		expect(session.model?.id).toBe(availableModel.id);
		harness.modelRegistry.clearSuppressedSelectors();
		await session.prompt("Resume on the original primary");
		await session.waitForIdle();

		expect(requestedModel?.id).toBe(primaryModel.id);
		const restoredContext = requestText(mock.calls.at(-1)!.context);
		expect(restoredContext).toContain(expectedMethod === "soft" ? portableSummary : PLACEHOLDER);
		expect(countFacts(restoredContext)).toBe(0);
	});
});
