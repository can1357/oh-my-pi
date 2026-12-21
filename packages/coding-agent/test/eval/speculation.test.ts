import { afterEach, describe, expect, test, vi } from "bun:test";
import * as timers from "node:timers/promises";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type EvalCompletionResult,
	releaseCompletionHandles,
	retainCompletionHandle,
} from "../../src/eval/completion-bridge";
import { callSessionTool } from "../../src/eval/js/tool-bridge";
import {
	EvalSpeculationStore,
	findSpeculatableCalls,
	registerEvalSpeculation,
	SPECULATED_BRIDGE_TOOL,
	speculationKey,
	streamedEvalCell,
} from "../../src/eval/speculation/completion-store";
import type { ToolSession } from "../../src/tools";

const session = { cwd: "/tmp", getAgentId: () => "speculation-unit-test" } as unknown as ToolSession;

function completionResult(text = "speculated"): EvalCompletionResult {
	return { text, details: { model: "test", structured: false } };
}

afterEach(() => {
	releaseCompletionHandles("speculation-unit-test");
	vi.restoreAllMocks();
});

/** Prompts recovered from `code`, in source order. */
function prompts(code: string, language: "js" | "py" = "js"): string[] {
	return findSpeculatableCalls(code, language).map(call => String(call.args.prompt));
}

describe("speculatable call scanner", () => {
	test("recovers a literal completion call and its prompt", () => {
		const calls = findSpeculatableCalls('const a = await completion("summarize this");', "js");
		expect(calls).toEqual([{ name: SPECULATED_BRIDGE_TOOL, args: { prompt: "summarize this" } }]);
	});

	test("recovers every call in source order so occurrences can be counted", () => {
		expect(prompts('completion("one");\ncompletion("two");\ncompletion("one");')).toEqual(["one", "two", "one"]);
	});

	// The scanner runs on a stream prefix. Speculating a call whose arguments are
	// still arriving would launch the wrong prompt.
	test("ignores a call whose string or argument list is still unterminated", () => {
		expect(prompts('const a = completion("half writ')).toEqual([]);
		expect(prompts('const a = completion("done"')).toEqual([]);
		expect(prompts("const a = completion(")).toEqual([]);
	});

	// The failure this prevents is speculating text the runtime never calls,
	// which bills a model request for a string inside a comment.
	test("ignores calls inside comments and string literals", () => {
		expect(prompts('// completion("commented")')).toEqual([]);
		expect(prompts('/* completion("blocked") */')).toEqual([]);
		expect(prompts(`const s = 'completion("quoted")';`)).toEqual([]);
	});

	// Regression: an unlocatable terminator used to fall through to scanning the
	// string's own body, phantom-launching a billable call.
	test("never reads a string body as code", () => {
		expect(prompts(`const p = "wrap completion('go') end`)).toEqual([]);
		expect(prompts("const p = `x $" + "{y} completion('go')`;")).toEqual([]);
	});

	// A findable terminator must be skipped past, not treated as end-of-scan.
	test("skips an unreproducible string and keeps scanning after it", () => {
		expect(prompts(`const p = "a\\\\b completion('skipped')"; completion("real");`)).toEqual(["real"]);
	});

	test("ignores a same-named method on another object", () => {
		expect(prompts('client.completion("not ours")')).toEqual([]);
		expect(prompts('precompletion("not ours")')).toEqual([]);
	});

	// An escape decoder that disagreed with the runtime by one character would key
	// the speculation differently from the real call, wasting it silently.
	test("refuses literals it cannot reproduce exactly", () => {
		expect(prompts('completion("line\\nbreak")')).toEqual([]);
		expect(prompts("completion(`interpolated $" + "{name}`)")).toEqual([]);
	});

	// Reconstructing bridge args for an options object means mirroring the
	// prelude's `optionsArg` normalization; a mismatch is a silent waste.
	test("refuses a call carrying options", () => {
		expect(prompts('completion("p", { model: "smol" })')).toEqual([]);
	});

	test("keeps scanning after a call it refused", () => {
		expect(prompts('completion("a", {x:1}); completion("b");')).toEqual(["b"]);
	});

	test("launches no speculative request for Python's default-model call", () => {
		const { instance, calls } = store({});
		instance.observe('completion("p")', "py");
		expect(calls).toBeEmpty();
		expect(instance.claim("__completion__", { prompt: "p", model: "default" })).toBeUndefined();
	});

	test("launches no request for a cell with a local completion binding", () => {
		expect(prompts('const completion = x => x; completion("paid");')).toBeEmpty();
		expect(prompts('completion("paid"); function completion(x) { return x; }')).toBeEmpty();
	});

	test("does not mistake a Unicode identifier suffix for the global helper", () => {
		expect(prompts('const αcompletion = x => x; αcompletion("paid"); completion("real");')).toEqual(["real"]);
		expect(prompts('const 𐐀completion = x => x; 𐐀completion("paid");')).toBeEmpty();
	});

	test("keys template prompts with the same LF line endings as JavaScript", () => {
		const { instance } = store({});
		instance.observe("completion(`a\r\nb\rc`)", "js");
		expect(instance.claim("__completion__", { prompt: "a\nb\nc" })).toBeDefined();
		expect(instance.claim("__completion__", { prompt: "a\r\nb\rc" })).toBeUndefined();
	});
});

