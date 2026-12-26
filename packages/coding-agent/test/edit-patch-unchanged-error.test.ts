import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import * as lsp from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LinterClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import * as fileWriteFallback from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

function createFormatter(
	fileTypes: string[],
	format: (filePath: string, content: string) => Promise<string>,
): ServerConfig {
	return {
		command: "test-formatter",
		fileTypes,
		rootMarkers: [],
		createClient: () =>
			({
				format,
				lint: async () => [],
			}) satisfies LinterClient,
	};
}

let tempDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-patch-unchanged-"));
	await Settings.init({ inMemory: true, cwd: tempDir });
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

function patchTool(format = false) {
	return new EditTool(
		toolSession(tempDir, {
			enableLsp: format,
			settings: Settings.isolated({
				"edit.mode": "patch",
				"lsp.formatOnWrite": format,
				"lsp.diagnosticsOnEdit": false,
			}),
		}),
		"patch",
	);
}

function stubFormatter(ext: string, format: (name: string, text: string) => Promise<string>): void {
	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["formatter", createFormatter([ext], format)]]);
	vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
}

describe("EditTool patch post-write verification", () => {
	test("returns the caller-facing path when a reported write leaves disk unchanged", async () => {
		const relPath = "deep/nested/foo.txt";
		await fs.mkdir(path.join(tempDir, "deep", "nested"), { recursive: true });
		await fs.writeFile(path.join(tempDir, relPath), "a\n");

		vi.spyOn(lsp, "writethroughNoop").mockImplementation(async () => ({ finalContent: "" }));
		const result = await patchTool().execute("unchanged", {
			path: relPath,
			edits: [{ op: "update", diff: "@@\n-a\n+b" }],
		});
		const text = resultText(result);

		expect(result.isError).toBe(true);
		expect(text).toContain(`edit appeared successful but file content did not change on disk: ${relPath}`);
		expect(text).not.toContain(tempDir);
		expect(await Bun.file(path.join(tempDir, relPath)).text()).toBe("a\n");
	});

	test.each([false, true])("accepts formatting back to the original text (LSP timeout=%s)", async expires => {
		const relPath = "example.py";
		const original = "def run():\n    pass\n";
		const file = Bun.file(path.join(tempDir, relPath));
		await file.write(original);
		stubFormatter("py", async () => original);
		if (expires) {
			const budget = new AbortController();
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => (ms === 5_000 ? budget.signal : realTimeout(ms)));
			vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockImplementation(async (_cwd, _changes, signal) => {
				if (signal) {
					budget.abort();
					signal.throwIfAborted();
				}
			});
		}
		const result = await patchTool(true).execute("formatted", {
			path: relPath,
			edits: [{ op: "update", diff: "@@\n def run():\n+    print('running')\n     pass" }],
		});
		expect(result.isError).not.toBe(true);
		expect(await file.text()).toBe(original);
		expect(result.details?.newText).toBe(original);
		const diagnostics = result.details?.diagnostics;
		expect(diagnostics?.messages).toContainEqual(expect.stringContaining("reformatted on write"));
		if (expires) {
			expect(diagnostics?.server).toBe("patch");
			expect(diagnostics?.formatter).toBeUndefined();
		} else {
			expect(diagnostics?.formatter).toBe(lsp.FileFormatResult.FORMATTED);
		}
	});

	test("scopes formatter outcomes per file when flushing an LSP batch", async () => {
		const paths = ["a.ts", "b.ts", "c.ts"];
		const files = paths.map(name => Bun.file(path.join(tempDir, name)));
		const source = "export const value = 1;";
		await Promise.all(files.map(file => file.write(`${source}\n`)));
		stubFormatter("ts", async (_filePath, content) => content.replace(/  +/g, " "));
		const realWrite = fileWriteFallback.writeFileWithFallback;
		vi.spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (dst, content, file) => {
			if (dst !== path.join(tempDir, "b.ts")) await realWrite(dst, content, file);
		});
		const tool = patchTool(true);
		const toolCalls = ["first", "second"].map(id => ({ id, name: "edit" }));
		const update = (batchId: string, index: number, filename: string, before: string, after: string) =>
			tool.execute(
				toolCalls[index].id,
				{ path: filename, edits: [{ op: "update", diff: `@@\n-${before}\n+${after}` }] },
				undefined,
				undefined,
				{ toolCall: { batchId, index, total: 2, toolCalls } } as AgentToolContext,
			);
		const modified = "export const value = 2;";
		const first = await update("edit-batch-lost", 0, "a.ts", source, "export const value =  2;");
		const lost = await update("edit-batch-lost", 1, "b.ts", source, modified);
		expect(first.isError).not.toBe(true);
		expect(lost.isError).toBe(true);
		expect(resultText(lost)).toContain("edit appeared successful but file content did not change on disk: b.ts");
		expect(await Promise.all(files.slice(0, 2).map(file => file.text()))).toEqual([`${modified}\n`, `${source}\n`]);

		await update("edit-batch-ok", 0, "a.ts", modified, "export const value = 3;");
		const restored = await update("edit-batch-ok", 1, "c.ts", source, "export const value =  1;");
		expect(restored.isError).not.toBe(true);
		expect(await files[2].text()).toBe(`${source}\n`);
		expect(restored.details?.newText).toBe(`${source}\n`);
	});
});
