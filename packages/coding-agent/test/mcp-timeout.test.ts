import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	isMCPTimeoutEnabled,
	resolveMCPRequestDeadline,
	resolveMCPTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/mcp/timeout";
import { logger } from "@oh-my-pi/pi-utils";

const ORIGINAL_TIMEOUT = process.env.OMP_MCP_TIMEOUT_MS;

afterEach(() => {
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
		const timeout = resolveMCPTimeoutMs(config);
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
			expect(resolveMCPTimeoutMs(config)).toBe(expected);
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
		expect(resolveMCPRequestDeadline(undefined, "tools/list")).toEqual({ timeoutMs: 30_000, maxTotalMs: 30_000 });
		expect(resolveMCPRequestDeadline(undefined, "tools/call", { name: "x", arguments: {} })).toEqual({
			timeoutMs: 600_000,
			maxTotalMs: 3_600_000,
		});
		expect(resolveMCPRequestDeadline(45_000, "tools/call", { name: "x", arguments: {} })).toEqual({
			timeoutMs: 45_000,
			maxTotalMs: 45_000,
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
