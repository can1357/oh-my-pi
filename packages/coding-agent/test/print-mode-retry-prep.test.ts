/**
 * Print-mode dispatched builtins that schedule model turns:
 * - `/retry` gets promptTurn's pre-turn prep (MCP readiness binding and the strict
 *   `OMP_MCP_REQUIRE_READY` gate) BEFORE `session.retry()` schedules the continuation,
 *   and holds the dispatch open until the retried turn streams.
 * - `/stats` stays undispatched (its dashboard server cannot outlive a one-shot run).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { type CapturedStdio, captureStdio, fakePrintSession } from "./helpers/ucodingagen17";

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