describe("speculation key", () => {
	// The launch side keys off source, the claim side off the prelude's args; they
	// must agree or every speculation misses.
	test("matches between a scanned call and the prelude's bridge args", () => {
		const [scanned] = findSpeculatableCalls('completion("do the thing")', "js");
		expect(scanned).toBeDefined();
		const fromPrelude = speculationKey(SPECULATED_BRIDGE_TOOL, { prompt: "do the thing" });
		expect(speculationKey(scanned?.name ?? "", scanned?.args ?? {})).toBe(fromPrelude);
	});

	test("separates different prompts", () => {
		expect(speculationKey("__completion__", { prompt: "a" })).not.toBe(
			speculationKey("__completion__", { prompt: "b" }),
		);
	});
});

function store(options: { run?: () => Promise<EvalCompletionResult>; enabled?: boolean; max?: number }) {
	const calls: Array<{ name: string; args: Record<string, unknown>; signal: AbortSignal }> = [];
	const instance = new EvalSpeculationStore({
		isEnabled: () => options.enabled ?? true,
		maxPerTurn: () => options.max ?? 10,
		run: (name, args, signal) => {
			calls.push({ name, args, signal });
			return Promise.resolve(
				retainCompletionHandle("spec", { session, signal }, options.run ?? (async () => completionResult())),
			);
		},
	});
	return { instance, calls };
}

