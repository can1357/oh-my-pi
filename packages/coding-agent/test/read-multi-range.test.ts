import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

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
