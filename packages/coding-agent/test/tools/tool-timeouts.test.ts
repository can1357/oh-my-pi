import { describe, expect, it } from "bun:test";
import { deferredDiagnosticsWaitMs } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import { ToolAbortError, throwIfAborted } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { clampTimeout, resolveLspTimeouts, TOOL_TIMEOUTS } from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import { postmortem } from "@oh-my-pi/pi-utils";

const { bash, lsp } = TOOL_TIMEOUTS;

describe("clampTimeout (bash)", () => {
	it.each([
		["the per-tool default without a raw value", undefined, undefined, bash.default],
		["the per-tool min", 0.1, undefined, bash.min],
		["the per-tool max", 999_999, undefined, bash.max],
		// #6294: omitting the raw timeout used the 300s bash default and bypassed tools.maxTimeout.
		["maxTimeout on the default path (#6294)", undefined, 30, 30],
		["maxTimeout over an explicit value", 600, 30, 30],
		["an explicit value below maxTimeout", 10, 30, 10],
		["no global cap for maxTimeout <= 0", undefined, 0, bash.default],
		["the per-tool min over a lower maxTimeout", undefined, 0.1, bash.min],
	] as const)("applies %s", (_label, raw, maxTimeout, expected) => {
		expect(clampTimeout("bash", raw, maxTimeout)).toBe(expected);
	});
});

describe("resolveLspTimeouts / deferredDiagnosticsWaitMs", () => {
	// F-13: a cold tsgo needs ~16-18s for its first diagnostic; the wait was hard-capped at 10s,
	// and an explicit `timeout` could only lower it.
	it.each([
		["the default setting keeps a 20s call / 10s wait", undefined, 10, undefined, { call: 20, wait: 10 }],
		["a raised setting extends both", undefined, 60, undefined, { call: 60, wait: 60 }],
		["an explicit timeout raises past the setting", 30, 10, undefined, { call: 30, wait: 30 }],
		["an explicit timeout lowers the setting", 5, 60, undefined, { call: 5, wait: 5 }],
		["maxTimeout caps the argument", 120, 10, 30, { call: 30, wait: 30 }],
		["maxTimeout caps the setting", undefined, 60, 30, { call: 30, wait: 30 }],
		["the tool range caps the setting", undefined, 1000, undefined, { call: lsp.max, wait: lsp.max }],
	])("%s", (_label, timeout, setting, maxTimeout, expected) => {
		expect(resolveLspTimeouts(timeout, setting, maxTimeout)).toEqual(expected);
	});

	it("waits at least 12s for late post-edit diagnostics and longer when lsp.requestTimeout is raised", () => {
		expect(deferredDiagnosticsWaitMs(10)).toBe(12_000);
		expect(deferredDiagnosticsWaitMs(60)).toBe(60_000);
	});
});

it("throwIfAborted wraps foreign abort reasons as ToolAbortError while preserving marked cause chains", async () => {
	const reason = postmortem.markExpectedCleanupError(new Error("browser run ended"));
	const caught: unknown = await Promise.try(() => throwIfAborted(AbortSignal.abort(reason))).catch(error => error);
	expect(caught).toBeInstanceOf(ToolAbortError);
	expect((caught as Error).cause).toBe(reason);
	expect(postmortem.isExpectedCleanupError(caught)).toBe(true);
});
