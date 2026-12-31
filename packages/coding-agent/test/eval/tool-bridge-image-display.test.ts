import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { loadOriginalImage } from "../../src/session/blob-store";
import { EvalTool } from "../../src/tools/eval";
import { ReadTool } from "../../src/tools/read";
import { encodeRawPng } from "../../src/utils/png-encode";
import { collectHooks, evalToolSandbox, PYTHON_INTEGRATION, sharedJsRuntime } from "../helpers/codingagen-11";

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

describe("a screenshot read in a cell", () => {
	const sandbox = evalToolSandbox("eval-image-original");

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: reaches the model shrunk and keeps the file's pixels for the user`,
			async () => {
				const [width, height] = [2000, 1200];
				const pixels = new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 31) >> 5));
				const png = encodeRawPng(pixels, width, height, 4, 1);
				const file = path.join(sandbox.dir(), "shot.png");
				await Bun.write(file, png);
				const read = new ReadTool(sandbox.session()) as unknown as AgentTool;
				const evalTool = new EvalTool(
					sandbox.session({}, { getToolByName: name => (name === "read" ? read : undefined) }),
				);
				const args = JSON.stringify({ path: file });
				const code = language === "js" ? `await tool.read(${args})` : `await tool.read(${args})\nNone`;

				const result = await evalTool.execute("read-shot", { language, code });
				const images = result.content.filter(block => block.type === "image");

				expect(images).toHaveLength(1);
				expect(Buffer.from(images[0]!.data, "base64").equals(png)).toBe(false);
				expect(loadOriginalImage(images[0]!.original!)?.equals(png)).toBe(true);
			},
			30_000,
		);
	}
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
