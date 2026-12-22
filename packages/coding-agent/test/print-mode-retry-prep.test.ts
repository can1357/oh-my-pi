/**
 * Print-mode dispatched builtins that schedule model turns:
 * - `/retry` gets promptTurn's pre-turn prep (MCP readiness binding and the strict
 *   `OMP_MCP_REQUIRE_READY` gate) BEFORE `session.retry()` schedules the continuation,
 *   and holds the dispatch open until the retried turn streams.
 * - `/stats` stays undispatched (its dashboard server cannot outlive a one-shot run).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { SESSION_DISPOSED_DROP_REASON } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { assistantText, type CapturedStdio, captureStdio, fakePrintSession } from "./helpers/ucodingagen17";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

/** A session recording the order of prompt/retry/refreshMCPTools/waitForIdle calls. */
function createMockSession() {
	const order: string[] = [];
	const record = (name: string) =>
		vi.fn(async () => {
			order.push(name);
		});
	const spies = {
		prompt: vi.fn(async (text: string) => {
			order.push(`prompt:${text}`);
		}),
		retry: vi.fn(async () => {
			order.push("retry");
			return true;
		}),
		refreshMCPTools: record("refreshMCPTools"),
		waitForIdle: record("waitForIdle"),
	};
	return { session: fakePrintSession(spies), spies, order };
}

describe("print-mode dispatched builtins", () => {
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});
	afterEach(() => {
		delete process.env.OMP_MCP_REQUIRE_READY;
		vi.restoreAllMocks();
	});

	it("refuses a /retry under the strict gate before session.retry() schedules the continuation", async () => {
		process.env.OMP_MCP_REQUIRE_READY = "1";
		const { session, spies } = createMockSession();
		const mcpManager = {
			waitForStartup: async () => ({ pending: [], failed: [{ name: "srv", error: "boom" }] }),
			getTools: () => [],
		} as unknown as MCPManager;

		expect(await runPrintMode(session, { mode: "text", messages: ["/retry"], mcpManager })).toBe(1);
		expect(stdio.err()).toContain("MCP servers not ready: srv");
		// Readiness ran, but the continuation was never scheduled.
		expect(spies.refreshMCPTools).toHaveBeenCalledTimes(1);
		expect(spies.retry).not.toHaveBeenCalled();
		expect(spies.prompt).not.toHaveBeenCalled();
	});

	it("holds the /retry dispatch open until the retried turn streams", async () => {
		const { session, spies, order } = createMockSession();
		expect(await runPrintMode(session, { mode: "text", messages: ["/retry", "next question"] })).toBe(0);
		expect(spies.retry).toHaveBeenCalledTimes(1);
		expect(order.indexOf("waitForIdle")).toBeGreaterThan(order.indexOf("retry"));
		expect(order.indexOf("waitForIdle")).toBeLessThan(order.indexOf("prompt:next question"));
	});

	it("leaves /stats undispatched so its literal text reaches the model", async () => {
		const { session, spies } = createMockSession();
		expect(await runPrintMode(session, { mode: "text", messages: ["/stats"] })).toBe(0);
		expect(spies.prompt).toHaveBeenCalledTimes(1);
		expect(spies.prompt.mock.calls[0]?.[0]).toBe("/stats");
		expect(spies.retry).not.toHaveBeenCalled();
	});
});

describe("print-mode dropped prompts", () => {
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});
	const notSent = () =>
		stdio
			.err()
			.split("\n")
			.filter(line => line.startsWith("Error: prompt not sent"));

	// Failure mode: `omp -p A B` whose session starts shutting down during A (a signal) refuses B, and nothing on
	// stdout or stderr says that B was never sent.
	it("prints one line for a prompt the session refuses because it is shutting down", async () => {
		let calls = 0;
		const test = createTestSession({
			agent: {
				streamFn: () => {
					calls++;
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						test.session.beginDispose();
						stream.push({ type: "done", reason: "stop", message: assistantText("Answer to A") });
					});
					return stream;
				},
			},
		});
		await runPrintMode(test.session, { mode: "text", messages: ["A", "B"] });

		expect({ calls, notSent: notSent() }).toEqual({
			calls: 1,
			notSent: [`Error: prompt not sent: ${SESSION_DISPOSED_DROP_REASON}`],
		});
	});

	// Failure mode: `omp -p A` whose prompt waits for a busy agent while the session starts shutting down (a signal)
	// drops A, and stderr says only that A was dropped, not that the session is shutting down.
	it("prints the shutdown reason for a prompt dispose ended while its claim waited for a busy agent", async () => {
		let calls = 0;
		const test = createTestSession({
			agent: {
				streamFn: () => {
					calls++;
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: assistantText("Answer") }));
					return stream;
				},
			},
		});
		const agent = test.session.agent;
		let waiting = false;
		vi.spyOn(agent, "prompt").mockImplementationOnce(() => {
			waiting = true;
			return Promise.reject(new AgentBusyError());
		});
		const idle = agent.waitForIdle.bind(agent);
		vi.spyOn(agent, "waitForIdle").mockImplementation(async () => {
			if (waiting) {
				waiting = false;
				test.session.beginDispose();
			}
			await idle();
		});
		await runPrintMode(test.session, { mode: "text", messages: ["A"] });

		expect({ calls, notSent: notSent() }).toEqual({
			calls: 0,
			notSent: [`Error: prompt not sent: ${SESSION_DISPOSED_DROP_REASON}`],
		});
	});

	// Failure mode: a prompt the cost cap refuses prints its refusal twice: the cap's own notice and a second line for
	// the same drop.
	it("prints no second line for a prompt whose cost-cap refusal already printed", async () => {
		const test = createTestSession({ settings: { "session.maxCost": 1 } });
		test.session.costGate.record(1.2);
		await runPrintMode(test.session, { mode: "text", messages: ["A"] });

		expect({ capped: stdio.err().includes("Cost cap reached"), notSent: notSent() }).toEqual({
			capped: true,
			notSent: [],
		});
	});

	// Failure mode: a turn fails, the session starts shutting down, and the `/retry` that follows schedules a retried
	// turn on it, or ends without a word about why nothing was retried.
	it("prints that there is nothing to retry for a /retry the shutting-down session refuses", async () => {
		let calls = 0;
		const test = createTestSession({
			agent: {
				streamFn: () => {
					calls++;
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						test.session.beginDispose();
						const failed = assistantText("", { stopReason: "error", errorMessage: "provider overloaded" });
						stream.push({ type: "error", reason: "error", error: failed });
					});
					return stream;
				},
			},
		});
		await runPrintMode(test.session, { mode: "text", messages: ["A", "/retry"] });

		expect({ calls, nothingToRetry: stdio.err().includes("Nothing to retry.") }).toEqual({
			calls: 1,
			nothingToRetry: true,
		});
	});
});
