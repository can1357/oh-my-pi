import { afterEach, describe, expect, it, vi } from "bun:test";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import type { ExecutorBackendResult } from "@oh-my-pi/pi-coding-agent/eval/backend";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { MAX_STATUS_EVENTS } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { DEFAULT_MAX_BYTES, OutputSink } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { splitAroundViews } from "@oh-my-pi/pi-utils/view-split";
import { evalResult, resultText, toolSession } from "../helpers/ucodingagen7";

async function execute(
	output: string,
	displayOutputs: EvalDisplayOutput[] = [],
	overrides: Partial<ExecutorBackendResult> = {},
) {
	vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue(evalResult(output, { displayOutputs, ...overrides }));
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
		expect(splitAroundViews(cell?.output ?? "", cell?.views)).toEqual([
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

	it("gives the model a cell's log() lines after its printed text", async () => {
		const logged: EvalDisplayOutput[] = [
			{ type: "status", event: { op: "log", message: "rows: 7" } },
			{ type: "status", event: { op: "phase", title: "Scan" } },
			{ type: "status", event: { op: "log", message: "done" } },
		];
		const silent = resultText(await execute("", logged));
		expect(silent).toMatch(/rows: 7\ndone$/);
		expect(silent).not.toContain("Scan");

		const printed = resultText(await execute("visible\n", logged));
		expect(printed.startsWith("visible\n")).toBe(true);
		expect(printed).toMatch(/rows: 7\ndone$/);

		const cancelled = resultText(await execute("", logged, { cancelled: true, exitCode: undefined }));
		expect(cancelled.startsWith("[aborted]\n")).toBe(true);
		expect(cancelled).toMatch(/rows: 7\ndone$/);
	});

	it("counts the log() lines the cell's bounded status log dropped", async () => {
		const logged: EvalDisplayOutput[] = Array.from({ length: MAX_STATUS_EVENTS + 3 }, (_, i) => ({
			type: "status",
			event: { op: "log", message: `line ${i}` },
		}));
		const lines = resultText(await execute("", logged)).split("\n");
		expect(lines).toContain("… 3 log() lines not shown; print() to read them");
		expect(lines).not.toContain("line 2");
		expect(lines.at(-1)).toBe(`line ${MAX_STATUS_EVENTS + 2}`);
	});

	it("keeps the newest log() lines that fit the inline budget the printed text left", async () => {
		const printed = `${"p".repeat(DEFAULT_MAX_BYTES - 2048)}\n`;
		const logged: EvalDisplayOutput[] = [
			{ type: "status", event: { op: "log", message: "x".repeat(DEFAULT_MAX_BYTES) } },
			{ type: "status", event: { op: "log", message: "newest" } },
		];
		const text = resultText(await execute(printed, logged));
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(text).toMatch(/log\(\):\n… 1 log\(\) line not shown; print\(\) to read them\nnewest$/);

		// Printed whitespace the result trims away leaves the whole budget to the log lines.
		const blank = `${" ".repeat(DEFAULT_MAX_BYTES - 16)}\n`;
		expect(resultText(await execute(blank, [{ type: "status", event: { op: "log", message: "done" } }]))).toBe(
			"log():\ndone",
		);

		// A sole line that fills the budget exactly is shown whole, with no count row reserved.
		const exact = "x".repeat(DEFAULT_MAX_BYTES - "log():\n".length);
		expect(resultText(await execute("", [{ type: "status", event: { op: "log", message: exact } }]))).toBe(
			`log():\n${exact}`,
		);

		// The count row is sized for the count it writes, not the number of lines logged.
		const row = "… 1 log() line not shown; print() to read them";
		const fill = "f".repeat(DEFAULT_MAX_BYTES - "log():\n".length - Buffer.byteLength(row) - 1 - 1 - 8 * 2);
		const boundary: EvalDisplayOutput[] = ["x".repeat(DEFAULT_MAX_BYTES), fill, ..."abcdefgh"].map(message => ({
			type: "status",
			event: { op: "log", message },
		}));
		expect(resultText(await execute("", boundary))).toBe(["log():", row, fill, ..."abcdefgh"].join("\n"));

		// Printed text and an exit notice that leave no room for the count leave the log lines out.
		const full = `${"p".repeat(DEFAULT_MAX_BYTES - 40)}\n`;
		const failed = resultText(await execute(full, logged, { exitCode: 1 }));
		expect(Buffer.byteLength(failed)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(failed).not.toContain("log()");
	});

	it("still answers (no output) for a cell whose only events are not log() lines", async () => {
		const result = await execute("", [{ type: "status", event: { op: "phase", title: "Scan" } }]);
		expect(resultText(result)).toBe("(no output)");
	});
});
