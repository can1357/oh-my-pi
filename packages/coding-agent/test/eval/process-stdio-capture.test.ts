import { describe, expect, it } from "bun:test";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

describe("process.stdout/stderr capture in JS eval", () => {
	const rt = sharedJsRuntime("process-stdio-capture");

	// Concatenation with no separator proves writes pass through verbatim, with no added newline.
	it.each([
		["process.stdout.write('a'); process.stdout.write('b');", "ab"],
		["process.stderr.write('oops');", "oops"],
		["process.stdout.write(Buffer.from('héllo', 'utf8'));", "héllo"],
	])("routes %s into the cell output", async (code, expected) => {
		const { hooks, texts } = collectHooks();
		await rt().run(code, undefined, hooks);
		expect(texts.join("")).toBe(expected);
	});
});
