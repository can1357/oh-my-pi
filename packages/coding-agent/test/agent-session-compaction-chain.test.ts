import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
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
		responses: MockHandler[],
		seed?: (m: SessionManager) => void,
		hookSummarizes = true,
		idle = false,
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
			pi.on("before_agent_start", async () => {
				const hook = state.onAgentStart;
				state.onAgentStart = undefined;
				await hook?.();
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
				initialState: { model: mock, tools, messages: sessionManager.buildSessionContext().messages },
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
			/** Runs once, while the next prompt is still being set up. */
			onAgentStart: undefined as (() => Promise<void>) | undefined,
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
	function largeLastTurn(manager: SessionManager, wordCount = 50_000): void {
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
			content: [{ type: "text", text: words(wordCount) }],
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

	it.each([
		{ name: "the billed context nearly fills the window", billed: 393_000, result: "ok" },
		{ name: "a tool result would overflow the window", billed: 370_000, result: words(12_000) },
	])("runs every method again before the next request when $name", async ({ billed, result }) => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (state.mock.calls.length < 3) throw new Error("400 invalid request");
			return compactionResult(preparation);
		});
		const step = (id: string, input: number): MockResponse => ({
			...toolCallResponse("noop", {}, id),
			usage: { input },
		});
		const responses = [
			step("a", 190_000),
			step("b", 300_000),
			step("c", billed),
			{ content: ["done"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);
		let calls = 0;
		const [tool] = state.session.agent.state.tools;
		vi.spyOn(tool!, "execute").mockImplementation(async () => ({
			content: [{ type: "text", text: ++calls === 3 ? result : "ok" }],
		}));

		await state.session.agent.continue();
		await state.session.waitForIdle();

		// Held back at 300,000 tokens, then run before the fourth request.
		expect(state.passesBefore).toEqual([1, 3]);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("soft");
		expect(state.mock.calls).toHaveLength(4);
	});

	it.each([
		{ name: "holds a failing pass back while", billed: [393_000, 393_100, 393_200], passes: [1, 2, 5] },
		{
			name: "repeats a failing pass once a request would not fit while",
			billed: [397_000, 400_000],
			passes: [1, 2, 3, 4],
		},
	])("$name context stays near the window", async ({ billed, passes }) => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const steps = [190_000, ...billed].map((input, i): MockResponse => ({
			...toolCallResponse("noop", {}, `a-${i}`),
			usage: { input },
		}));
		const responses = [...steps, { content: ["done"], usage: { input: billed.at(-1)! } }];
		const state = await start(["soft"], responses, largeLastTurn, false);

		await state.session.agent.continue();
		await state.session.waitForIdle();

		expect(state.passesBefore).toEqual([...passes]);
		expect(state.notices).toEqual([FAILED]);
	});

	it.each([
		{ name: "stays the same", result: "ok", passes: [1, 7] },
		{ name: "grows", result: words(3_000), passes: [1, 3, 7] },
	])("runs a failing pass over the window again only when context grows: it $name", async ({ result, passes }) => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const steps = Array.from({ length: 6 }, (_, i): MockResponse => ({
			...toolCallResponse("noop", {}, `a-${i}`),
			usage: { input: 300_000 },
		}));
		const responses = [...steps, { content: ["done"], usage: { input: 300_000 } }];
		// The estimate is over the window, yet the provider bills less and accepts every request.
		const state = await start(["soft"], responses, manager => largeLastTurn(manager, 160_000), false);
		const [tool] = state.session.agent.state.tools;
		let calls = 0;
		vi.spyOn(tool!, "execute").mockImplementation(async () => ({
			content: [{ type: "text", text: ++calls === 3 ? result : "ok" }],
		}));

		await state.session.agent.continue();
		await state.session.waitForIdle();

		expect(state.mock.calls).toHaveLength(7);
		expect(state.passesBefore).toEqual([...passes]);
	});

	it.each([
		{ name: "waits behind live steering the model accepted", accepted: true, passes: [1, 3] },
		{ name: "goes out with live steering that was deferred", accepted: false, passes: [1, 2] },
	])("counts a queued message that $name", async ({ accepted, passes }) => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const step = (id: string, input: number): MockResponse => ({
			...toolCallResponse("noop", {}, id),
			usage: { input },
		});
		const responses: MockHandler[] = [
			step("a", 190_000),
			async (_context, options) => {
				const { liveSteering: live, signal } = options ?? {};
				if (!live || !signal) throw new Error("live steering was not offered");
				await state.session.steer("short");
				const claim = await live.claim(signal);
				if (accepted) claim?.accept();
				else claim?.reject();
				await state.session.steer(words(12_000));
				return step("b", 370_000);
			},
			step("c", 370_000),
			{ content: ["done"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);

		await state.session.agent.continue();
		await state.session.waitForIdle();

		expect(state.passesBefore.slice(0, 2)).toEqual([...passes]);
	});

	it.each([
		{ name: "accepted", accepted: true },
		{ name: "deferred", accepted: false },
	])("counts live steering the model $name in a reply that would end the run", async ({ accepted }) => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (state.mock.calls.length < 2) throw new Error("400 invalid request");
			return compactionResult(preparation);
		});
		const responses: MockHandler[] = [
			{ ...toolCallResponse("noop", {}, "a"), usage: { input: 190_000 } },
			async (_context, options) => {
				const { liveSteering: live, signal } = options ?? {};
				if (!live || !signal) throw new Error("live steering was not offered");
				await state.session.steer(words(12_000));
				const claim = await live.claim(signal);
				if (accepted) claim?.accept();
				else claim?.reject();
				return { content: ["done"], usage: { input: 370_000 } };
			},
			{ content: ["again"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);

		await state.session.agent.continue();
		await state.session.waitForIdle();

		// Nothing waits in the queue, yet the third request delivers the steering and would not fit.
		expect(state.passesBefore).toEqual([1, 2]);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("soft");
		expect(state.mock.calls).toHaveLength(3);
	});

	it("runs every method again over the window after a queued message it counted was withdrawn", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			state.session.clearQueue();
			throw new Error("400 invalid request");
		});
		const steps = [190_000, 370_000, 370_000, 400_000].map((input, i): MockResponse => ({
			...toolCallResponse("noop", {}, `a-${i}`),
			usage: { input },
		}));
		const responses = [...steps, { content: ["done"], usage: { input: 1_000 } }];
		const state = await start(["soft"], responses, largeLastTurn, false);
		const [tool] = state.session.agent.state.tools;
		let calls = 0;
		vi.spyOn(tool!, "execute").mockImplementation(async () => {
			if (++calls === 2) await state.session.steer(words(20_000));
			return { content: [{ type: "text", text: "ok" }] };
		});

		await state.session.agent.continue();
		await state.session.waitForIdle();

		expect(state.passesBefore.slice(0, 3)).toEqual([1, 2, 4]);
	});

	it("counts a queued message in the request that delivers it", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (state.mock.calls.length < 3) throw new Error("400 invalid request");
			return compactionResult(preparation);
		});
		const step = (id: string, input: number): MockResponse => ({
			...toolCallResponse("noop", {}, id),
			usage: { input },
		});
		const responses = [
			step("a", 190_000),
			step("b", 370_000),
			step("c", 370_000),
			{ content: ["done"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);
		const [tool] = state.session.agent.state.tools;
		let calls = 0;
		vi.spyOn(tool!, "execute").mockImplementation(async () => {
			if (++calls === 2) {
				await state.session.steer("short");
				await state.session.steer(words(12_000));
			}
			return { content: [{ type: "text", text: "ok" }] };
		});

		await state.session.agent.continue();
		await state.session.waitForIdle();

		// Steers go out one at a time: the third request takes the short one, the fourth the one that would not fit.
		expect(state.passesBefore).toEqual([1, 3]);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("soft");
		expect(state.mock.calls).toHaveLength(4);
	});

	it("counts a follow-up that the run delivers when it would stop", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (state.mock.calls.length < 3) throw new Error("400 invalid request");
			return compactionResult(preparation);
		});
		const responses: MockResponse[] = [
			{ ...toolCallResponse("noop", {}, "a"), usage: { input: 190_000 } },
			{ ...toolCallResponse("noop", {}, "b"), usage: { input: 370_000 } },
			{ content: ["done"], usage: { input: 370_000 } },
			{ content: ["again"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);
		const [tool] = state.session.agent.state.tools;
		let calls = 0;
		vi.spyOn(tool!, "execute").mockImplementation(async () => {
			if (++calls === 2) await state.session.followUp(words(12_000));
			return { content: [{ type: "text", text: "ok" }] };
		});

		await state.session.agent.continue();
		await state.session.waitForIdle();

		// The follow-up waits through the tool step, so only the request after the answer is too long.
		expect(state.passesBefore).toEqual([1, 3]);
		expect(state.mock.calls).toHaveLength(4);
	});

	it("runs every method for a queued message that would overflow from under the trigger", async () => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const responses: MockResponse[] = [
			{ ...toolCallResponse("noop", {}, "a"), usage: { input: 190_000 } },
			{ ...toolCallResponse("noop", {}, "b"), usage: { input: 95_000 } },
			{ content: ["done"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, undefined, false);
		const [tool] = state.session.agent.state.tools;
		let calls = 0;
		vi.spyOn(tool!, "execute").mockImplementation(async () => {
			if (++calls === 2) await state.session.steer(words(110_000));
			return { content: [{ type: "text", text: "ok" }] };
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();

		expect(state.passesBefore.slice(0, 2)).toEqual([1, 2]);
	});

	it("runs every method again before a prompt that would nearly fill the window", async () => {
		const compact = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const responses: MockResponse[] = [
			{ content: ["done"], usage: { input: 370_000 } },
			{ content: ["again"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);

		await state.session.agent.continue();
		await state.session.waitForIdle();
		compact.mockImplementation(async preparation => compactionResult(preparation));
		await state.session.prompt(words(12_000));
		await state.session.waitForIdle();

		expect(state.passesBefore).toEqual([1, 1]);
	});

	it.each([
		{ mode: "all", passes: [1, 1] },
		// The first request takes only the short message; the long one goes out with the third.
		{ mode: "one-at-a-time", passes: [1, 2] },
	] as const)("counts steering sent during prompt setup, delivered $mode", async ({ mode, passes }) => {
		const compact = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const responses: MockResponse[] = [
			{ content: ["done"], usage: { input: 370_000 } },
			{ content: ["again"], usage: { input: 370_000 } },
			{ content: ["last"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);
		state.session.agent.setSteeringMode(mode);

		await state.session.agent.continue();
		await state.session.waitForIdle();
		compact.mockImplementation(async preparation => compactionResult(preparation));
		state.onAgentStart = async () => {
			await state.session.steer("short");
			await state.session.steer(words(12_000));
		};
		await state.session.prompt("two");
		await state.session.waitForIdle();

		expect(state.passesBefore.slice(0, 2)).toEqual([...passes]);
	});

	it("counts only the queued batch a queue-started turn sends first, and only once", async () => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const responses = Array.from({ length: 3 }, (): MockResponse => ({
			content: ["done"],
			usage: { input: 370_000 },
		}));
		const state = await start(["soft"], responses, largeLastTurn, false);
		state.session.agent.setFollowUpMode("one-at-a-time");

		await state.session.agent.continue();
		await state.session.waitForIdle();
		// Either message fits. Both together, or one counted twice, would nearly fill the window.
		state.session.agent.followUp({ role: "user", content: words(5_000), timestamp: Date.now() });
		await state.session.followUp(words(5_000));
		await state.session.waitForIdle();

		expect(state.mock.calls).toHaveLength(3);
		expect(state.passesBefore).toEqual([1, 3]);
	});

	it.each([
		{ name: "taken before the batch, in the next request", duringBatch: false, passes: [1, 3] },
		// The next request goes out without it; the one after that reply delivers it.
		{ name: "sent during the batch, one request later", duringBatch: true, passes: [1, 4] },
	])("counts steering around a replayed tool batch: $name", async ({ duringBatch, passes }) => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (state.mock.calls.length < 3) throw new Error("400 invalid request");
			return compactionResult(preparation);
		});
		const responses: MockResponse[] = [
			{ content: ["done"], usage: { input: 370_000 } },
			{ ...toolCallResponse("noop", {}, "a"), usage: { input: 370_000 } },
			{ content: [], stopReason: "error", errorMessage: "invalid_request_error: bad request" },
			{ content: ["again"], usage: { input: duringBatch ? 370_000 : 1_000 } },
			{ content: ["last"], usage: { input: 1_000 } },
		];
		const state = await start(["soft"], responses, largeLastTurn, false);
		const [tool] = state.session.agent.state.tools;
		const steer = () => state.session.agent.steer({ role: "user", content: words(12_000), timestamp: Date.now() });
		let calls = 0;
		vi.spyOn(tool!, "execute").mockImplementation(async () => {
			if (++calls === 1) throw new Error("interrupted");
			if (duringBatch) steer();
			return { content: [{ type: "text", text: "ok" }] };
		});

		await state.session.agent.continue();
		await state.session.waitForIdle();
		await state.session.prompt("two");
		await state.session.waitForIdle();
		expect(await state.session.retry()).toBe(true);
		if (!duringBatch) steer();
		await state.session.waitForIdle();

		expect(calls).toBe(2);
		expect(state.passesBefore).toEqual([...passes]);
		expect(state.mock.calls).toHaveLength(duringBatch ? 5 : 4);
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
