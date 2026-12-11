import { describe, expect, it } from "bun:test";
import { applyWirePatch, diffWireValue, toWireData } from "../../src/thread/session-mirror";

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
