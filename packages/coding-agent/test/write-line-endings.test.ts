import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { rejectionOf } from "./helpers/rejection";

import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

describe("write tool keeps the replaced file's line endings and BOM", () => {
	let temp: TempDir;
	let tmpDir: string;
	beforeAll(() => Settings.init({ inMemory: true }));
	beforeEach(() => {
		temp = TempDir.createSync("write-line-endings-");
		tmpDir = temp.path();
	});
	afterEach(() => temp.remove());
	const write = (filePath: string, content: string, ...rest: [AbortSignal?, undefined?, AgentToolContext?]) =>
		new WriteTool(fileToolSession(tmpDir)).execute("write", { path: filePath, content }, ...rest);

	it.each([
		["CRLF", "a\r\nb\r\n", "x\ny\n", "x\r\ny\r\n"],
		["UTF-8 BOM", "\uFEFFa\nb\n", "x\ny\n", "\uFEFFx\ny\n"],
		["CRLF", "a\r\nb\nc\n", "x\ny\n", "x\r\ny\r\n"],
	])("keeps %s when replacing a file", async (label, original, content, expected) => {
		const file = path.join(tmpDir, "text.txt");
		await Bun.write(file, original);
		const result = await write(file, content);
		expect(await fs.readFile(file, "utf8")).toBe(expected);
		expect(textOutput(result)).toContain(`Successfully wrote ${Buffer.byteLength(expected)} bytes to text.txt`);
		expect(textOutput(result)).toContain(label);
	});

	it("keeps both CRLF and the BOM, and the returned tag edits the file", async () => {
		const filePath = path.join(tmpDir, "Program.cs");
		await fs.writeFile(filePath, "\uFEFFclass A {}\r\n");
		const session = fileToolSession(tmpDir, { settings: Settings.isolated({ "edit.mode": "hashline" }) });

		const writeResult = await new WriteTool(session).execute("call-1", {
			path: filePath,
			content: "class A {}\nclass B {}\n",
		});
		expect(await fs.readFile(filePath, "utf8")).toBe("\uFEFFclass A {}\r\nclass B {}\r\n");
		expect(textOutput(writeResult)).toContain("Note: kept the replaced file's CRLF line endings and UTF-8 BOM.");

		const headerLine = textOutput(writeResult).split("\n")[0] ?? "";
		await new EditTool(session, "hashline").execute("call-2", {
			input: `${headerLine}\nPUT 2.=2:\n+class C {}\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe("\uFEFFclass A {}\r\nclass C {}\r\n");
	});

	it.each<[string, string | Uint8Array | undefined, string]>([
		["new file", undefined, "a\nb\n"],
		["LF file", "a\nb\n", "x\ny\n"],
		["new CRLF content", "a\nb\n", "x\r\ny\r\n"],
		["new mixed content", "a\r\nb\r\n", "x\ny\r\n"],
		["LF-first mixed file", "a\nb\r\nc\r\n", "x\ny\n"],
		[
			"binary file with a CRLF pair",
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
			"text\n",
		],
	])("writes content verbatim for a %s", async (_label, original, content) => {
		const file = path.join(tmpDir, "text.txt");
		if (original !== undefined) await Bun.write(file, original);
		const result = await write(file, content);
		expect(await fs.readFile(file, "utf8")).toBe(content);
		expect(textOutput(result)).not.toContain("Note: kept");
	});

	it("refuses to empty a BOM file and keeps its BOM", async () => {
		const file = path.join(tmpDir, "empty.txt");
		await Bun.write(file, "\uFEFFold\r\n");
		await expect(write(file, "")).rejects.toThrow(/Refusing to overwrite/);
		expect(await fs.readFile(file, "utf8")).toBe("\uFEFFold\r\n");
	});

	it("finds the first line break past the binary sniff window", async () => {
		// 8190 puts the CRLF inside the 8 KiB window, 8191 splits it across the edge, 9000 is past it.
		for (const firstLineLength of [8190, 8191, 9000]) {
			const filePath = path.join(tmpDir, `long-${firstLineLength}.txt`);
			await fs.writeFile(filePath, `${"a".repeat(firstLineLength)}\r\nold\r\n`);
			await write(filePath, "new\ntext\n");
			expect(await fs.readFile(filePath, "latin1")).toBe("new\r\ntext\r\n");
		}
	});

	it("names nothing for a write that a later call in the same batch will format", async () => {
		const filePath = path.join(tmpDir, "batched.bat");
		await fs.writeFile(filePath, "@echo off\r\n");
		const toolCalls = [
			{ id: "write", name: "write" },
			{ id: "call-2", name: "edit" },
		];
		const context = {
			toolCall: { batchId: "batch-1", index: 0, total: 2, toolCalls },
		} as unknown as AgentToolContext;
		const result = await write(filePath, "@echo on\n", undefined, undefined, context);

		expect(await fs.readFile(filePath, "latin1")).toBe("@echo on\r\n");
		expect(textOutput(result)).not.toContain("Note: kept");
	});

	it("sends an ACP editor the content as given, since its save applies the buffer's own convention", async () => {
		const filePath = path.join(tmpDir, "Editor.cs");
		await fs.writeFile(filePath, "\uFEFFclass A {}\r\n");
		const sent: string[] = [];
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true, writeTextFile: true },
			readTextFile: async () => "class A {}\r\n",
			writeTextFile: async ({ path: target, content }) => {
				sent.push(content);
				await Bun.write(target, content);
			},
		};

		const result = await new WriteTool(fileToolSession(tmpDir, { getClientBridge: () => bridge })).execute("call-1", {
			path: filePath,
			content: "class B {}\n",
		});

		expect(sent).toEqual(["class B {}\n"]);
		expect(textOutput(result)).toContain("Successfully wrote 11 bytes to Editor.cs");
		expect(textOutput(result)).not.toContain("Note: kept");
	});

	it("does not write once the call is cancelled during a long first-line scan", async () => {
		const filePath = path.join(tmpDir, "one-line.txt");
		const original = `${"a".repeat(200_000)}\r\n`;
		await fs.writeFile(filePath, original);
		const controller = new AbortController();
		// `untilAborted` rejects at once and lets the work run on; it removes its abort listener when
		// that work settles, which is the point to check the file.
		const settled = Promise.withResolvers<void>();
		const signal = controller.signal;
		const removeListener = signal.removeEventListener.bind(signal);
		signal.removeEventListener = (...args: Parameters<AbortSignal["removeEventListener"]>) => {
			removeListener(...args);
			settled.resolve();
		};
		// Cancel when the scan reads past the 8 KiB sniff window.
		const realFile = Bun.file;
		const fileSpy = spyOn(Bun, "file").mockImplementation(((target: string, options?: BlobPropertyBag) => {
			const file = realFile(target, options);
			if (target !== filePath) return file;
			return new Proxy(file, {
				get(base, key) {
					if (key === "slice") {
						return (start?: number, end?: number) => {
							if ((start ?? 0) > 0) controller.abort();
							return base.slice(start, end);
						};
					}
					const value = Reflect.get(base, key, base);
					return typeof value === "function" ? value.bind(base) : value;
				},
			});
		}) as typeof Bun.file);

		try {
			await rejectionOf(write(filePath, "replaced\n", signal));
			await settled.promise;
		} finally {
			fileSpy.mockRestore();
		}
		expect(await fs.readFile(filePath, "latin1")).toBe(original);
	});
});
