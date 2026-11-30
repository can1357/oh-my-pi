import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	createMCPTimeout,
	isMCPTimeoutEnabled,
	mcpTimeoutPhaseForMethod,
	parseMCPTimeoutConfig,
	resolveMCPReadinessTimeoutMs,
	resolveMCPRequestDeadline,
	resolveMCPTimeoutMs,
	setMCPGlobalTimeouts,
} from "@oh-my-pi/pi-coding-agent/mcp/timeout";
import { logger } from "@oh-my-pi/pi-utils";

const ORIGINAL_TIMEOUT = process.env.OMP_MCP_TIMEOUT_MS;

afterEach(() => {
	setMCPGlobalTimeouts({});
	if (ORIGINAL_TIMEOUT === undefined) {
		delete process.env.OMP_MCP_TIMEOUT_MS;
	} else {
		process.env.OMP_MCP_TIMEOUT_MS = ORIGINAL_TIMEOUT;
	}
});

function setTimeoutOverride(value: string | undefined): void {
	if (value === undefined) delete process.env.OMP_MCP_TIMEOUT_MS;
	else process.env.OMP_MCP_TIMEOUT_MS = value;
}

describe("MCP timeout configuration", () => {
	test.each([
		["default", undefined, undefined, 30_000],
		["server config", undefined, 120_000, 120_000],
		["disabled by env", "0", 30_000, 0],
		["overridden by env", "180000", 30_000, 180_000],
	] as const)("resolves %s", (_name, env, config, expected) => {
		setTimeoutOverride(env);
		const timeout = resolveMCPTimeoutMs(config, "execution");
		expect(timeout).toBe(expected);
		expect(isMCPTimeoutEnabled(timeout)).toBe(expected > 0);
	});

	test.each([
		["-1", 120_000, 120_000],
		["not-a-number", undefined, 30_000],
	] as const)("warns and falls back when the env is %s", (env, config, expected) => {
		setTimeoutOverride(env);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			expect(resolveMCPTimeoutMs(config, "execution")).toBe(expected);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0]?.[0]).toContain("OMP_MCP_TIMEOUT_MS");
		} finally {
			warn.mockRestore();
		}
	});
});

describe("MCP per-request timeout", () => {
	test("gives tool calls a long progress-extended default and keeps configured timeouts hard", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		expect(resolveMCPRequestDeadline(undefined, "tools/list")).toEqual({
			timeoutMs: 30_000,
			maxTotalMs: 30_000,
			phase: "catalog",
		});
		expect(resolveMCPRequestDeadline(undefined, "tools/call", { name: "x", arguments: {} })).toEqual({
			timeoutMs: 600_000,
			maxTotalMs: 3_600_000,
			phase: "execution",
		});
		expect(resolveMCPRequestDeadline(45_000, "tools/call", { name: "x", arguments: {} })).toEqual({
			timeoutMs: 45_000,
			maxTotalMs: 45_000,
			phase: "execution",
		});
	});

	test("resolves each method's deadline from its own phase, and a configured phase is a hard cap", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		const call = { name: "x", arguments: {} };
		const config = { catalog: 500, execution: 90_000 };
		expect(resolveMCPRequestDeadline(config, "tools/list")).toEqual({
			timeoutMs: 500,
			maxTotalMs: 500,
			phase: "catalog",
		});
		expect(resolveMCPRequestDeadline(config, "server/discover")).toEqual({
			timeoutMs: 30_000,
			maxTotalMs: 30_000,
			phase: "connect",
		});
		expect(resolveMCPRequestDeadline(config, "tools/call", call)).toEqual({
			timeoutMs: 90_000,
			maxTotalMs: 90_000,
			phase: "execution",
		});

		// The mcp.timeout.executionMs global is configuration too: it replaces the long tool-call default.
		setMCPGlobalTimeouts({ execution: 12_000 });
		expect(resolveMCPRequestDeadline(undefined, "tools/call", call)).toEqual({
			timeoutMs: 12_000,
			maxTotalMs: 12_000,
			phase: "execution",
		});
		expect(resolveMCPRequestDeadline(undefined, "resources/read")).toEqual({
			timeoutMs: 12_000,
			maxTotalMs: 12_000,
			phase: "execution",
		});
	});

	test("raises a tool call's deadline to the wait its arguments request", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		const call = (args: Record<string, unknown>) =>
			resolveMCPRequestDeadline(30_000, "tools/call", { arguments: args }).timeoutMs;
		expect(call({ timeout: 1_500_000 })).toBe(1_530_000);
		expect(call({ timeoutInSeconds: 120 })).toBe(150_000);
		expect(call({ wait_seconds: 45 })).toBe(75_000);
		expect(call({ timeout_ms: 90_000 })).toBe(120_000);
		expect(call({ timeout: 5 })).toBe(35_000);
		expect(call({ limit: 999_999 })).toBe(30_000);
	});
});

