import { describe, expect, it } from "bun:test";
import { deferredDiagnosticsWaitMs } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import { ToolAbortError, throwIfAborted } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import {
	clampTimeout,
	lspTimeoutMessage,
	lspTimeoutSource,
	resolveLspTimeouts,
	TOOL_TIMEOUTS,
} from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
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
});

describe("resolveLspTimeouts with an lsp.minTimeout floor", () => {
	it("preserves existing behavior when no floor is set", () => {
		expect(resolveLspTimeouts(5, 60, undefined, 0)).toEqual({ call: 5, wait: 5 });
		expect(resolveLspTimeouts(5, 60)).toEqual({ call: 5, wait: 5 });
	});

	it("raises an agent timeout below the floor to the floor and reports what it raised (#19528)", () => {
		expect(resolveLspTimeouts(5, 30, undefined, 30)).toEqual({ call: 30, wait: 30, floorRaisedFrom: 5 });
	});

	it("keeps the configured default when the floor equals it and no timeout is passed", () => {
		expect(resolveLspTimeouts(undefined, 30, undefined, 30)).toEqual({ call: 30, wait: 30 });
	});

	it("lets a request above the floor win within the existing bounds", () => {
		expect(resolveLspTimeouts(60, 30, undefined, 30)).toEqual({ call: 60, wait: 60 });
	});

	it("floors the configured-default path too, so budgets stay monotone", () => {
		// requestTimeout 10 under a 30s floor must not leave the default wait
		// below what an agent override (5 -> 30) would get.
		expect(resolveLspTimeouts(undefined, 10, undefined, 30)).toEqual({ call: 30, wait: 30 });
	});

	it("wins over a lower global tools.maxTimeout cap, like the per-tool minimum", () => {
		expect(resolveLspTimeouts(5, 30, 20, 30).call).toBe(30);
	});

	it("does not claim a raise when the global cap lowered a request at or above the floor", () => {
		// Agent asked 60s, tools.maxTimeout caps to 20s, floor is 30s: budget is
		// 30s (floor beats the cap) but the floor did not raise the request.
		expect(resolveLspTimeouts(60, 30, 20, 30)).toEqual({ call: 30, wait: 30 });
	});

	it("stays inside the tool range when the floor exceeds the lsp maximum", () => {
		expect(resolveLspTimeouts(5, 30, undefined, 999).call).toBe(TOOL_TIMEOUTS.lsp.max);
	});
});

describe("lspTimeoutSource", () => {
	it("stays silent when the agent passed no timeout", () => {
		expect(lspTimeoutSource(undefined, 30, { call: 30, wait: 30 })).toBe("");
	});

	it("names the configured default behind an agent override", () => {
		expect(lspTimeoutSource(5, 30, { call: 5, wait: 5 })).toBe(" (agent override; configured default: 30s)");
	});

	it("reports requested and effective values when the floor raised an override", () => {
		expect(lspTimeoutSource(5, 30, { call: 30, wait: 30, floorRaisedFrom: 5 })).toBe(
			" (agent requested 5s; raised to the lsp.minTimeout floor of 30s)",
		);
	});
});

describe("lspTimeoutMessage", () => {
	it("composes the full ToolError message with server and source note", () => {
		expect(lspTimeoutMessage("references", 5, "sourcekit-lsp", lspTimeoutSource(5, 30, { call: 5, wait: 5 }))).toBe(
			"LSP references timed out after 5s on sourcekit-lsp (agent override; configured default: 30s). The server may still be indexing; try again or pass timeout=<larger>.",
		);
	});

	it("composes without a server and with a floor-raise note", () => {
		expect(
			lspTimeoutMessage("hover", 30, undefined, lspTimeoutSource(5, 30, { call: 30, wait: 30, floorRaisedFrom: 5 })),
		).toBe(
			"LSP hover timed out after 30s (agent requested 5s; raised to the lsp.minTimeout floor of 30s). The server may still be indexing; try again or pass timeout=<larger>.",
		);
	});
});

describe("deferredDiagnosticsWaitMs", () => {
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
