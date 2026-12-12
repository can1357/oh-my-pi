import { expect, it } from "bun:test";
import "@oh-my-pi/pi-coding-agent/tools/yield";
import { subprocessToolRegistry } from "@oh-my-pi/pi-coding-agent/task/subprocess-tool-registry";

const handler = subprocessToolRegistry.getHandler("yield");

function yieldEvent(details: Record<string, unknown>, isError = false) {
	return {
		toolName: "yield",
		toolCallId: "call",
		result: { content: [{ type: "text" as const, text: "Result submitted." }], details },
		isError,
	};
}

it("extracts valid yield payloads and ignores details without status", () => {
	expect(handler?.extractData?.(yieldEvent({ status: "success", data: { ok: true }, type: ["notes"] }))).toEqual({
		status: "success",
		data: { ok: true },
		error: undefined,
		type: ["notes"],
	});
	expect(handler?.extractData?.(yieldEvent({}, true))).toBeUndefined();
});

it("ignores a failed yield event even when its details look like a success", () => {
	expect(handler?.extractData?.(yieldEvent({ status: "success", data: { ok: true } }, true))).toBeUndefined();
});

it.each([
	["untyped", { data: { ok: true } }, true],
	["string-typed", { type: "summary" }, true],
	["incremental (array type)", { data: { ok: true }, type: ["notes"] }, false],
	["workpool-complete", { data: { ok: true }, type: ["review#2"], complete: true }, true],
])("classifies a %s success completion as terminal=%p", (_label, details, terminal) => {
	expect(handler?.shouldTerminate?.(yieldEvent({ status: "success", ...details }))).toBe(terminal);
});

it("does not terminate on a tool error without a result", () => {
	expect(handler?.shouldTerminate?.({ toolName: "yield", toolCallId: "call", isError: true })).toBe(false);
});
