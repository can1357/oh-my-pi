import { describe, expect, it } from "bun:test";
import { type ToolInputLoop, ToolInputLoopDetector } from "@oh-my-pi/pi-ai/utils/tool-input-loop";

/** Feed `deltas` in order until the detector reports a loop; returns it and the characters fed. */
function feed(detector: ToolInputLoopDetector, deltas: Iterable<string>): { loop?: ToolInputLoop; chars: number } {
	let chars = 0;
	for (const delta of deltas) {
		chars += delta.length;
		const loop = detector.push(delta);
		if (loop) return { loop, chars };
	}
	return { chars };
}

function* repeat(deltas: readonly string[], times: number): Generator<string> {
	for (let round = 0; round < times; round += 1) yield* deltas;
}

describe("ToolInputLoopDetector", () => {
	it("stops the observed grammar-trap cycle within a few kilobytes", () => {
		// An edit call stuck in a find body, token by token, as the provider streamed it.
		const cycle = ["***", " End", " Patch", "\n", "@@", ":", "end", " \n", " .\n"];
		const detector = new ToolInputLoopDetector("\n");
		detector.push("@@:open a.rs\n@@:find\nfn main() {\n");
		const { loop, chars } = feed(detector, repeat(cycle, 10_000));
		expect(loop?.period).toBe(3);
		expect(loop?.lines).toBeGreaterThanOrEqual(1024);
		expect(chars).toBeLessThan(16 * 1024);
	});

	it("lets a long table of identical rows through", () => {
		const detector = new ToolInputLoopDetector("\n");
		expect(feed(detector, repeat(["    0,", "\n"], 1000)).loop).toBeUndefined();
	});

	it("splits function-call JSON on escaped newlines that straddle deltas", () => {
		const detector = new ToolInputLoopDetector("\\n");
		detector.push('{"input":"');
		// Every escape arrives as `\` then `n` in separate deltas.
		const { loop } = feed(detector, repeat(["*** End Patch\\", "n@@:end \\", "n .\\", "n"], 2000));
		expect(loop?.period).toBe(3);
	});
});
