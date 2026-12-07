import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import {
	EVAL_TIMEOUT_PAUSE_OP,
	EVAL_TIMEOUT_RESUME_OP,
	isEvalTimeoutControlEvent,
	withBridgeTimeoutPause,
} from "../../src/eval/bridge-timeout";
import {
	executeWithKernelBase,
	type GenericKernel,
	type KernelExecutorBaseOptions,
} from "../../src/eval/executor-base";
import type { JsStatusEvent } from "../../src/eval/js/shared/types";
import * as pyToolBridge from "../../src/eval/py/tool-bridge";
import type { EvalDisplayOutput } from "../../src/eval/types";
import type { ToolSession } from "../../src/tools";

/** Minimal `ToolSession` exposing `tools` to the eval tool bridge. */
function makeToolSession(...tools: AgentTool[]): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated({ "async.enabled": false }),
		taskDepth: 0,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "p/active",
		getModelString: () => "p/fallback",
		getArtifactsDir: () => null,
		getSessionId: () => "bridge-timeout-session",
		getEvalSessionId: () => "bridge-timeout-eval-session",
		getToolByName: name => tools.find(tool => tool.name === name),
	};
}

class TestCancelledError extends Error {
	constructor(readonly timedOut: boolean) {
		super(timedOut ? "timed out" : "cancelled");
		this.name = "TestCancelledError";
	}
}

type Kernel = GenericKernel<Record<string, string | null>>;

/** Emits a bridge pause/resume status from inside a fake kernel run. */
function emitTimeout(
	options: { onDisplay: (output: EvalDisplayOutput) => unknown },
	op: string,
	deferExternalAbort = true,
): void {
	options.onDisplay({ type: "status", event: deferExternalAbort ? { op, deferExternalAbort } : { op } });
}

function runKernel(execute: Kernel["execute"], options: KernelExecutorBaseOptions, code = "agent('slow')") {
	return executeWithKernelBase({
		kernel: { execute },
		code,
		options,
		runIdPrefix: "test",
		errorLogLabel: "test",
		cancelledErrorClass: TestCancelledError,
		buildKernelEnvPatch: () => ({}),
		formatKernelTimeoutAnnotation: () => "kernel timed out",
		formatTimeoutAnnotation: () => "timed out",
	});
}

/** Posts a tool call to the Python loopback bridge the way the prelude's blocking call does. */
function postBridgeTool(
	bridge: { url: string; token: string },
	session: string,
	run: string,
	name: string,
): Promise<{ ok: boolean; value?: unknown; error?: string }> {
	return fetch(`${bridge.url}/v1/tool`, {
		method: "POST",
		headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
		body: JSON.stringify({ session, run, name, args: {} }),
	}).then(res => res.json() as Promise<{ ok: boolean; value?: unknown; error?: string }>);
}

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(async () => {
	await pyToolBridge.disposePyToolBridge();
});

describe("withBridgeTimeoutPause", () => {
	it("emits one pause before the operation and one resume after it settles, even when it throws", async () => {
		const events: JsStatusEvent[] = [];
		const value = await withBridgeTimeoutPause(
			event => events.push(event),
			async () => {
				expect(events.map(event => event.op)).toEqual([EVAL_TIMEOUT_PAUSE_OP]);
				return "done";
			},
			{ deferExternalAbort: true },
		);
		expect(value).toBe("done");
		expect(events.map(event => event.op)).toEqual([EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP]);
		expect(events.every(event => event.deferExternalAbort === true)).toBe(true);

		events.length = 0;
		await expect(
			withBridgeTimeoutPause(
				event => events.push(event),
				async () => {
					throw new Error("boom");
				},
			),
		).rejects.toThrow("boom");
		expect(events.map(event => event.op)).toEqual([EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP]);
	});

	it("runs the operation without emitting when no status sink is wired", async () => {
		expect(await withBridgeTimeoutPause(undefined, async () => 42)).toBe(42);
	});

	it("identifies timeout-control events as non-renderable status", () => {
		expect(isEvalTimeoutControlEvent({ op: EVAL_TIMEOUT_PAUSE_OP })).toBe(true);
		expect(isEvalTimeoutControlEvent({ op: EVAL_TIMEOUT_RESUME_OP })).toBe(true);
		expect(isEvalTimeoutControlEvent({ op: "agent", id: "subagent-1" })).toBe(false);
	});
});