describe("createMCPTimeout abort-source tracking", () => {
	test("refresh never extends past the hard cap", async () => {
		const operation = createMCPTimeout(40, undefined, 60);
		await Bun.sleep(30);
		operation.refresh();
		await Bun.sleep(45);
		expect(operation.timedOut()).toBe(true);
		operation.clear();
	});

	test("refresh restarts the deadline", async () => {
		const operation = createMCPTimeout(40, undefined, 1_000);
		await Bun.sleep(25);
		operation.refresh();
		await Bun.sleep(25);
		expect(operation.timedOut()).toBe(false);
		await Bun.sleep(30);
		expect(operation.timedOut()).toBe(true);
		operation.clear();
	});

	test("preserves timeout when caller signal aborts after the timer fires", async () => {
		const caller = new AbortController();
		const op = createMCPTimeout(50, caller.signal);
		try {
			await Bun.sleep(60);
			expect(op.timedOut()).toBe(true);
			caller.abort();
			expect(op.timedOut()).toBe(true);
			expect(op.isTimeoutAbort(new DOMException("aborted", "AbortError"))).toBe(true);
			expect(op.isTimeoutAbort(new SyntaxError("Unexpected end of JSON input"))).toBe(true);
		} finally {
			op.clear();
		}
	});

	test("does not treat a SyntaxError as timeout when the signal is not aborted", () => {
		const op = createMCPTimeout(10_000);
		try {
			expect(op.isTimeoutAbort(new SyntaxError("Unexpected token"))).toBe(false);
			expect(op.timedOut()).toBe(false);
		} finally {
			op.clear();
		}
	});

	test.each([
		["already aborted", 10_000, true],
		["aborted while waiting", 100, false],
		["under a disabled timer", 0, false],
	] as const)("does not report a timeout when %s", async (_name, duration, preAbort) => {
		const caller = new AbortController();
		if (preAbort) caller.abort();
		const op = createMCPTimeout(duration, caller.signal);
		try {
			if (!preAbort) caller.abort();
			expect(op.signal?.aborted).toBe(true);
			if (duration > 0 && !preAbort) await Bun.sleep(duration + 20);
			expect(op.timedOut()).toBe(false);
			expect(op.isTimeoutAbort(new DOMException("aborted", "AbortError"))).toBe(false);
		} finally {
			op.clear();
		}
	});
});

describe("MCP phase timeouts", () => {
	test("routes each JSON-RPC method to the phase that guards it", () => {
		for (const method of ["initialize", "notifications/initialized", "server/discover"]) {
			expect(mcpTimeoutPhaseForMethod(method)).toBe("connect");
		}
		for (const method of ["tools/list", "prompts/list", "resources/list", "resources/templates/list"]) {
			expect(mcpTimeoutPhaseForMethod(method)).toBe("catalog");
		}
		for (const method of [
			"tools/call",
			"prompts/get",
			"resources/read",
			"resources/subscribe",
			"ping",
			"jobs/list",
		]) {
			expect(mcpTimeoutPhaseForMethod(method)).toBe("execution");
		}
	});

	test("per-server phase beats global setting beats the 30s default", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		setMCPGlobalTimeouts({ catalog: 2_000, execution: 3_000 });

		const server = { catalog: 500 };
		expect(resolveMCPTimeoutMs(server, "catalog")).toBe(500);
		expect(resolveMCPTimeoutMs(server, "execution")).toBe(3_000);
		expect(resolveMCPTimeoutMs(server, "connect")).toBe(30_000);
	});

	test("an out-of-range server timeout from a typed SDK config falls back to the global value", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		setMCPGlobalTimeouts({ execution: 3_000 });
		expect(resolveMCPTimeoutMs({ execution: 3_000_000_000 }, "execution")).toBe(3_000);
		expect(resolveMCPTimeoutMs(3_000_000_000, "connect")).toBe(30_000);
	});

	test("a bare per-server number applies to every phase and beats globals", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		setMCPGlobalTimeouts({ connect: 1, catalog: 2, execution: 3 });

		for (const phase of ["connect", "catalog", "execution"] as const) {
			expect(resolveMCPTimeoutMs(750, phase)).toBe(750);
		}
	});

	test("per-server 0 disables only that phase", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;

		expect(resolveMCPTimeoutMs({ execution: 0 }, "execution")).toBe(0);
		expect(resolveMCPTimeoutMs({ execution: 0 }, "catalog")).toBe(30_000);
	});

	test("OMP_MCP_TIMEOUT_MS still overrides every phase", () => {
		process.env.OMP_MCP_TIMEOUT_MS = "123";
		setMCPGlobalTimeouts({ catalog: 2_000 });

		expect(resolveMCPTimeoutMs({ catalog: 500 }, "catalog")).toBe(123);
		expect(resolveMCPTimeoutMs(900, "execution")).toBe(123);
	});

	test("mcp.timeout.* settings feed the global phase defaults", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		const release = bindEffects(Settings.isolated({ "mcp.timeout.catalogMs": 77, "mcp.timeout.executionMs": 0 }));
		try {
			expect(resolveMCPTimeoutMs(undefined, "catalog")).toBe(77);
			expect(resolveMCPTimeoutMs(undefined, "execution")).toBe(0);
			expect(resolveMCPTimeoutMs(undefined, "connect")).toBe(30_000);
		} finally {
			release();
		}
	});

	test("invalid mcp.timeout.* settings warn with the key and fall back to the default", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const release = bindEffects(Settings.isolated({ "mcp.timeout.catalogMs": -5, "mcp.timeout.connectMs": 1.5 }));
		try {
			expect(resolveMCPTimeoutMs(undefined, "catalog")).toBe(30_000);
			expect(resolveMCPTimeoutMs(undefined, "connect")).toBe(30_000);
			const messages = warn.mock.calls.map(call => String(call[0]));
			expect(messages.some(m => m.includes("mcp.timeout.catalogMs"))).toBe(true);
			expect(messages.some(m => m.includes("mcp.timeout.connectMs"))).toBe(true);
		} finally {
			release();
			warn.mockRestore();
		}
	});

	test("readiness barrier covers connect then catalog, per server, and is unbounded if either is disabled", () => {
		delete process.env.OMP_MCP_TIMEOUT_MS;
		setMCPGlobalTimeouts({ connect: 50_000, catalog: 20_000 });
		expect(resolveMCPReadinessTimeoutMs([])).toBe(70_000);
		expect(resolveMCPReadinessTimeoutMs([undefined])).toBe(70_000);

		// A larger per-server deadline is not cut off by the global ones; the slowest server sets the budget.
		expect(resolveMCPReadinessTimeoutMs([undefined, { connect: 100_000 }, 5_000])).toBe(120_000);
		// The sum is not clamped to the timer range: the barrier waits in chunks.
		expect(resolveMCPReadinessTimeoutMs([{ connect: 1_500_000_000, catalog: 1_500_000_000 }])).toBe(3_000_000_000);

		setMCPGlobalTimeouts({ connect: 0, catalog: 9_000 });
		expect(resolveMCPReadinessTimeoutMs([])).toBe(0);
		expect(resolveMCPReadinessTimeoutMs([{ connect: 1_000 }, undefined])).toBe(0);
	});
});

