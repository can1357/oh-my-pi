import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executePythonWithKernel, type PythonExecutorOptions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { KernelExecuteOptions, KernelExecuteResult } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { outputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { TempDir } from "@oh-my-pi/pi-utils";
import { spillTo } from "../helpers/spill";
import { FakeKernel } from "./helpers";

/** Runs one cell on a kernel that streams `output` and finishes with `result`. */
function runCell(
	result: Partial<KernelExecuteResult>,
	output: string | ((options?: KernelExecuteOptions) => Promise<void>),
	options?: PythonExecutorOptions,
) {
	const kernel = new FakeKernel(
		{ status: "ok", cancelled: false, timedOut: false, stdinRequested: false, ...result },
		typeof output === "string" ? async opts => await opts?.onChunk?.(output) : output,
	);
	return executePythonWithKernel(kernel, "code", options);
}

describe("executePythonWithKernel", () => {
	it("marks stdin request as error", async () => {
		const result = await runCell({ stdinRequested: true }, "");
		expect(result.exitCode).toBe(1);
		expect(result.stdinRequested).toBe(true);
		expect(result.output).toContain("[stdin unsupported]");
	});

	it("maps error status to exit code 1", async () => {
		const result = await runCell({ status: "error" }, "Traceback\n");
		expect(result.exitCode).toBe(1);
		expect(result.cancelled).toBe(false);
		expect(result.output).toContain("Traceback");
	});

	it("sanitizes streamed chunks", async () => {
		expect((await runCell({}, "\u001b[31mred\r\n")).output).toBe("red\n");
	});

	it("annotates a timed-out cancellation, and only that one", async () => {
		const timedOut = await runCell({ cancelled: true, timedOut: true }, "partial output\n", { timeoutMs: 4100 });
		expect(timedOut.exitCode).toBeUndefined();
		expect(timedOut.cancelled).toBe(true);
		expect(timedOut.output).toContain("[timed out after 4s; kernel interrupted, state kept]");

		const cancelled = await runCell({ cancelled: true }, "cancelled output\n");
		expect(cancelled.exitCode).toBeUndefined();
		expect(cancelled.cancelled).toBe(true);
		expect(cancelled.output).toContain("cancelled output");
		expect(cancelled.output).not.toContain("timed out");
	});

	it("aggregates display outputs in order", async () => {
		const outputs: EvalDisplayOutput[] = [
			{ type: "view", text: "{'foo': 'bar'}", view: { kind: "json", value: { foo: "bar" } } },
			{ type: "image", data: "abc", mimeType: "image/png" },
		];
		const result = await runCell({}, async options => {
			for (const output of outputs) await options?.onDisplay?.(output);
		});
		expect(result.exitCode).toBe(0);
		expect(result.displayOutputs).toEqual(outputs);
	});

	it("truncates large output, tracks totals, and stores the full output artifact", async () => {
		// Many short lines overflow the output window (over-wide lines are column-capped instead).
		const lines = Array.from(
			{ length: Math.ceil((DEFAULT_MAX_BYTES * 1.5) / 100) },
			(_, i) => `line${i}: ${"x".repeat(85)}`,
		);
		const largeOutput = `${lines.join("\n")}\nTAIL\n`;
		using tempDir = TempDir.createSync("python-executor-artifacts-");
		const artifactPath = path.join(tempDir.path(), "0.python.txt");

		const result = await runCell({}, largeOutput, { allocateArtifact: spillTo(artifactPath, "0") });

		expect(result.truncated).toBe(true);
		expect(result.totalBytes).toBeGreaterThan(result.outputBytes);
		expect(result.output.length).toBeLessThan(largeOutput.length);
		expect(result.artifactId).toBe("0");
		expect(result.output).toContain("TAIL");
		expect(await Bun.file(artifactPath).text()).toBe(largeOutput);
	});

	it("returns output above the process limit intact when below the session limit", async () => {
		const output = `${Array.from({ length: 1_000 }, (_, i) => `row ${i}: ${"a".repeat(60)}`).join("\n")}\n`;
		const expectedBytes = Buffer.byteLength(output, "utf-8");
		const allocateArtifact = vi.fn(async () => ({ id: "0", path: "/unused" }));

		const result = await runCell({}, output, {
			settings: Settings.isolated({ "tools.artifactSpillThreshold": 100 }),
			allocateArtifact,
		});

		expect(result.truncated).toBe(false);
		expect(result.artifactId).toBeUndefined();
		expect(allocateArtifact).not.toHaveBeenCalled();
		expect(result.output).toBe(output);
		expect(result.totalBytes).toBe(expectedBytes);
		expect(result.outputBytes).toBe(expectedBytes);
	});

	it("truncates output below the process limit when above a lowered session limit and saves a full log", async () => {
		const output = `${Array.from({ length: 450 }, (_, i) => `row ${i}: ${"a".repeat(60)}`).join("\n")}\n`;
		using tempDir = TempDir.createSync("python-executor-session-limit-");
		const artifactPath = path.join(tempDir.path(), "0.python.txt");

		const result = await runCell({}, output, {
			settings: Settings.isolated({ "tools.artifactSpillThreshold": 10 }),
			allocateArtifact: spillTo(artifactPath, "0"),
		});

		expect(result.truncated).toBe(true);
		expect(result.output.length).toBeLessThan(output.length);
		expect(result.outputBytes).toBeLessThan(result.totalBytes);
		expect(result.artifactId).toBe("0");
		const notice = formatOutputNotice(outputMeta().truncationFromSummary(result, { direction: "tail" }).get());
		expect(notice).toContain("(10.0KB limit)");
		expect(notice).toContain("Read local://0.log for full output");
		expect(await Bun.file(artifactPath).text()).toBe(output);
	});
});