it.each([
	{ call: "agent", defer: true },
	{ call: "completion", defer: false },
])("a $call bridge pause defers external aborts: $defer", async ({ call, defer }) => {
	const abortController = new AbortController();
	const observed = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<void>();
	const resultPromise = runKernel(
		async (_code, options) => {
			emitTimeout(options, EVAL_TIMEOUT_PAUSE_OP, defer);
			abortController.abort(new Error("external interrupt"));
			observed.resolve(options.signal?.aborted ?? false);
			await release.promise;
			emitTimeout(options, EVAL_TIMEOUT_RESUME_OP, defer);
			return { status: "ok", cancelled: false, timedOut: false };
		},
		{ signal: abortController.signal },
		`${call}('slow')`,
	);

	expect(await observed.promise).toBe(!defer);
	release.resolve();
	const result = await resultPromise;
	expect(result.cancelled).toBe(true);
	expect(result.exitCode).toBeUndefined();
});

it("keeps an external abort deferred until every overlapping deferred phase resumes", async () => {
	// Regression: the first resume released the abort while a concurrent `agent()` was still mid-merge.
	const abortController = new AbortController();
	const signalAfterFirstResume = Promise.withResolvers<boolean>();
	const signalAfterSecondResume = Promise.withResolvers<boolean>();
	const resultPromise = runKernel(
		async (_code, options) => {
			emitTimeout(options, EVAL_TIMEOUT_PAUSE_OP);
			emitTimeout(options, EVAL_TIMEOUT_PAUSE_OP);
			abortController.abort(new Error("external interrupt"));
			emitTimeout(options, EVAL_TIMEOUT_RESUME_OP);
			signalAfterFirstResume.resolve(options.signal?.aborted ?? false);
			emitTimeout(options, EVAL_TIMEOUT_RESUME_OP);
			signalAfterSecondResume.resolve(options.signal?.aborted ?? false);
			return { status: "ok", cancelled: false, timedOut: false };
		},
		{ signal: abortController.signal },
		"await asyncio.gather(agent('a'), agent('b'))",
	);

	expect(await signalAfterFirstResume.promise).toBe(false);
	expect(await signalAfterSecondResume.promise).toBe(true);
	expect((await resultPromise).cancelled).toBe(true);
});

it("hands the tool bridge the unshielded signal so a deferred phase still cancels subagents", async () => {
	// Regression: the bridge received the kernel shield, so `agent()` fan-outs survived a turn cancel.
	const abortController = new AbortController();
	const observedKernelAbort = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<void>();
	let bridgeSignal: AbortSignal | undefined;
	const registerSpy = vi.spyOn(pyToolBridge, "registerPyToolBridge").mockImplementation((_session, _run, entry) => {
		bridgeSignal = entry.signal;
		return () => {};
	});

	const resultPromise = runKernel(
		async (_code, options) => {
			emitTimeout(options, EVAL_TIMEOUT_PAUSE_OP);
			abortController.abort(new Error("external interrupt"));
			observedKernelAbort.resolve(options.signal?.aborted ?? false);
			await release.promise;
			emitTimeout(options, EVAL_TIMEOUT_RESUME_OP);
			return { status: "ok", cancelled: false, timedOut: false };
		},
		{ signal: abortController.signal, toolSession: makeToolSession(), bridgeSessionId: "bridge-session" },
	);

	// The kernel stays shielded mid-phase, but everything dispatched through the bridge cancels at once.
	expect(await observedKernelAbort.promise).toBe(false);
	expect(registerSpy).toHaveBeenCalledTimes(1);
	expect(bridgeSignal?.aborted).toBe(true);

	release.resolve();
	expect((await resultPromise).cancelled).toBe(true);
});

