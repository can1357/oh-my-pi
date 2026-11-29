import { afterEach, describe, expect, it, vi } from "bun:test";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { splitEvalOutput } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { OutputSink } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { evalResult, resultText, toolSession } from "../helpers/ucodingagen7";

async function execute(output: string, displayOutputs: EvalDisplayOutput[] = []) {
	vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue(evalResult(output, { displayOutputs }));
	return new EvalTool(toolSession("/tmp/eval-test")).execute("display", { language: "js", code: "print(value)" });
}

const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

async function makeRedPng(width: number, height: number): Promise<string> {
	const seed = Buffer.from(RED_1X1_PNG_BASE64, "base64");
	const upscaled = await new Bun.Image(seed).resize(width, height, { filter: "nearest" }).png().bytes();
	return Buffer.from(upscaled).toString("base64");
}

describe("EvalTool printed views", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("gives the model exactly the printed text and puts the view on the cell", async () => {
		const printed = "  a  b\n0  1  2";
		const view: Extract<EvalDisplayOutput, { type: "view" }>["view"] = {
			kind: "table",
			columns: [{ head: "" }, { head: "a", numeric: true }, { head: "b", numeric: true }],
			rows: [["0", "1", "2"]],
		};
		const result = await execute(`before\n${printed}\n`, [{ type: "view", text: `${printed}\n`, view }]);

		expect(resultText(result)).toBe(`before\n${printed}`);
		const cell = result.details?.cells?.[0];
		expect(cell?.output).toBe(`before\n${printed}`);
		expect(cell?.views).toEqual([{ text: printed.trim(), view }]);
	});

	it("caps views at 16 per cell, drops oversized and empty ones, and leaves cells without views bare", async () => {
		const views: EvalDisplayOutput[] = [
			{ type: "view", text: "huge", view: { kind: "markdown", text: "x".repeat(33 * 1024) } },
			{ type: "view", text: "  \n", view: { kind: "markdown", text: "blank" } },
		];
		for (let i = 0; i < 20; i++) views.push({ type: "view", text: `v${i}`, view: { kind: "json", value: [i] } });
		const result = await execute("text\n", views);

		const kept = result.details?.cells?.[0]?.views ?? [];
		expect(kept).toHaveLength(16);
		expect(kept.map(entry => entry.text)).toEqual(Array.from({ length: 16 }, (_, i) => `v${i}`));
		expect(resultText(result)).toBe("text");
	});

	it("places views whose printed lines the column cap cut", async () => {
		const wide = JSON.stringify({ items: Array.from({ length: 30 }, (_, i) => i) });
		const tall = `{\n  "a": "${"x".repeat(40)}",\n  "b": 1\n}`;
		const sink = new OutputSink({ maxColumns: 32, spillThreshold: 100_000 });
		await sink.push(`rows: ${wide}\n${tall}\n`);
		const { output } = await sink.dump();
		const views: EvalDisplayOutput[] = [
			{ type: "view", text: wide, view: { kind: "json", value: JSON.parse(wide) } },
			{ type: "view", text: tall, view: { kind: "json", value: JSON.parse(tall) } },
		];
		const result = await execute(output, views);

		const cell = result.details?.cells?.[0];
		expect(splitEvalOutput(cell?.output ?? "", cell?.views)).toEqual([
			{ kind: "text", text: "rows: " },
			{ kind: "view", view: { kind: "json", value: JSON.parse(wide) } },
			{ kind: "view", view: { kind: "json", value: JSON.parse(tall) } },
		]);
	});

	it("omits views when nothing qualified", async () => {
		const result = await execute("plain\n");

		expect(result.details?.cells?.[0]?.views).toBeUndefined();
	});

	it("surfaces printed images to the model as ImageContent blocks, not inlined base64", async () => {
		const base64 = Buffer.from([0, 1, 2, 3]).toString("base64");
		const result = await execute("", [{ type: "image", data: base64, mimeType: "image/png" }]);

		const imageBlocks = result.content.filter(c => c.type === "image");
		expect(imageBlocks).toHaveLength(1);
		expect(imageBlocks[0]).toMatchObject({ type: "image", data: base64, mimeType: "image/png" });
		const text = resultText(result);
		expect(text).not.toContain(base64);
		expect(text).toMatch(/\(1 image; no text output\)/);
		expect(result.details?.images).toBeUndefined();
	});

	it("downscales printed images before returning ImageContent", async () => {
		const base64 = await makeRedPng(2400, 1200);
		const result = await execute("", [{ type: "image", data: base64, mimeType: "image/png" }]);

		const image = result.content.find(c => c.type === "image");
		if (image?.type !== "image") throw new Error("Expected image content");
		expect(image.data).not.toBe(base64);
		const { width, height } = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
		expect(width).toBeLessThanOrEqual(1568);
		expect(height).toBeLessThanOrEqual(1568);
		const text = resultText(result);
		expect(text).toContain("original 2400x1200");
		expect(text).not.toContain(base64);
	});
});
