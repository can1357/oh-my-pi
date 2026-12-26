import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool, SNAPSHOT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

function createSession(cwd: string, bridge?: ClientBridge): ToolSession {
	return fileToolSession(cwd, {
		settings: Settings.isolated({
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
function expectRawContinuationToCoverGap(
	text: string,
	artifact: string,
	ranges: ReadonlyArray<readonly [number, number]>,
): void {
	const present = new Set(
		artifact.split("\n").flatMap(line => {
			const match = /^line (\d+) /.exec(line);
			return match ? [Number(match[1])] : [];
		}),
	);
	const missing = ranges
		.flatMap(([start, end]) => Array.from({ length: end - start + 1 }, (_, i) => start + i))
		.filter(line => !present.has(line));
	expect(missing.length).toBeGreaterThan(0);
	const continuations = [...text.matchAll(/:raw:(\d+)-(\d+)/g)].map(match => match.slice(1).map(Number));
	expect(continuations).toContainEqual([missing[0]!, missing.at(-1)!]);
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
		const artifacts: string[] = [];
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir)));
		const result = await tool.execute("read", { path: "example.txt:raw:1-3100,3151-3200" }, undefined, undefined, {
			sessionManager: {
				saveArtifact: async (content: string) => {
					artifacts.push(content);
					return "1";
				},
			},
			settings: Settings.isolated({
				"tools.artifactSpillThreshold": 1,
				"tools.artifactHeadBytes": 1,
				"tools.artifactTailBytes": 1,
			}),
		} as never);
		expect(artifacts).toHaveLength(1);
		expectRawContinuationToCoverGap(textOutput(result), artifacts[0], [
			[1, 3100],
			[3151, 3200],
		]);
	});

	it("suggests a raw continuation that covers the gap when a spilled read hits the byte budget", async () => {
		const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`.padEnd(2000, " "));
		await Bun.write(path.join(tmpDir, "wide.txt"), lines.join("\n"));
		const artifacts: string[] = [];
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir)));
		const result = await tool.execute("read", { path: "wide.txt:raw:1-100,295-300" }, undefined, undefined, {
			sessionManager: {
				saveArtifact: async (content: string) => {
					artifacts.push(content);
					return "1";
				},
			},
			settings: Settings.isolated({
				"tools.artifactSpillThreshold": 1,
				"tools.artifactHeadBytes": 1,
				"tools.artifactTailBytes": 1,
			}),
		} as never);
		expect(artifacts).toHaveLength(1);
		expectRawContinuationToCoverGap(textOutput(result), artifacts[0], [
			[1, 100],
			[295, 300],
		]);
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