it("holds the cell open through a deferred phase while still aborting the tool at once", async () => {
	// Regression: sharing the raw signal answered the bridge call the moment the turn was cancelled,
	// letting the cell settle on top of an abort-insensitive isolation merge. Losing the race makes the
	// bridge answer `ok: false, aborted`; a correctly deferred wait answers with the tool's real value.
	const bridge = await pyToolBridge.ensurePyToolBridge();
	const abortController = new AbortController();
	const toolStarted = Promise.withResolvers<void>();
	const toolSawAbort = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	// Stands in for a subagent run: observes its abort at once but keeps working, like a cherry-pick.
	const toolSession = makeToolSession({
		name: "merge",
		label: "Merge",
		description: "Parks until released, ignoring its abort",
		parameters: type({}),
		execute: async (_id, _args, signal) => {
			signal?.addEventListener("abort", () => toolSawAbort.resolve(), { once: true });
			toolStarted.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "merged" }] };
		},
	});
	const bridgeSessionId = `bridge-${crypto.randomUUID()}`;
	let reply: { ok: boolean; value?: unknown } | undefined;

	const result = await runKernel(
		async (_code, options) => {
			emitTimeout(options, EVAL_TIMEOUT_PAUSE_OP);
			const pending = postBridgeTool(bridge, bridgeSessionId, options.id, "merge");
			await toolStarted.promise;
			abortController.abort(new Error("external interrupt"));
			await toolSawAbort.promise;
			releaseTool.resolve();
			reply = await pending;
			emitTimeout(options, EVAL_TIMEOUT_RESUME_OP);
			return { status: "ok", cancelled: false, timedOut: false };
		},
		{ signal: abortController.signal, toolSession, bridgeSessionId },
		"agent('isolated')",
	);

	expect(reply).toEqual({ ok: true, value: "merged" });
	expect(result.cancelled).toBe(true);
});

it("expires the wall-clock timeout through the shield so blocked bridge calls unwind instead of the kernel dying", async () => {
	// Regression: the cell timeout armed only a kernel-internal timer, so a runner thread parked in a
	// blocking bridge call was never rejected and the kernel was killed with all session state.
	const bridge = await pyToolBridge.ensurePyToolBridge();
	const toolSession = makeToolSession({
		name: "parked",
		label: "Parked",
		description: "Never settles on its own; the raced bridge abort must answer instead",
		parameters: type({}),
		execute: () => new Promise<never>(() => {}),
	});
	const bridgeSessionId = `bridge-${crypto.randomUUID()}`;
	let kernelAbortReason: unknown;
	let reply: { ok: boolean; error?: string } | undefined;

	const result = await runKernel(
		async (_code, options) => {
			const pending = postBridgeTool(bridge, bridgeSessionId, options.id, "parked");
			// Like the real runner, the cell finishes only once the timeout abort arrives AND the call is answered.
			const aborted = Promise.withResolvers<void>();
			options.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			kernelAbortReason = options.signal?.reason;
			reply = await pending;
			return { status: "error", cancelled: true, timedOut: true };
		},
		{ timeoutMs: 100, toolSession, bridgeSessionId },
		"import asyncio, threading\nt = threading.Thread(target=lambda: asyncio.run(tool.parked({})))\nt.start()\nt.join()",
	);

	expect(reply?.ok).toBe(false);
	expect(reply?.error).toContain("interrupted");
	expect(kernelAbortReason).toBeInstanceOf(DOMException);
	expect((kernelAbortReason as DOMException).name).toBe("TimeoutError");
	expect(result.cancelled).toBe(true);
	expect(result.output).toContain("kernel timed out");
});
