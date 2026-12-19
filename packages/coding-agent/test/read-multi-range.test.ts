import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool, SNAPSHOT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/read";
import { READ_CHUNK_SIZE } from "@oh-my-pi/pi-coding-agent/tools/read-format";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { observeFileReads } from "../bench/read-multi-range.bench";

import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

function createSession(cwd: string, bridge?: ClientBridge): ToolSession {
	return fileToolSession(cwd, {
		settings: Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false }),
		getClientBridge: bridge ? () => bridge : undefined,
	});
}

function makeNumberedContent(lines: number): string {
	return Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n");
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

	it.each(["", "\n"])("keeps streamed line boundaries and EOF with final terminator %j", async ending => {
		const file = path.join(tmpDir, "stream.txt");
		// The first byte of 語 lands at the end of the first chunk. Rows 2 through 5 share the next chunk.
		const lines = [
			"p".repeat(READ_CHUNK_SIZE - 2),
			"語\r",
			"\r",
			"hidden",
			"β",
			"x".repeat(SNAPSHOT_MAX_BYTES),
			"tail",
		];
		await Bun.write(file, lines.join("\n") + ending);
		const tool = new ReadTool(createSession(tmpDir));
		const ranges = "7,5,3,2-3,10";
		const raw = await tool.execute("raw", { path: `${file}:raw:${ranges}` });
		expect(textOutput(raw)).toBe(`語\r\n\r\nβ\ntail${ending}`);
		expect(raw.details).toMatchObject({ raw: true, rowPrefixes: false });
		expect(raw.details?.notes?.join("\n")).toMatch(/Range 10-10.*7 lines total/);
		const numbered = await tool.execute("numbered", { path: `${file}:${ranges}` });
		expect(numbered.details?.rowPrefixes).toBe(true);
		const body = textOutput(numbered).split("\n").slice(1);
		expect(body.pop()).toMatch(/Range 10-10.*7 lines total/);
		expect(body.join("\n")).toBe("2:語\r\n3:\r\n\n…\n\n5:β\n\n…\n\n7:tail");
	});

	it("continues past a byte-limited window without making a clipped row editable", async () => {
		const file = path.join(tmpDir, "clipped.txt");
		const source = [
			"first",
			"x".repeat(DEFAULT_MAX_BYTES + 1),
			"third",
			"gap",
			"last",
			"p".repeat(SNAPSHOT_MAX_BYTES),
		].join("\n");
		await Bun.write(file, source);
		const session = createSession(tmpDir);
		const tool = new ReadTool(session);
		const raw = await tool.execute("raw", { path: `${file}:raw:1-3,5` });
		expect(textOutput(raw)).toBe("first\nlast\n");
		expect(raw.details?.notes?.join("\n")).toContain(":raw:2-3");
		const text = textOutput(await tool.execute("numbered", { path: `${file}:1-2,5` }));
		expect(text).toMatch(/2:x+…\n\n…\n\n5:last/);
		const header = text.split("\n")[0];
		const edit = await new EditTool(session, "hashline").execute("cut", { input: `${header}\nCUT 2.=2\n` });
		expect(textOutput(edit)).toContain("clipped.txt:2:raw");
		expect(await Bun.file(file).text()).toBe(source);
	});

	it("keeps all pending spill ranges after an oversized line and a shared budget stop", async () => {
		const root = await fs.realpath(tmpDir);
		const session = createSession(root);
		const file = path.join(root, "session", "local", "0.log");
		session.getArtifactsDir = () => path.join(root, "session");
		const part = "b".repeat(Math.ceil(DEFAULT_MAX_BYTES / 2));
		const rows = [
			"first",
			"gap",
			"x".repeat(DEFAULT_MAX_BYTES + 1),
			"gap",
			part,
			"gap",
			part,
			"gap",
			"nine",
			"gap",
			"eleven",
			"p".repeat(SNAPSHOT_MAX_BYTES),
		];
		await Bun.write(file, rows.join("\n"));
		const tool = new ReadTool(session);
		const result = await tool.execute("spill", { path: "local://0.log:1,3,5,7,9,11" });
		const text = textOutput(result);
		expect(text).toContain(`1:first\n\n…\n\n5:${part}`);
		expect(text).not.toContain("7:b");
		expect(text).toContain("local://0.log:raw:3-3");
		expect(text).toContain("local://0.log:7-7,9-9,11-11");
		expect(result.details?.meta?.source).toEqual({ type: "internal", value: "local://0.log" });
		const header = text.split("\n")[0];
		const edit = await new EditTool(session, "hashline").execute("cut", { input: `${header}\nCUT 3.=3\n` });
		expect(textOutput(edit)).toContain("0.log:3:raw");
		const raw = await tool.execute("raw", { path: "local://0.log:raw:1,5,7,9,11" });
		expect(textOutput(raw)).toBe(`first\n${part}\n`);
		expect(raw.details?.notes?.join("\n")).toContain("local://0.log:raw:7-7,9-9,11-11");
	});

	it.each(["successful", "failed pre-scan", "failed post-scan"])(
		"returns the rewritten third line after a resumed read with %s metadata probes",
		async probe => {
			const file = path.join(tmpDir, "resumed.txt");
			const replacement = probe === "failed post-scan" ? "a\nb\nc\n0123456789gap\nwrong\n" : "a\nb\nc\n";
			await Bun.write(file, `long first line\ngap\nold\n${"p".repeat(SNAPSHOT_MAX_BYTES)}`);
			const closed = await fs.open(file, "r");
			await closed.close();
			const open = fs.open;
			let windows = 0;
			let reads: readonly (readonly unknown[])[] = [];
			const spy = spyOn(fs, "open").mockImplementation(async (...args) => {
				const handle = await open(...args);
				if (args[0] !== file) return handle;
				const stat = handle.stat.bind(handle);
				const read = spyOn(handle, "read");
				let resumed = false;
				const metadata: { stat(): Promise<unknown> } = handle;
				metadata.stat = async () => {
					if (read.mock.calls.length === 0) {
						resumed = ++windows === 2;
						if (resumed) {
							const before = await stat();
							reads = read.mock.calls;
							await Bun.write(file, replacement);
							return probe === "failed pre-scan" ? closed.stat() : before;
						}
					} else if (resumed && probe === "failed post-scan") {
						return closed.stat();
					}
					return stat();
				};
				return handle;
			});
			try {
				const result = await new ReadTool(createSession(tmpDir)).execute("read", { path: `${file}:raw:1,3` });
				expect(textOutput(result)).toBe("long first line\nc\n");
				const positions = reads.map(call => call[3]);
				expect(positions[0]).toBe(probe === "failed pre-scan" ? 0 : 16);
				expect(positions).toContain(0);
			} finally {
				spy.mockRestore();
			}
		},
	);

	const probeName = "avoids repeated prefixes and discards stale offsets across streamed windows";
	it(
		probeName,
		async () => {
			if (Bun.env.OMP_TEST_READ_WINDOWS !== "1") {
				const child = await Bun.$`${process.execPath} test ${import.meta.path} --test-name-pattern ${probeName}`
					.env({ ...process.env, OMP_TEST_READ_WINDOWS: "1" })
					.quiet()
					.nothrow();
				expect(child.exitCode, child.stderr.toString()).toBe(0);
				return;
			}

			const file = path.join(tmpDir, "changing.txt");
			const padding = "p".repeat(SNAPSHOT_MAX_BYTES);
			const read = async (ranges: string) =>
				new ReadTool(createSession(tmpDir)).execute("read", { path: `${file}:raw:${ranges}` });
			const original = `long first line\ngap\nold\n${padding}`;
			for (const change of ["rename", "truncate", "during scan"]) {
				await Bun.write(file, original);
				let changed = false;
				const { result } = await observeFileReads(
					file,
					() => read("1,3"),
					async handle => {
						if (changed) return;
						changed = true;
						if (change === "during scan") {
							await Bun.write(file, "first\nsecond\nupdated\n");
							return;
						}
						const close = handle.close.bind(handle);
						handle.close = async () => {
							await close();
							if (change === "truncate") {
								await fs.truncate(file, 4);
							} else {
								await Bun.write(`${file}.new`, "a\nb\nreplacement\n".padEnd(original.length, "z"));
								await fs.rename(`${file}.new`, file);
							}
						};
					},
				);
				if (change === "truncate") {
					expect(textOutput(result)).toBe("long first line\n");
					expect(result.details?.notes?.join("\n")).toMatch(/Range 3-3.*1 lines? total/);
				} else {
					expect(textOutput(result)).toBe(`long first line\n${change === "rename" ? "replacement" : "updated"}\n`);
				}
			}

			const row = `${"x".repeat(1023)}\n`;
			const targets = [401, 417, 433, 449];
			await Bun.write(file, row.repeat(450) + padding);
			const { bytes, result } = await observeFileReads(file, () => read(targets.join(",")));
			expect(textOutput(result)).toBe(row.repeat(targets.length));
			const furthest = targets[targets.length - 1] * row.length;
			expect(bytes).toBeGreaterThanOrEqual(furthest);
			expect(bytes).toBeLessThanOrEqual(furthest + 2 * READ_CHUNK_SIZE * targets.length);
		},
		15_000,
	);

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
