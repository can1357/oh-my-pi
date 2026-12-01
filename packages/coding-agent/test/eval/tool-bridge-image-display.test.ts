import { describe, expect, it } from "bun:test";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

describe("bridged tool image display", () => {
	const rt = sharedJsRuntime("tool-bridge-image-test");

	// A bridged `tool.read()` on an image must reach the model as a real image block, not a base64 blob in the value.
	it.each<[unknown, EvalDisplayOutput[], unknown]>([
		[
			{ text: "1024x768 png", images: [{ mimeType: "image/png", data: PNG_BASE64 }] },
			[{ type: "image", data: PNG_BASE64, mimeType: "image/png" }],
			{ text: "1024x768 png", images: "(1 image displayed)" },
		],
		[{ text: "plain", details: { lines: 3 } }, [], { text: "plain", details: { lines: 3 } }],
	])("displays bridged images and strips their payload from %j", async (reply, displayed, value) => {
		const { hooks, displays } = collectHooks(async () => reply);
		expect(await rt().run("await tool.read({ path: 'x' })", undefined, hooks)).toEqual(value);
		expect(displays).toEqual(displayed);
	});
});

describe("functions.<name> in JS cells", () => {
	const rt = sharedJsRuntime("tool-bridge-functions-alias-test");

	it("runs the same host tool call as tool.<name>", async () => {
		const calls: [string, unknown][] = [];
		const { hooks } = collectHooks(async (name, args) => {
			calls.push([name, args]);
			return "contents";
		});
		expect(await rt().run("await functions.read({ path: 'a.ts' })", undefined, hooks)).toBe("contents");
		expect(calls).toEqual([["read", { path: "a.ts" }]]);
	});
});