describe("speculation store", () => {
	test("claims a launched result instead of dispatching again", async () => {
		const { instance, calls } = store({});
		instance.observe('completion("p")', "js");
		expect(calls).toHaveLength(1);
		const claim = instance.claim("__completion__", { prompt: "p" });
		expect(claim).toBeDefined();
		expect(await claim).toMatchObject({ ok: true, value: { id: expect.any(String) } });
	});

	test("returns undefined for a call it never speculated", () => {
		const { instance } = store({});
		instance.observe('completion("p")', "js");
		expect(instance.claim("__completion__", { prompt: "other" })).toBeUndefined();
	});

	// Completions are non-deterministic, so one speculated result must not satisfy
	// two call sites: the second must get its own, and a third must fall through.
	test("hands each identical call site its own result", () => {
		const { instance, calls } = store({});
		instance.observe('completion("p"); completion("p");', "js");
		expect(calls).toHaveLength(2);
		expect(instance.claim("__completion__", { prompt: "p" })).toBeDefined();
		expect(instance.claim("__completion__", { prompt: "p" })).toBeDefined();
		expect(instance.claim("__completion__", { prompt: "p" })).toBeUndefined();
	});

	// observe() runs once per streamed delta against a growing prefix.
	test("does not relaunch a call it already speculated as the prefix grows", () => {
		const { instance, calls } = store({});
		instance.observe('completion("p");', "js");
		instance.observe('completion("p");\nconst x = 1;', "js");
		instance.observe('completion("p");\nconst x = 1;\ncompletion("q");', "js");
		expect(calls.map(call => call.args.prompt)).toEqual(["p", "q"]);
	});

	test("stops launching at the per-turn ceiling", () => {
		const { instance, calls } = store({ max: 2 });
		instance.observe('completion("a"); completion("b"); completion("c");', "js");
		expect(calls).toHaveLength(2);
		expect(instance.launched).toBe(2);
	});

	test("launches nothing while disabled", () => {
		const { instance, calls } = store({ enabled: false });
		instance.observe('completion("p")', "js");
		expect(calls).toHaveLength(0);
		expect(instance.claim("__completion__", { prompt: "p" })).toBeUndefined();
	});

	// A speculation must never become the cell's failure: the caller falls back to
	// running the call itself.
	test("reports a rejected speculation as a miss rather than propagating it", async () => {
		const { instance } = store({ run: () => Promise.reject(new Error("upstream 503")) });
		instance.observe('completion("p")', "js");
		const claim = instance.claim("__completion__", { prompt: "p" });
		expect(await claim).toEqual({ ok: false });
	});

	test("aborts unclaimed speculations on reset so an unused one stops billing", () => {
		const pending = Promise.withResolvers<EvalCompletionResult>();
		const { instance, calls } = store({ run: () => pending.promise });
		instance.observe('completion("p")', "js");
		expect(calls[0]?.signal.aborted).toBe(false);
		instance.reset();
		expect(calls[0]?.signal.aborted).toBe(true);
		pending.resolve(completionResult());
	});

	test("leaves a claimed speculation running through reset", () => {
		const pending = Promise.withResolvers<EvalCompletionResult>();
		const { instance, calls } = store({ run: () => pending.promise });
		instance.observe('completion("p")', "js");
		instance.claim("__completion__", { prompt: "p" });
		instance.reset();
		expect(calls[0]?.signal.aborted).toBe(false);
		pending.resolve(completionResult());
	});

	test("clears the ceiling and parked results on reset", () => {
		const { instance } = store({ max: 1 });
		instance.observe('completion("p")', "js");
		expect(instance.launched).toBe(1);
		instance.reset();
		expect(instance.launched).toBe(0);
		expect(instance.claim("__completion__", { prompt: "p" })).toBeUndefined();
	});
});

describe("eval bridge integration", () => {
	// A parked result must satisfy the real call without a second dispatch. The stub
	// session has no model registry, so a miss throws rather than silently re-requesting.
	test("returns a parked speculation instead of dispatching the completion", async () => {
		const { instance: speculation, calls } = store({});
		registerEvalSpeculation(session, speculation);
		speculation.observe('completion("cached prompt")', "js");
		expect(calls).toHaveLength(1);

		const value = await callSessionTool("__completion__", { prompt: "cached prompt" }, { session });

		expect(value).toMatchObject({ id: expect.any(String) });
		expect(calls).toHaveLength(1);
	});

	test("falls through to the real bridge when nothing was speculated", async () => {
		const { instance: speculation } = store({});
		registerEvalSpeculation(session, speculation);
		speculation.observe('completion("a different prompt")', "js");

		// The specific rejection is incidental; reaching the real path is the contract.
		await expect(callSessionTool("__completion__", { prompt: "uncached" }, { session })).rejects.toThrow();
	});

	test("unwinds an interrupted claim before the completion handle settles", async () => {
		const pending = Promise.withResolvers<EvalCompletionResult>();
		const { instance } = store({ run: () => pending.promise });
		registerEvalSpeculation(session, instance);
		instance.observe('completion("pending")', "js");
		const controller = new AbortController();
		const call = callSessionTool("__completion__", { prompt: "pending" }, { session, signal: controller.signal });
		const outcome = call.then(
			() => "completed",
			error => error.name,
		);
		controller.abort();
		try {
			expect(await Promise.race([outcome, timers.setImmediate("blocked")])).toBe("AbortError");
		} finally {
			pending.resolve(completionResult());
		}
	});
});

