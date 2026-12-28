import { describe, expect, it } from "bun:test";
import type { ToolExecutionUpdateEvent } from "../../src/session/agent-session-handle";
import {
	applyWirePatch,
	diffWireValue,
	encodeToolUpdate,
	rebuildToolUpdate,
	toWireData,
} from "../../src/thread/session-mirror";

describe("tool progress patches", () => {
	it("round trips interleaved calls, reused mutable progress, and a reset after a missed batch", () => {
		const worker = new Map<string, ToolExecutionUpdateEvent>();
		const main = new Map<string, ToolExecutionUpdateEvent>();
		const details = { lines: ["first"] };
		const update = (toolCallId: string, text: string): ToolExecutionUpdateEvent => ({
			type: "tool_execution_update",
			toolCallId,
			toolName: "bash",
			args: { command: "cat notes" },
			partialResult: { content: [{ type: "text", text }], details },
		});
		const first = update("a", "first");
		const expected = structuredClone(first);
		const queued = encodeToolUpdate(worker, first);
		details.lines.push("second");
		if ("toolPatch" in queued) throw new Error("first update must be a full snapshot");
		expect(queued).toEqual(expected);
		main.set("a", structuredClone(queued));
		const other = update("b", "unrelated");
		expect(encodeToolUpdate(worker, other)).toEqual(other);
		main.set("b", structuredClone(other));
		for (const event of [update("a", "first\nsecond"), update("b", "new"), update("a", "first\nsecond")]) {
			const wire = structuredClone(encodeToolUpdate(worker, event));
			if (!("toolPatch" in wire)) throw new Error("missing patch for an active call");
			const rebuilt = rebuildToolUpdate(main, wire);
			expect(rebuilt).toEqual(event);
			main.set(event.toolCallId, rebuilt);
		}
		expect(queued).toEqual(expected);
		encodeToolUpdate(worker, update("a", "missed"));
		worker.clear();
		const resumed = update("a", "missed then resumed");
		expect(encodeToolUpdate(worker, resumed)).toEqual(resumed);
	});
});

describe("stream message patches", () => {
	it("rebuild each streamed snapshot from the one before it", () => {
		const usage = { input: 10, output: 1 };
		const thinking = { type: "thinking", thinking: "Let me" };
		const first = {
			role: "assistant",
			stopReason: "stop",
			usage,
			content: [thinking, { type: "text", text: "Hel" }],
			onAbort: () => {},
		};
		// Incremental snapshots share untouched blocks; the open block and the counters move.
		const second = {
			role: "assistant",
			usage: { ...usage, output: 2 },
			content: [
				thinking,
				{ type: "text", text: "Hello" },
				{ type: "toolCall", id: "t1", arguments: { path: "a.ts", content: "x" } },
			],
			onAbort: () => {},
		};
		const third = {
			...second,
			content: [{ type: "text", text: "Rewritten" }, second.content[2]],
			errorMessage: "late",
		};

		let main = toWireData(first) as unknown;
		for (const [previous, next] of [
			[first, second],
			[second, third],
		] as const) {
			const patch = diffWireValue(previous, next);
			expect(patch).toBeDefined();
			main = applyWirePatch(main, patch!);
			expect(main).toEqual(toWireData(next));
		}
		// The appended text crossed as its suffix, not the whole block.
		const patch = diffWireValue(first, second);
		expect(JSON.stringify(patch)).toContain('"a":"lo"');
		expect(diffWireValue(third, third)).toBeUndefined();
	});
});
