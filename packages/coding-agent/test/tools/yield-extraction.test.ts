import { expect, it } from "bun:test";
import "@oh-my-pi/pi-coding-agent/tools/yield";
import { endsRunOnYield } from "@oh-my-pi/pi-coding-agent/task/yield-sections";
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
	["an untyped yield", { data: { ok: true } }, false, true],
	["a string-typed yield", { type: "summary" }, false, true],
	["an incremental yield", { type: ["notes"] }, false, false],
	["an incremental yield under a forced final", { type: ["notes"] }, true, true],
	["a workpool-completing incremental yield", { type: ["review#2"], complete: true }, false, true],
	["an aborted incremental yield", { type: ["notes"], status: "aborted" }, false, true],
])("%s", (_label, details, forcedFinal, ends) => {
	expect(endsRunOnYield({ status: "success", ...details }, forcedFinal)).toBe(ends);
});
