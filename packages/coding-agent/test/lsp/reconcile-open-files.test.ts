import { describe, expect, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	beginPendingDiskWrite,
	endPendingDiskWrite,
	reconcileOpenFilesFromDisk,
	refreshFile,
} from "@oh-my-pi/pi-coding-agent/lsp/client";
import type { LspClient } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import { rejectionOf } from "../helpers/rejection";

/** Minimal client double: open files, a diagnostics map, and a frame sink. */
function fakeClient(openFiles: Map<string, { version: number; languageId: string; lastUsedAt?: number }>): {
	client: LspClient;
	frames: string[];
} {
	const frames: string[] = [];
	const sink = {
		write(data: string | Uint8Array) {
			frames.push(typeof data === "string" ? data : new TextDecoder().decode(data));
			return data.length;
		},
		flush() {},
	};
	const client = {
		name: "fake",
		lastActivity: 0,
		writeQueue: Promise.resolve(),
		proc: { stdin: sink },
		openFiles: new Map(openFiles),
		diagnostics: new Map(),
		publishedDiagnostics: new Map(),
		pulledDiagnostics: new Map(),
	} as unknown as LspClient;
	return { client, frames };
}

type OpenFile = { version: number; languageId: string; lastUsedAt?: number };

/** A temp dir holding `name` (written with `text` unless undefined), open in a fake client; dispose with `using`. */
async function openFile(name: string, text: string | undefined, info: Partial<OpenFile> = {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reconcile-open-"));
	const file = path.join(dir, name);
	if (text !== undefined) await fs.writeFile(file, text);
	const uri = fileToUri(file);
	const languageId = name.endsWith(".py") ? "python" : "typescript";
	const { client, frames } = fakeClient(new Map([[uri, { version: 1, languageId, ...info }]]));
	return {
		file,
		uri,
		client,
		frames,
		count: (method: string) => frames.filter(frame => frame.includes(method) && frame.includes(uri)).length,
		[Symbol.dispose]: () => fsSync.rmSync(dir, { recursive: true, force: true }),
	};
}

describe("reconcileOpenFilesFromDisk", () => {
	test("re-syncs an open document whose disk text changed, then stays quiet once in sync", async () => {
		// Edited outside OMP: a project-wide rename would compute ranges against the server's stale overlay (#15772).
		using f = await openFile("b.ts", "const respond = 1;\n", { lastUsedAt: 0 });
		expect(await reconcileOpenFilesFromDisk(f.client)).toBe(1);
		const didChange = f.frames.filter(frame => frame.includes("didChange"));
		expect(didChange).toHaveLength(1);
		expect(didChange[0]).toContain("const respond = 1;");
		// A sweep is not a use: the document still closes once idle.
		expect(f.client.openFiles.get(f.uri)?.lastUsedAt).toBe(0);
		const sent = f.frames.length;
		expect(await reconcileOpenFilesFromDisk(f.client)).toBe(0);
		expect(f.frames).toHaveLength(sent);
	});

	test("re-syncs an unchanged file when the server's text diverged from it since the last sync", async () => {
		using f = await openFile("c.ts", "export const y = 2;\n");
		expect(await reconcileOpenFilesFromDisk(f.client)).toBe(1);
		// An OMP change synced other text to the server; the file on disk did not change.
		const info = f.client.openFiles.get(f.uri);
		if (!info) throw new Error("Expected the document to stay open");
		info.syncedHash = 0;
		expect(await reconcileOpenFilesFromDisk(f.client)).toBe(1);
		expect(f.count("didChange")).toBe(2);
	});

	test("closes an open document deleted outside OMP", async () => {
		using f = await openFile("consumer.py", undefined);
		expect(await reconcileOpenFilesFromDisk(f.client)).toBe(0);
		expect(f.count("textDocument/didClose")).toBe(1);
		expect(f.client.openFiles.has(f.uri)).toBe(false);
	});

	test("throws on an open document that is no longer readable unless told to close it", async () => {
		// A branch switch replaced the open file with a directory.
		using f = await openFile("consumer.py", undefined);
		await fs.mkdir(f.file);
		expect(await rejectionOf(reconcileOpenFilesFromDisk(f.client))).toBeInstanceOf(Error);
		expect(f.client.openFiles.has(f.uri)).toBe(true);
		expect(await reconcileOpenFilesFromDisk(f.client, undefined, undefined, "close")).toBe(0);
		expect(f.count("textDocument/didClose")).toBe(1);
		expect(f.client.openFiles.has(f.uri)).toBe(false);
	});
});

describe("refreshFile", () => {
	test("keeps a missing document open while an OMP write to it is pending", async () => {
		// A new file's overlay is synced before the write commits it, so ENOENT means "not written yet".
		using f = await openFile("new.ts", undefined);
		beginPendingDiskWrite(f.file);
		try {
			await refreshFile(f.client, f.file);
			expect(f.frames).toEqual([]);
			expect(f.client.openFiles.has(f.uri)).toBe(true);
		} finally {
			endPendingDiskWrite(f.file);
		}
	});
});
