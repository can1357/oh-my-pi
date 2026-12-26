import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool, SNAPSHOT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/read";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

function createSession(cwd: string, bridge?: ClientBridge, settings?: Settings): ToolSession {
	return fileToolSession(cwd, {
		settings:
			settings ??
			Settings.isolated({
				"edit.mode": "hashline",
				"read.defaultLimit": 300,
				"read.summarize.enabled": false,
			}),
		getClientBridge: bridge ? () => bridge : undefined,
	});
}

function makeNumberedContent(lines: number): string {
	return Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n");
}
/** The selector a result's cut notice tells the model to retry, exactly as emitted. */
function emittedContinuation(text: string): string {
	const match = /Use (\S+) to continue/.exec(text);
	expect(match?.[1]).toBeDefined();
	return match![1]!;
}

describe("read tool multi-range selector", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-multi-range-test-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	async function readFile(name: string, source: string, range: string) {
		await Bun.write(path.join(tmpDir, name), source);
		return textOutput(await new ReadTool(createSession(tmpDir)).execute("read", { path: `${name}:${range}` }));
	}

	/** A typed tool context over a real in-memory SessionManager, sharing one Settings with the reader session. */
	async function spillHarness(settings: Settings) {
		const manager = SessionManager.inMemory(tmpDir);
		const context: AgentToolContext = {
			sessionManager: manager,
			settings,
			modelRegistry: new ModelRegistry(await AuthStorage.create(":memory:"), path.join(tmpDir, "models.yml")),
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const artifactText = async (result: { details?: { meta?: { truncation?: { artifactId?: string } } } }) => {
			const id = result.details?.meta?.truncation?.artifactId;
			expect(id).toBeDefined();
			const artifactPath = await manager.getArtifactPath(id!);
			expect(artifactPath).not.toBeNull();
			return await Bun.file(artifactPath!).text();
		};
		const cleanup = async () => {
			await manager.close();
			await fs.rm(path.join(os.tmpdir(), "omp-local", manager.getSessionId()), { recursive: true, force: true });
		};
		return { context, artifactText, cleanup };
	}

	function spillSettings(): Settings {
		return Settings.isolated({
			"edit.mode": "hashline",
			"read.defaultLimit": 300,
			"read.summarize.enabled": false,
			"tools.artifactSpillThreshold": 1,
			"tools.artifactHeadBytes": 1,
			"tools.artifactTailBytes": 1,
		});
	}

	/**
	 * Follow an emitted continuation selector as the model would: a bare `:raw:` names the file the call read.
	 * The follow runs at the default spill threshold, since the 1 KiB threshold forced above would
	 * page the follow itself at 1 KiB instead of returning the recovered lines in one read.
	 */
	async function followContinuation(selector: string, fileName: string): Promise<string> {
		const target = selector.startsWith(":") ? `${fileName}${selector}` : selector;
		const session = createSession(
			tmpDir,
			undefined,
			Settings.isolated({
				"edit.mode": "hashline",
				"read.defaultLimit": 300,
				"read.summarize.enabled": false,
			}),
		);
		return textOutput(await new ReadTool(session).execute("read", { path: target }));
	}

	it.each(["-", ".."])("elides the gap with the %s range syntax", async separator => {
		const text = await readFile("src/numbered.txt", makeNumberedContent(22), `3${separator}5,20${separator}22`);
		expect(text.split("\n")[0]).toMatch(/^\[src\/numbered\.txt#[0-9A-F]{4}\]$/);
		for (const n of [3, 4, 5, 20, 21, 22]) expect(text).toContain(`${n}:line ${n}`);
		expect(text).not.toContain("10:line 10");
		expect(text).toContain("…");
	});

	it.each(["1-1", "7-7"])("includes the matching bracket outside %s", async range => {
		const source = [
			"function outer() {",
			"  const one = 1;",
			"  const two = 2;",
			"  const three = 3;",
			"  const four = 4;",
			"  return one + two + three + four;",
			"}",
			"after();",
		].join("\n");
		const text = await readFile("brackets.ts", source, range);
		expect(text).toMatch(/function outer\(\) \{[^]*\n7:\}/);
		expect(text).toContain("…");
		expect(text).not.toContain("const four");
		if (range === "1-1") expect(text).not.toContain("return one + two");
		else expect(text).not.toContain("const one");
	});

	it("finds a Python block end without closing punctuation", async () => {
		const statements = Array.from({ length: 7 }, (_, i) => `    print(${i})`);
		const source = ["def greet(name):", ...statements, "    return name", "trailing = 1"].join("\n");
		const text = await readFile("module.py", source, "1-1");
		expect(text).toContain("def greet(name):");
		expect(text).toContain("…");
		expect(text).toContain("9:    return name");
		expect(text).not.toContain("trailing = 1");
	});

	it("merges overlapping ranges even when specified in reverse order", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(20), "6-9,3-7");
		expect(text).toContain([3, 4, 5, 6, 7, 8, 9].map(n => `${n}:line ${n}`).join("\n"));
		expect(text).not.toContain("…");
	});

	it("sorts separate ranges in ascending order", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(32), "30-32,5-7");
		expect(text).toMatch(/5:line 5[^]*30:line 30/);
	});

	it("reports an out-of-bounds range while returning a valid one", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(10), "3-5,999-1000");
		expect(text).toContain("3:line 3");
		expect(text).toContain("5:line 5");
		expect(text).toContain("Range 999-1000 is beyond end of file (10 lines total); skipped");
	});

	it("reports the continuation for only the open range that hits the line limit", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(700), "1-5,151-");
		expect(text).toContain("5:line 5");
		expect(text).toContain("450:line 450");
		expect(text).not.toContain("451:line 451");
		expect(text.match(/^\[Range .*$/gm)).toEqual([
			"[Range 151- stopped before line 451 at the 300-line limit (700 lines total). Use :451- to continue]",
		]);
	});

	it.each([449, 450])("does not report a line limit when the open range reaches line %i at EOF", async last => {
		const text = await readFile("numbered.txt", makeNumberedContent(last), "1-5,151-");
		expect(text).toContain(`${last}:line ${last}`);
		expect(text).not.toContain("to continue");
	});

	it.each([3300, 3001])("continues a bounded range only when needed, with requested end %i", async end => {
		const cwd = await fs.realpath(tmpDir);
		await Bun.write(path.join(cwd, "artifacts", "local", "0.log"), makeNumberedContent(3600));
		const result = await new ReadTool(createSession(cwd)).execute("read", {
			path: `local://0.log:2-${end},3500-3501`,
		});
		const text = textOutput(result);
		expect(text).toContain("3001:line 3001");
		expect(text).not.toContain("3002:line 3002");
		expect(text).toContain("3501:line 3501");
		if (end === 3300) {
			expect(text).toContain(
				"[Range 2-3300 stopped before line 3002 at the 3000-line limit (3600 lines total). Use local://0.log:3002-3300 to continue]",
			);
		} else {
			expect(text).not.toContain("to continue");
		}
	});

	it("suggests a raw continuation that covers the gap when a spilled read hits the line limit", async () => {
		const lines = Array.from({ length: 3200 }, (_, i) => `line ${i + 1}`.padEnd(80, " "));
		await Bun.write(path.join(tmpDir, "example.txt"), lines.join("\n"));
		const settings = spillSettings();
		const session = createSession(tmpDir, undefined, settings);
		const { context, artifactText, cleanup } = await spillHarness(settings);
		try {
			const tool = wrapToolWithMetaNotice(new ReadTool(session));
			const result = await tool.execute(
				"read",
				{ path: "example.txt:raw:1-3100,3151-3200" },
				undefined,
				undefined,
				context,
			);
			const text = textOutput(result);
			// The saved artifact is the collected ranges byte-for-byte, with no notice row baked in.
			expect(await artifactText(result)).toBe(`${lines.slice(0, 3000).join("\n")}\n${lines.slice(3150).join("\n")}`);
			// Following the emitted selector recovers exactly the lines the cap omitted.
			expect(await followContinuation(emittedContinuation(text), "example.txt")).toBe(
				`${lines.slice(3000, 3100).join("\n")}\n`,
			);
		} finally {
			await cleanup();
		}
	});

	it("suggests a raw continuation that covers the gap when a spilled read hits the byte budget", async () => {
		const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`.padEnd(2000, " "));
		await Bun.write(path.join(tmpDir, "wide.txt"), lines.join("\n"));
		const settings = spillSettings();
		const session = createSession(tmpDir, undefined, settings);
		const { context, artifactText, cleanup } = await spillHarness(settings);
		try {
			const tool = wrapToolWithMetaNotice(new ReadTool(session));
			const result = await tool.execute(
				"read",
				{ path: "wide.txt:raw:1-100,295-300" },
				undefined,
				undefined,
				context,
			);
			const text = textOutput(result);
			expect(await artifactText(result)).toBe(
				`${lines.slice(0, 25).join("\n")}\n${lines.slice(294, 300).join("\n")}`,
			);
			// The continuation re-reads at the same byte budget, so it recovers its first 25 lines exactly.
			expect(await followContinuation(emittedContinuation(text), "wide.txt")).toBe(
				`${lines.slice(25, 50).join("\n")}\n`,
			);
		} finally {
			await cleanup();
		}
	});

	it("keeps an unspilled closed raw multi-range read verbatim when it hits the line limit", async () => {
		const lines = Array.from({ length: 3200 }, (_, i) => `line ${i + 1}`);
		await Bun.write(path.join(tmpDir, "short.txt"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"edit.mode": "hashline",
			"read.defaultLimit": 300,
			"read.summarize.enabled": false,
		});
		const session = createSession(tmpDir, undefined, settings);
		const { context, cleanup } = await spillHarness(settings);
		try {
			const tool = wrapToolWithMetaNotice(new ReadTool(session));
			const result = await tool.execute(
				"read",
				{ path: "short.txt:raw:1-3100,3151-3200" },
				undefined,
				undefined,
				context,
			);
			// No spill changed the payload, so no footer rides the selected bytes.
			expect(textOutput(result)).toBe(`${lines.slice(0, 3000).join("\n")}\n${lines.slice(3150).join("\n")}\n`);
		} finally {
			await cleanup();
		}
	});

	it("names a byte-capped single-line read for an oversized first raw line instead of retrying the same ranges", async () => {
		const cwd = await fs.realpath(tmpDir);
		const bigLine = "x".repeat(60 * 1024);
		await fs.mkdir(path.join(cwd, "artifacts", "local"), { recursive: true });
		await Bun.write(path.join(cwd, "artifacts", "local", "0.log"), `${bigLine}\ntwo\nthree\nfourth-line\n`);
		await Bun.write(path.join(cwd, "bigfirst.txt"), `${bigLine}\ntwo\nthree\nfour\n`);
		const session = createSession(cwd);
		const tool = new ReadTool(session);

		const spilled = await tool.execute("read", { path: "local://0.log:raw:1-2,4-4" });
		expect(textOutput(spilled)).toBe("fourth-line\n");
		expect(spilled.details?.notes).toEqual([
			"[Line 1 is 60.0KB, exceeds the 50.0KB read budget. Use local://0.log:raw:1-1 to read it byte-capped]",
		]);
		// The named single-line read makes progress: the line's head, byte-capped.
		const followed = await tool.execute("read", { path: "local://0.log:raw:1-1" });
		expect(textOutput(followed)).toBe("x".repeat(DEFAULT_MAX_BYTES));

		const plain = await tool.execute("read", { path: "bigfirst.txt:raw:1-2,4-4" });
		expect(textOutput(plain)).toBe("four\n");
		expect(plain.details?.notes).toEqual([
			"[Line 1 is 60.0KB, exceeds the 50.0KB read budget. Use :raw:1-1 to read it byte-capped]",
		]);
	});

	it("carries a raw continuation naming its source path through a spilled path list", async () => {
		const lines = Array.from({ length: 3200 }, (_, i) => `line ${i + 1}`.padEnd(80, " "));
		await Bun.write(path.join(tmpDir, "a.txt"), lines.join("\n"));
		await Bun.write(path.join(tmpDir, "b.txt"), "bee\n");
		const settings = spillSettings();
		const session = createSession(tmpDir, undefined, settings);
		const { context, artifactText, cleanup } = await spillHarness(settings);
		try {
			const tool = wrapToolWithMetaNotice(new ReadTool(session));
			const result = await tool.execute(
				"read",
				{ path: "a.txt:raw:1-3100,3151-3200;b.txt" },
				undefined,
				undefined,
				context,
			);
			const text = textOutput(result);
			const selector = emittedContinuation(text);
			expect(selector).toBe("a.txt:raw:3001-3100");
			expect(await followContinuation(selector, "a.txt")).toBe(`${lines.slice(3000, 3100).join("\n")}\n`);
			expect(await artifactText(result)).not.toContain("stopped before line 3001");
		} finally {
			await cleanup();
		}
	});

	it("keeps the selected bytes of a capped streamed raw read and continues it without a scan to EOF", async () => {
		const lines = makeNumberedContent(700).split("\n");
		lines[450] = "x".repeat(SNAPSHOT_MAX_BYTES);
		await Bun.write(path.join(tmpDir, "streamed.txt"), `${lines.join("\r\n")}\r\n`);
		const result = await new ReadTool(createSession(tmpDir)).execute("read", { path: "streamed.txt:raw:1-5,151-" });
		expect(textOutput(result)).toBe(`${lines.slice(0, 5).concat(lines.slice(150, 450)).join("\r\n")}\r\n`);
		expect(result.details?.notes ?? []).toContain(
			"[Range 151- stopped before line 451 at the 300-line limit (4.0MB total; not scanned to EOF). Use :raw:451- to continue]",
		);
	});

	it("supports +count in each range", async () => {
		const text = await readFile("numbered.txt", makeNumberedContent(23), "2+2,20+2");
		const selected = text.split("\n").filter(line => /^\d+:/.test(line));
		expect(selected).toEqual([2, 3, 20, 21].map(n => `${n}:line ${n}`));
	});

	it("accepts .. as an alias in a single-range selector", async () => {
		const source = makeNumberedContent(8);
		const text = await readFile("numbered.txt", source, "3..5");
		expect(text).toContain("3:line 3");
		expect(text).toContain("5:line 5");
		expect(text).toBe(await readFile("numbered.txt", source, "3-5"));
	});

	it("rejects multi-range selectors on directories", async () => {
		const tool = new ReadTool(createSession(tmpDir));
		await expect(tool.execute("call-dir", { path: `${tmpDir}:1-2,5-6` })).rejects.toThrow(
			/Multi-range line selectors are not supported for directory listings/,
		);
	});

	it("routes multi-range reads through the ACP bridge when available", async () => {
		const filePath = path.join(tmpDir, "disk.txt");
		await fs.writeFile(filePath, "disk one\ndisk two\ndisk three\ndisk four\ndisk five\n");
		const bridgeText = "bridge one\nbridge two\nbridge three\nbridge four\nbridge five\n";
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeText,
		};

		const tool = new ReadTool(createSession(tmpDir, bridge));
		const result = await tool.execute("call-bridge", { path: `${filePath}:1-2,4-5` });
		const text = textOutput(result);

		expect(text).toContain("bridge one");
		expect(text).toContain("bridge two");
		expect(text).toContain("bridge four");
		expect(text).toContain("bridge five");
		expect(text).not.toContain("bridge three");
		expect(text).not.toContain("disk one");
	});

	it("keeps ACP multi-range blanks editable without exposing the EOF sentinel", async () => {
		const filePath = path.join(tmpDir, "bridge.txt");
		const bridgeText = "first\n\nlast\n";
		await fs.writeFile(filePath, bridgeText);
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeText,
		};
		const session = createSession(tmpDir, bridge);
		const text = textOutput(await new ReadTool(session).execute("call-bridge-eof", { path: `${filePath}:1-2,3-3` }));
		const header = text.split("\n")[0] ?? "";
		expect(header).toMatch(/^\[bridge\.txt#[0-9A-F]{4}\]$/);
		expect(text).toContain("1:first\n2:");
		expect(text).not.toContain("\n4:");

		await new EditTool(session, "hashline").execute("call-bridge-edit", {
			input: `${header}\nCUT 2`,
		});

		expect(await fs.readFile(filePath, "utf8")).toBe("first\nlast\n");
	});
});
