import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import { disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { stripOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { toolText } from "../helpers/tool-text";

import { cfgToolsOutputMaxColumns } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { evalResult, toolSession } from "../helpers/ucodingagen7";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function makeSession(settings = Settings.isolated()): ToolSession {
	return toolSession("/tmp/eval-test", { settings });
}

describe("EvalTool live stdout streaming", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("populates the running cell's output with streamed chunks before the cell returns", async () => {
		const updates: EvalToolDetails[] = [];
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			options.onChunk?.("tick 1\n");
			return evalResult("tick 1\ntick 2\n");
		});

		const tool = new EvalTool(makeSession());
		const result = await tool.execute(
			"call-stream",
			{ language: "js", code: "for (let i = 0; i < 2; i++) print('tick ' + i)" },
			undefined,
			update => {
				if (update.details) updates.push(update.details as EvalToolDetails);
			},
		);

		const liveRunning = updates.find(
			d => d.cells?.[0]?.status === "running" && (d.cells?.[0]?.output ?? "").includes("tick 1"),
		);
		expect(liveRunning).toBeDefined();
		expect(liveRunning?.cells?.[0]?.output).not.toContain("tick 2");

		const text = result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("tick 1");
		expect(text).toContain("tick 2");
		expect(result.details?.cells?.[0]?.status).toBe("complete");
		expect(result.details?.cells?.[0]?.output).toContain("tick 2");
	});

	it("preserves the column-cap notice after rebuilding the final eval summary", async () => {
		const settings = Settings.isolated();
		cfgToolsOutputMaxColumns.set(settings, 8);
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
			const output = "x".repeat(50);
			options.onChunk?.(output);
			return evalResult(output);
		});

		const result = await new EvalTool(makeSession(settings)).execute(
			"call-column-cap",
			{ language: "js", code: "print('x'.repeat(50))" },
			undefined,
			undefined,
		);

		expect(result.details?.meta?.truncation).toBeUndefined();
		expect(formatOutputNotice(result.details?.meta)).toContain("Some lines truncated to 8 bytes");
	});

	it.each([{ isError: false }, { isError: true }])(
		"preserves middle-elision metadata and footer ranges when eval output overflows (isError=$isError)",
		async ({ isError }) => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-middle-elision-"));
			const sessionManager = SessionManager.inMemory(dir);
			const ownerId = `eval-middle-elision-${crypto.randomUUID()}`;
			try {
				const settings = Settings.isolated();
				const session = toolSession(dir, { settings, getEvalKernelOwnerId: () => ownerId });
				let nextId = 1;
				session.allocateOutputArtifact = async () => {
					const id = String(nextId++);
					return { path: path.join(dir, `${id}.log`), id };
				};
				const code = [
					`for (let i = 1; i <= 1500; i++) console.log(String(i).padStart(4, "0") + ":" + "a".repeat(54));`,
					isError ? `throw new Error("boom");` : "",
				].join("\n");
				const tool = wrapToolWithMetaNotice(new EvalTool(session));
				const context = { sessionManager, settings } as unknown as AgentToolContext;
				const result = await tool.execute("call-middle", { language: "js", code }, undefined, undefined, context);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				const truncation = result.details?.meta?.truncation;

				expect(Boolean(result.isError)).toBe(isError);
				expect(truncation?.direction).toBe("middle");
				expect(truncation?.truncatedBy).toBe("middle");
				expect(truncation?.elidedBytes).toBeGreaterThan(0);
				expect(truncation?.elidedLines).toBeGreaterThan(0);
				const head = truncation?.headRange;
				const tail = truncation?.tailRange;
				expect(head?.start).toBe(1);
				expect(tail?.end).toBe(truncation?.totalLines);
				expect(head!.end + truncation!.elidedLines! + (tail!.end - tail!.start + 1)).toBe(truncation!.totalLines);
				expect(text).toContain(
					`Showing lines ${head!.start}-${head!.end} and ${tail!.start}-${tail!.end} of ${truncation!.totalLines}; ${truncation!.elidedLines} middle lines`,
				);
				expect(text).not.toContain("limit). Read local://");
			} finally {
				await disposeVmContextsByOwner(ownerId);
				await sessionManager.close();
				await removeWithRetries(dir);
			}
		},
	);

	it.each([
		{ scenario: "without window truncation", bytes: 50, respilled: false, cancelled: false },
		{ scenario: "when the wrapper caps the preview", bytes: 2 * 1024, respilled: true, cancelled: false },
		{ scenario: "when the cell was cancelled", bytes: 50, respilled: false, cancelled: true },
	])(
		"reports capture failure $scenario without changing the cell outcome",
		async ({ bytes, respilled, cancelled }) => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eval-artifact-failure-"));
			const sessionManager = SessionManager.inMemory(dir);
			try {
				const settings = Settings.isolated({
					"tools.outputMaxColumns": 8,
					"tools.artifactSpillThreshold": 1,
					"tools.artifactTailBytes": 1,
					"tools.artifactHeadBytes": 0,
				});
				const session = makeSession(settings);
				session.allocateOutputArtifact = async () => ({ path: dir, id: "failed-stream" });
				const saveArtifact = vi.spyOn(sessionManager, "saveArtifact");
				const output = "x".repeat(bytes);
				vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation(async (_code, options) => {
					options.onChunk(output);
					return evalResult(output, { exitCode: cancelled ? undefined : 0, cancelled });
				});
				const tool = wrapToolWithMetaNotice(new EvalTool(session));
				const context = { sessionManager, settings } as unknown as AgentToolContext;
				const result = await tool.execute(
					"capture-failure",
					{ language: "js", code: "print('output')" },
					undefined,
					undefined,
					context,
				);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				const body = stripOutputNotice(text, result.details?.meta);

				expect(Boolean(result.isError)).toBe(cancelled);
				expect(result.details?.cells?.[0]?.status).toBe(cancelled ? "error" : "complete");
				expect(result.details?.cells?.[0]?.exitCode).toBe(cancelled ? undefined : 0);
				expect(text).toContain("not saved completely");
				expect(text).not.toMatch(/local:\/\/\d+\.log/);
				expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024);
				expect(Boolean(result.details?.meta?.truncation)).toBe(respilled);
				expect(saveArtifact).not.toHaveBeenCalled();

				const rendered = toolText({
					name: "eval",
					args: { language: "js", code: "print('output')" },
					result,
					width: 160,
				});
				expect(rendered).toContain("not saved completely");
				expect(rendered).not.toMatch(/local:\/\/\d+\.log/);
			} finally {
				await sessionManager.close();
				await removeWithRetries(dir);
			}
		},
	);
});