/** Minimal streamed assistant event carrying one tool call. */
function streamEvent(
	toolCall: object,
	options: { eventType?: string; contentIndex?: number; raw?: string } = {},
): AgentEvent {
	setStreamingPartialJson(toolCall, options.raw);
	return {
		type: "message_update",
		message: { role: "assistant", content: [toolCall] },
		assistantMessageEvent: {
			type: options.eventType ?? "toolcall_end",
			contentIndex: options.contentIndex ?? 0,
		},
	} as unknown as AgentEvent;
}

describe("streamed eval cell extraction", () => {
	test("launches only after approval and discards late decisions after a claim or reset", async () => {
		const { instance, calls } = store({});
		const event = streamEvent({ name: "eval", arguments: { language: "js", code: 'completion("p")' } });
		const gate = Promise.withResolvers<boolean>();
		instance.observeEvent(event, () => gate.promise);
		expect(calls).toBeEmpty();
		gate.resolve(true);
		await timers.setImmediate();
		expect(calls.map(call => call.args.prompt)).toEqual(["p"]);
		instance.reset();

		instance.observeEvent(event, async () => false);
		await timers.setImmediate();
		instance.observeEvent(event, async () => true);
		expect(instance.claim(SPECULATED_BRIDGE_TOOL, { prompt: "p" })).toBeUndefined();
		await timers.setImmediate();
		instance.observeEvent(event, async () => true);
		instance.reset();
		await timers.setImmediate();
		expect(calls).toHaveLength(1);
	});

	test("recovers a complete JavaScript cell before the tool-call end event", () => {
		const args = { language: "js" as const, code: 'completion("p")' };
		const event = streamEvent(
			{ name: "eval", arguments: {} },
			{ eventType: "toolcall_delta", raw: JSON.stringify(args) },
		);
		expect(streamedEvalCell(event)).toEqual(args);
	});

	test("does not launch from a prefix that may gain a shadowing declaration", () => {
		const args = { language: "js", code: 'completion("p");' };
		const { instance, calls } = store({});
		instance.observeEvent(
			streamEvent(
				{ name: "eval", arguments: args },
				{ eventType: "toolcall_delta", raw: JSON.stringify(args).slice(0, -2) },
			),
			() => true,
		);
		instance.observeEvent(
			streamEvent({
				name: "eval",
				arguments: { ...args, code: `${args.code} function completion(x) { return x; }` },
			}),
			() => true,
		);
		expect(calls).toBeEmpty();
	});

	test("accepts final arguments when the provider does not expose raw deltas", () => {
		const args = { language: "js" as const, code: 'completion("p")' };
		expect(streamedEvalCell(streamEvent({ name: "eval", arguments: args }))).toEqual(args);
	});

	test("ignores other tools and other event types", () => {
		expect(streamedEvalCell(streamEvent({ name: "bash", arguments: { command: "ls" } }))).toBeUndefined();
		expect(
			streamedEvalCell(
				streamEvent({ name: "eval", arguments: { language: "js", code: "x" } }, { eventType: "text_delta" }),
			),
		).toBeUndefined();
	});

	test("ignores runtimes whose calls are not speculated", () => {
		for (const language of ["py", "rb", "jl"]) {
			expect(streamedEvalCell(streamEvent({ name: "eval", arguments: { language, code: "x" } }))).toBeUndefined();
		}
	});

	test("ignores a call whose args have not reached code yet", () => {
		expect(streamedEvalCell(streamEvent({ name: "eval", arguments: { language: "js" } }))).toBeUndefined();
		expect(streamedEvalCell(streamEvent({ name: "eval", arguments: {} }))).toBeUndefined();
		expect(streamedEvalCell(streamEvent({ name: "eval" }))).toBeUndefined();
	});

	test("ignores a content index outside the message", () => {
		const call = { name: "eval", arguments: { language: "js", code: "x" } };
		expect(streamedEvalCell(streamEvent(call, { contentIndex: 3 }))).toBeUndefined();
		expect(streamedEvalCell(streamEvent(call, { contentIndex: -1 }))).toBeUndefined();
	});
});

