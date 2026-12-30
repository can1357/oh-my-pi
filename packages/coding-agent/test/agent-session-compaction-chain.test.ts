import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction/types";
import { cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	assistantMessage,
	compactionResult,
	inlineExtensionRunner,
	stubTool,
	toolCallResponse,
	useSessionHarness,
} from "./helpers/agent-session-8";

const FAILED = expect.stringContaining("Compaction failed: context is still");

/** Distinct words, so the tokenizer cannot collapse them: about 3 tokens each. */
function words(count: number): string {
	return Array.from({ length: count }, (_, i) => `w${i * 7919}`).join(" ");
}

describe("automatic compaction method chain", () => {
	const harness = useSessionHarness();

	async function start(
		methodOrder: CompactionMethod[],
		responses: MockResponse[],
		seed?: (m: SessionManager) => void,
		hookSummarizes = true,
		idle = false,
		extra?: { systemPrompt?: string[]; settings?: Record<string, unknown> },
	) {
		harness.authStorage.keys.setRuntime("mock", "test-key");
		const mock = createMockModel({ contextWindow: 400_000, responses });
		const sessionManager = SessionManager.inMemory(harness.cwd);
		seed?.(sessionManager);
		const tools = [stubTool("noop")];
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_stop", () => {
				state.stopHooks++;
			});
			if (!hookSummarizes) return;
			pi.on("session_before_compact", event => ({ compaction: compactionResult(event.preparation) }));
		});
		const { session } = harness.create({
			mock,
			model: mock,
			sessionManager,
			tools,
			agent: {
				convertToLlm,
				initialState: {
					model: mock,
					...(extra?.systemPrompt ? { systemPrompt: extra.systemPrompt } : {}),
					tools,
					messages: sessionManager.buildSessionContext().messages,
				},
			},
			config: { extensionRunner },
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": methodOrder,
				"compaction.thresholdTokens": 100_000,
				"compaction.midTurnEnabled": true,
				"compaction.idleEnabled": idle,
				"compaction.autoContinue": false,
				"todo.enabled": false,
				modelRoles: { smol: "anthropic/claude-haiku-4-5" },
				...extra?.settings,
			},
		});
		const state = {
			session,
			sessionManager,
			mock,
			notices: [] as string[],
			methods: [] as string[],
			passesBefore: [] as number[],
			stopHooks: 0,
		};
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "warning") state.notices.push(event.message);
			else if (event.type === "auto_compaction_start") {
				state.methods.push(event.action);
				state.passesBefore.push(mock.calls.length);
			}
		});
		return state;
	}

	/** Tool steps billed over the trigger, then an answer. */
	function overTrigger(id: string, steps: number): MockResponse[] {
		const calls = Array.from({ length: steps }, (_, i): MockResponse => ({
			...toolCallResponse("noop", {}, `${id}-${i}`),
			usage: { input: 190_000 },
		}));
		return [...calls, { content: ["done"], usage: { input: 190_000 } }];
	}

	/** A small finished turn, then one whose tool result alone is over the recovery band. */
	function largeLastTurn(manager: SessionManager): void {
		const now = Date.now();
		manager.appendMessage({ role: "user", content: "first", timestamp: now });
		manager.appendMessage(assistantMessage("first answer"));
		manager.appendMessage({ role: "user", content: "second", timestamp: now });
		manager.appendMessage({
			...assistantMessage(""),
			content: [{ type: "toolCall", id: "big", name: "noop", arguments: {} }],
			stopReason: "toolUse",
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "big",
			toolName: "noop",
			content: [{ type: "text", text: words(50_000) }],
			isError: false,
			timestamp: now,
		});
	}

	it("shakes at every step after a failed pass, and reports the failure once", async () => {
		const state = await start(["shake"], [...overTrigger("a", 5), { content: ["again"], usage: { input: 190_000 } }]);

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(6);
		expect(state.passesBefore).toEqual([1, 2, 3, 4, 5, 6]);
		await state.session.prompt("two");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(7);
		// The turn that just ended tried already, so the next prompt goes out without another pass.
		expect(state.passesBefore).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(state.notices).toEqual([FAILED]);
	});

	it.each([
		{ name: "blocks follow-up turns while over the ceiling", input: 190_000, stops: 0 },
		{ name: "allows follow-up turns under it", input: 1_000, stops: 1 },
	])("$name", async ({ input, stops }) => {
		const state = await start(["shake"], [{ content: ["done"], usage: { input } }]);

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(state.stopHooks).toBe(stops);
	});

	it("keeps follow-up turns blocked when the final reply lands in the speculation grace band", async () => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const responses = [
			{ ...toolCallResponse("noop", {}, "a-0"), usage: { input: 150_000 } },
			{ content: ["done"], usage: { input: 105_000 } },
		];
		const state = await start(["soft"], responses, undefined, false);

		await state.session.prompt("one");
		await state.session.waitForIdle();
		// The pass at the tool boundary failed, so the turn's end runs the blocking pass again rather than
		// leaving a background summary to stand in for it.
		expect(state.passesBefore).toEqual([1, 2]);
		expect(state.notices).toEqual([FAILED]);
		expect(state.stopHooks).toBe(0);
	});

	it("sends a prompt that takes context over the ceiling", async () => {
		const state = await start(["shake"], [{ content: ["done"], usage: { input: 190_000 } }]);

		await state.session.prompt(words(50_000), { throwOnDrop: true });
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(1);
		expect(state.passesBefore).toEqual([0, 1]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("tries every method in order, then only shake until the turn ends", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(["shake", "smolscan"], overTrigger("a", 6));

		await state.session.prompt("one");
		await state.session.waitForIdle();
		// The first smolscan compacts what precedes the prompt; the second has nothing left. The turn's end tries again.
		expect(state.mock.calls).toHaveLength(7);
		expect(state.methods.map((method, i) => `${state.passesBefore[i]} ${method}`)).toEqual([
			"1 shake",
			"1 smolscan",
			"2 shake",
			"2 smolscan",
			"3 shake",
			"4 shake",
			"5 shake",
			"6 shake",
			"7 shake",
			"7 smolscan",
		]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("compacts again after the method order changes", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(["shake"], overTrigger("a", 4));

		await state.session.prompt("one");
		await state.session.waitForIdle();
		cfgCompactionMethodOrder.override(state.session.settings, ["smolscan", "shake"]);
		await state.session.prompt("two");
		await state.session.waitForIdle();
		// The first turn's shakes, then the new order before the next request.
		expect(state.methods.slice(0, 6)).toEqual(["shake", "shake", "shake", "shake", "shake", "smolscan"]);
		expect(state.passesBefore[5]).toBe(5);
	});

	it("does not hold a failure against a model that replaced the one the pass measured", async () => {
		const next = createMockModel({ id: "next-model", contextWindow: 400_000, responses: overTrigger("b", 2) });
		const state = await start(["smolscan"], overTrigger("a", 4), largeLastTurn);
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			if (state.session.model?.id !== next.id) await state.session.setModelTemporary(next);
			throw new Error("400 invalid request");
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();
		// The old model's pass, then the new model's own, whose dead end is the only one reported, and the turn's end.
		expect(state.methods).toEqual(["smolscan", "smolscan", "smolscan"]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("hands the original history to a later summarizer when smolscan would not free enough", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(["smolscan", "soft"], overTrigger("a", 1), largeLastTurn);

		// Answers the seeded tool result, so the large turn is still the last one when the pass runs.
		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.methods.slice(0, 2)).toEqual(["smolscan", "context-full"]);
		const compactions = state.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(compactions.map(entry => entry.method)).not.toContain("smolscan");
	});

	it.each([
		{ name: "shake frees too little", next: "shake" as const },
		{ name: "the summarizer fails", next: "soft" as const },
	])("commits the held smolscan result, with its rescue, when $name", async ({ next }) => {
		const smol = vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		if (next === "soft") {
			// Without the hook's summary the mock model's missing summarizer reply fails the method.
			vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		}
		const responses = [...overTrigger("a", 1).slice(0, 1), { content: ["done"], usage: { input: 1_000 } }];
		const state = await start(["smolscan", next], responses, largeLastTurn, next !== "soft");

		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.methods).toEqual(["smolscan", next === "soft" ? "context-full" : "shake", "smolscan"]);
		expect(smol).toHaveBeenCalledTimes(1);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		// The rescue moved the large result out of context, so the pass succeeded.
		expect(JSON.stringify(state.session.messages)).not.toContain(words(50_000).slice(-200));
		expect(state.notices).toEqual([]);
	});

	/**
	 * Fixed context (~7.5k tokens) plus two plain-text turns (~3.4k total, ~3k in the last)
	 * under a 10k trigger and 1k reserve: smolscan alone stays over the recovery band and holds,
	 * while the whole history fits the summarizer's keep-recent budget so `prepareCompaction`
	 * finds nothing to cut.
	 */
	async function startNoCutChain() {
		const smol = vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(
			["smolscan", "soft"],
			// A plain error turn ends the prompt after the pre-prompt pass without another threshold check.
			[{ stopReason: "error", errorMessage: "mock turn ended", usage: { input: 5_000 } }],
			manager => {
				const now = Date.now();
				manager.appendMessage({ role: "user", content: words(60), timestamp: now });
				manager.appendMessage(assistantMessage(words(60)));
				manager.appendMessage({ role: "user", content: words(680), timestamp: now });
				manager.appendMessage(assistantMessage(words(680)));
			},
			false,
			false,
			{
				systemPrompt: [words(3_200)],
				settings: {
					"compaction.asyncEnabled": false,
					"compaction.thresholdTokens": 10_000,
					"compaction.reserveTokens": 1_000,
				},
			},
		);
		return { ...state, smol };
	}

	it("commits the held smolscan result when the next summarizer has nothing to cut", async () => {
		const state = await startNoCutChain();
		const ends: string[] = [];
		state.session.subscribe(event => {
			if (event.type === "auto_compaction_end") {
				ends.push(`${event.action}:${event.skipped ? "skipped" : event.result ? "committed" : "failed"}`);
			}
		});

		await state.session.prompt(words(60), { throwOnDrop: true });
		await state.session.waitForIdle();

		// smolscan holds its result, the summarizer is skipped with no cut, then the held result commits.
		expect(ends).toEqual(["smolscan:skipped", "context-full:skipped", "smolscan:committed"]);
		expect(state.methods).toEqual(["smolscan", "context-full", "smolscan"]);
		expect(state.smol).toHaveBeenCalledTimes(1);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		expect(state.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});

	it("does not advance the chain or commit held smolscan when aborted during the skipped summarizer's end event", async () => {
		const state = await startNoCutChain();
		let aborts = 0;
		state.session.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.action === "context-full" && event.skipped) {
				aborts++;
				state.session.abortCompaction();
			}
		});

		await state.session.prompt(words(60), { throwOnDrop: true });
		await state.session.waitForIdle();

		expect(aborts).toBe(1);
		expect(state.methods).toEqual(["smolscan", "context-full"]);
		expect(state.smol).toHaveBeenCalledTimes(1);
		expect(state.sessionManager.getLatestCompaction()).toBeNull();
		expect(state.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
	});

	it("shortens text before it removes images when shake frees too little", async () => {
		const image: ImageContent = { type: "image", data: "iVBORw0KGgo", mimeType: "image/png" };
		const responses = [...overTrigger("a", 1).slice(0, 1), { content: ["done"], usage: { input: 1_000 } }];
		const state = await start(["shake", "soft"], responses, manager => {
			manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			manager.appendMessage(assistantMessage("first answer"));
		});
		const [tool] = state.session.agent.state.tools;
		vi.spyOn(tool!, "execute").mockResolvedValue({ content: [{ type: "text", text: words(50_000) }, image] });
		vi.spyOn(state.session, "shake").mockResolvedValueOnce({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 5_000,
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();

		const sent = JSON.stringify(state.session.messages);
		expect(sent).toContain(image.data);
		expect(sent).not.toContain(words(50_000).slice(-200));
		expect(state.methods).toEqual(["shake", "context-full"]);
	});

	it("gives a model that replaced the measured one mid-run its own pass at the next step", async () => {
		const next = createMockModel({ id: "next-model", contextWindow: 400_000 });
		const state = await start(["shake"], overTrigger("a", 4));
		const before: number[] = [];
		state.session.subscribe(event => {
			if (event.type === "auto_compaction_start") before.push(state.mock.calls.length);
		});
		const shake = state.session.shake.bind(state.session);
		vi.spyOn(state.session, "shake").mockImplementationOnce(async (mode, options) => {
			const result = await shake(mode, options);
			state.session.agent.setModel(next);
			return result;
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(before).toEqual([1, 2, 3, 4, 5]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("compacts again once context was back in the recovery band", async () => {
		const small: MockResponse = { ...toolCallResponse("noop", {}, "small"), usage: { input: 1_000 } };
		const state = await start(["shake"], [...overTrigger("a", 3).slice(0, 3), small, ...overTrigger("b", 3)]);

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(8);
		// None before request 5: the reply it follows was billed under the ceiling.
		expect(state.passesBefore).toEqual([1, 2, 3, 5, 6, 7, 8]);
		expect(state.notices).toEqual([FAILED, FAILED]);
	});

	it("runs no idle pass after a failed one", async () => {
		const state = await start(["shake"], overTrigger("a", 2), largeLastTurn, true, true);

		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.notices).toEqual([FAILED]);
		await state.session.runIdleCompaction({ methods: ["shake"] });
		expect(state.passesBefore).toEqual([1, 2, 3]);
	});

	it("reports nothing when a pass lands between the recovery band and the ceiling", async () => {
		const billed: MockResponse = { ...toolCallResponse("noop", {}, "a"), usage: { input: 105_000 } };
		const state = await start(["shake"], [billed, { content: ["done"], usage: { input: 90_000 } }]);
		vi.spyOn(state.session, "shake").mockImplementation(async () => {
			const { messages } = state.session.agent.state;
			state.session.agent.replaceMessages(
				messages.map(message =>
					message.role === "user" ? { ...message, content: "shortened by the pass" } : message,
				),
			);
			return { mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 15_000 };
		});

		await state.session.prompt(words(5_000));
		await state.session.waitForIdle();
		expect(state.methods).toEqual(["shake"]);
		expect(state.mock.calls).toHaveLength(2);
		expect(state.notices).toEqual([]);
	});

	it("reports it once and continues when the only summarizer fails", async () => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const state = await start(["soft"], overTrigger("a", 3), largeLastTurn, false);

		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(4);
		expect(state.passesBefore).toEqual([1, 4]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("compacts again when the model rejects a request as too long", async () => {
		const overflow: MockResponse = {
			stopReason: "error",
			errorMessage: "prompt is too long: 410000 tokens > 400000 maximum",
		};
		const state = await start(["shake"], [...overTrigger("a", 3).slice(0, 3), overflow, { content: ["done"] }]);
		const reasons: string[] = [];
		state.session.subscribe(event => {
			if (event.type === "auto_compaction_start") reasons.push(event.reason);
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(reasons).toEqual(["threshold", "threshold", "threshold", "overflow"]);
	});
});
