import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";

/** `lsp` settings turn LSP on for the session; without them its writes bypass LSP. */
function createSession(cwd: string, lsp?: Record<string, unknown>): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated(lsp),
		enableLsp: lsp !== undefined,
	};
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
	return result.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map(b => b.text)
		.join("\n");
}

describe("write tool shebang chmod", () => {
	const notice = "[Notice: Made executable via chmod +x]";
	const script = "#!/bin/sh\necho hi\n";
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});
	afterEach(() => vi.restoreAllMocks());

	async function write(path: string, cwd: string, content: string, lsp?: Record<string, unknown>) {
		const result = await new WriteTool(createSession(cwd, lsp)).execute("write", { path, content });
		return { madeExecutable: result.details?.madeExecutable, text: resultText(result) };
	}

	it.each([
		["ordinary write", undefined],
		["LSP without a server", {}],
		["LSP without format or diagnostics", { "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": false }],
	] as const)("adds executable bits for a shebang on %s", async (_name, lsp) => {
		if (lsp) {
			vi.spyOn(lspConfig, "loadConfigAsync").mockResolvedValue({ servers: {}, idleTimeoutMs: undefined });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);
		}
		await using dir = await TempDir.create("@omp-write-shebang-");
		const file = dir.join("run.sh");
		const result = await write(file, dir.path(), script, lsp);
		if (process.platform === "win32") {
			expect(result.madeExecutable).toBeUndefined();
			expect(result.text).not.toContain(notice);
		} else {
			expect((await fs.stat(file)).mode & 0o111).toBe(0o111);
			expect(result.madeExecutable).toBe(true);
			expect(result.text).toContain(notice);
		}
	});

	it("does not chmod a plain file", async () => {
		await using dir = await TempDir.create("@omp-write-shebang-");
		const file = dir.join("data.txt");
		expect((await write(file, dir.path(), "plain text\n")).madeExecutable).toBeUndefined();
		expect((await fs.stat(file)).mode & 0o111).toBe(0);
	});

	const posix = it.skipIf(process.platform === "win32");
	posix.each([
		["Rust inner attribute", "lib.rs", "#![allow(dead_code)]\nfn main() {}\n", 0o644],
		["already executable script", "run.sh", script, 0o755],
	] as const)("keeps the existing mode for a %s without a chmod notice", async (_name, basename, content, mode) => {
		await using dir = await TempDir.create("@omp-write-shebang-");
		const file = dir.join(basename);
		await Bun.write(file, "old\n");
		await fs.chmod(file, mode);
		const result = await write(file, dir.path(), content);
		expect((await fs.stat(file)).mode & 0o777).toBe(mode);
		expect(result.madeExecutable).toBeUndefined();
		expect(result.text).not.toContain(notice);
	});
});