describe("claim accounting", () => {
	/** Store whose single speculation settles only when the test says so. */
	function deferredStore(): {
		store: EvalSpeculationStore;
		settle: (value: EvalCompletionResult) => void;
		fail: (error: Error) => void;
		claims: () => Record<string, unknown>[];
	} {
		const gate = Promise.withResolvers<EvalCompletionResult>();
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const store = new EvalSpeculationStore({
			isEnabled: () => true,
			maxPerTurn: () => 4,
			run: (_name, _args, signal) =>
				Promise.resolve(retainCompletionHandle("spec", { session, signal }, () => gate.promise)),
		});
		return {
			store,
			settle: value => gate.resolve(value),
			fail: error => gate.reject(error),
			claims: () =>
				debugSpy.mock.calls
					.filter(call => call[0] === "eval speculation claimed")
					.map(call => call[1] as Record<string, unknown>),
		};
	}

	test("caps a successful claim's savings at the call, not at how early it started", async () => {
		const { store, settle, claims } = deferredStore();
		store.observe('const a = await completion("p");', "js");
		settle(completionResult());
		// Claim well after the call already resolved, so lead time far exceeds it.
		await Bun.sleep(60);
		const claimed = store.claim(SPECULATED_BRIDGE_TOOL, { prompt: "p" });
		expect(claimed).toBeDefined();
		await claimed;
		await Bun.sleep(5);

		const [entry] = claims();
		expect(entry?.ok).toBe(true);
		expect(entry?.addedWaitMs).toBe(0);
		expect(entry?.claimWaitMs).toBe(0);
		expect(entry?.savedMs).toBe(entry?.resolveMs);
		expect(entry?.savedMs as number).toBeLessThan(entry?.leadMs as number);
	});

	test("credits a successful claim with only the wait it actually removed", async () => {
		const { store, settle, claims } = deferredStore();
		store.observe('const a = await completion("p");', "js");
		await Bun.sleep(40);
		const claimed = store.claim(SPECULATED_BRIDGE_TOOL, { prompt: "p" });
		expect(claimed).toBeDefined();
		await Bun.sleep(40);
		settle(completionResult());
		await claimed;
		await Bun.sleep(5);

		const [entry] = claims();
		expect(entry?.ok).toBe(true);
		// Half the call overlapped the stream, so the cell still waited for the rest.
		expect(entry?.claimWaitMs as number).toBeGreaterThan(0);
		expect(entry?.savedMs).toBe((entry?.resolveMs as number) - (entry?.claimWaitMs as number));
		expect(entry?.savedMs as number).toBeGreaterThan(0);
	});

	test("credits a failed claim with nothing and charges the wait it added", async () => {
		const { store, fail, claims } = deferredStore();
		store.observe('const a = await completion("p");', "js");
		// Lead time before the claim, so a savings figure that ignored the outcome
		// would be positive here rather than coincidentally zero.
		await Bun.sleep(40);
		registerEvalSpeculation(session, store);
		const claimed = callSessionTool("__completion__", { prompt: "p" }, { session });
		await Bun.sleep(40);
		fail(new Error("upstream 503"));
		await expect(claimed).rejects.toThrow("completion() could not resolve a model");
		await Bun.sleep(5);

		const [entry] = claims();
		expect(entry?.ok).toBe(false);
		// The caller waited, got nothing, and still has to dispatch the real call.
		expect(entry?.savedMs).toBe(0);
		expect(entry?.addedWaitMs as number).toBeGreaterThan(0);
	});
});
