/**
 * `--mode json` must not exit until the final record's stdout write has drained:
 * every print-mode stdout write is serialized on its own completion callback and
 * shutdown blocks on the tail (#7635), including signal teardown (#18450).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { postmortem } from "@oh-my-pi/pi-utils";
import { fakePrintSession } from "./helpers/ucodingagen17";

afterEach(() => {
	vi.restoreAllMocks();
});

/** A JSON-mode session whose prompt blocks until `resolvePrompt`; `emit` dispatches session events. */
function createFlushHarness(dispose: () => Promise<void> = async () => {}) {
	const promptStarted = Promise.withResolvers<void>();
	const promptReleased = Promise.withResolvers<void>();
	let subscriber: ((event: AgentSessionEvent) => void) | undefined;
	let disposed = false;
	let advisorDrainPrepared = false;
	const session = fakePrintSession({
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			subscriber = listener;
			return () => {};
		},
		prompt: async () => {
			promptStarted.resolve();
			await promptReleased.promise;
			return true;
		},
		prepareForHeadlessAdvisorDrain: () => {
			advisorDrainPrepared = true;
		},
		waitForAdvisorCatchup: async () => {
			if (!advisorDrainPrepared) throw new Error("advisor catch-up started before headless delivery was armed");
		},
		dispose: () => {
			disposed = true;
			return dispose();
		},
	});
	return {
		session,
		promptStarted: promptStarted.promise,
		resolvePrompt: () => promptReleased.resolve(),
		emit: (event: AgentSessionEvent) => subscriber?.(event),
		disposed: () => disposed,
	};
}

function makeLargeAgentEnd(payload: string): AgentSessionEvent {
	return {
		type: "agent_end",
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text: payload }],
				stopReason: "aborted",
				errorMessage: "Deadline exceeded",
				timestamp: Date.now(),
			},
		],
	} as unknown as AgentSessionEvent;
}

/**
 * Mock stdout so the agent_end record's completion callback is held (a backpressured pipe):
 * `issued` resolves once it is written, `release` fires its callback.
 */
function holdAgentEndWrite() {
	const writes: string[] = [];
	let releaseHeld: (() => void) | undefined;
	const issued = Promise.withResolvers<void>();
	vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
		const chunk = args[0];
		const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString();
		writes.push(text);
		const cb = args[args.length - 1];
		const invoke = typeof cb === "function" ? (cb as (err?: Error | null) => void) : undefined;
		if (text.includes('"type":"agent_end"')) {
			releaseHeld = () => invoke?.(null);
			issued.resolve();
		} else {
			invoke?.(null);
		}
		return true;
	});
	return {
		writes,
		issued: issued.promise,
		release: () => releaseHeld!(),
	};
}

/** One macrotask boundary: every microtask-driven step that does not need the held write completes first. */
async function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

describe("print-mode JSON flush (#7635)", () => {
	it("blocks exit until the final agent_end write drains, then delivers it in full", async () => {
		const held = holdAgentEndWrite();
		const payload = "x".repeat(1_500_000);
		const harness = createFlushHarness();

		const run = runPrintMode(harness.session, { mode: "json", initialMessage: "hello" });
		let settled = false;
		void run.then(() => {
			settled = true;
		});

		await harness.promptStarted;
		harness.emit(makeLargeAgentEnd(payload));
		harness.resolvePrompt();

		// Still blocked on the undrained agent_end write.
		await held.issued;
		await nextMacrotask();
		expect(settled).toBe(false);
		expect(harness.disposed()).toBe(false);

		held.release();
		expect(await run).toBe(0);

		expect(settled).toBe(true);
		expect(harness.disposed()).toBe(true);

		const agentEndLine = held.writes.find(line => line.includes('"type":"agent_end"'));
		expect(agentEndLine?.endsWith("\n")).toBe(true);
		// The complete payload survives, not a pipe-buffer-sized prefix.
		expect(agentEndLine).toContain(payload);
		expect(JSON.parse(agentEndLine as string)).toMatchObject({ type: "agent_end" });
	});
});

// postmortem exits once the `print-mode-session` callback settles, so it must join the stdout tail.
describe("print-mode JSON signal teardown (#18450)", () => {
	it.each([
		{ name: "", disposeError: undefined },
		{ name: ", keeping a disposal rejection primary", disposeError: new Error("dispose failed") },
	])("stays pending until the held agent_end write drains$name", async ({ disposeError }) => {
		const held = holdAgentEndWrite();
		let signalCallback: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
			if (id === "print-mode-session") signalCallback = callback;
			return () => {};
		});
		const harness = createFlushHarness(async () => {
			if (disposeError) throw disposeError;
		});
		const run = runPrintMode(harness.session, { mode: "json", initialMessage: "hello" });
		await harness.promptStarted;
		harness.emit(makeLargeAgentEnd("y".repeat(200_000)));
		await held.issued;

		const teardown = Promise.resolve(signalCallback!(postmortem.Reason.SIGTERM));
		let teardownSettled = false;
		void teardown
			.finally(() => {
				teardownSettled = true;
			})
			.catch(() => {});
		await nextMacrotask();
		expect(harness.disposed()).toBe(true);
		expect(teardownSettled).toBe(false);

		held.release();
		if (disposeError) await expect(teardown).rejects.toBe(disposeError);
		else await teardown;
		harness.resolvePrompt();
		await run.catch(() => {});
		const agentEndLine = held.writes.find(line => line.includes('"type":"agent_end"'));
		expect(JSON.parse(agentEndLine!)).toMatchObject({ type: "agent_end" });
	});
});