describe("parseMCPTimeoutConfig", () => {
	function withWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const result = fn();
			return { result, warnings: warn.mock.calls.map(call => String(call[0])) };
		} finally {
			warn.mockRestore();
		}
	}

	test("accepts a non-negative integer, an integer string, and a phase object", () => {
		const { result, warnings } = withWarnings(() => [
			parseMCPTimeoutConfig(1500, "s"),
			parseMCPTimeoutConfig("2500", "s"),
			parseMCPTimeoutConfig(0, "s"),
			parseMCPTimeoutConfig({ connect: 10, catalog: "20", execution: 0 }, "s"),
			parseMCPTimeoutConfig(undefined, "s"),
		]);

		expect(result).toEqual([1500, 2500, 0, { connect: 10, catalog: 20, execution: 0 }, undefined]);
		expect(warnings).toEqual([]);
	});

	test("rejects negative, fractional and non-numeric scalars with a warning", () => {
		for (const bad of [-1, 1.5, "soon", true, [100], Number.NaN]) {
			const { result, warnings } = withWarnings(() => parseMCPTimeoutConfig(bad, 'MCP server "x"'));
			expect(result).toBeUndefined();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain('MCP server "x"');
			expect(warnings[0]).toContain("invalid timeout");
		}
	});

	test("drops only the bad phase key and names it in the warning", () => {
		const { result, warnings } = withWarnings(() =>
			parseMCPTimeoutConfig({ connect: 100, catalog: -1, execution: "forever" }, 'MCP server "x"'),
		);

		expect(result).toEqual({ connect: 100 });
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("timeout.catalog");
		expect(warnings[1]).toContain("timeout.execution");
	});

	test("ignores unknown phase keys with a warning that lists the valid ones", () => {
		const { result, warnings } = withWarnings(() => parseMCPTimeoutConfig({ catalog: 5, startup: 9 }, "s"));

		expect(result).toEqual({ catalog: 5 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('"startup"');
		expect(warnings[0]).toContain("connect, catalog, execution");
	});

	test("rejects a timeout above the timer range instead of letting it fire immediately", () => {
		const { result, warnings } = withWarnings(() =>
			parseMCPTimeoutConfig({ execution: 3_000_000_000, catalog: 5 }, "s"),
		);

		expect(result).toEqual({ catalog: 5 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("timeout.execution");
	});

	test("rejects an all-digit string that overflows to a non-finite number", () => {
		const { result, warnings } = withWarnings(() => parseMCPTimeoutConfig("9".repeat(400), "s"));

		expect(result).toBeUndefined();
		expect(warnings).toHaveLength(1);
	});

	test("an object with no usable key yields undefined so the global default applies", () => {
		const { result } = withWarnings(() => parseMCPTimeoutConfig({ catalog: -3 }, "s"));
		expect(result).toBeUndefined();
	});
});
