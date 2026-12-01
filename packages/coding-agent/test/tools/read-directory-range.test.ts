import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { resultText as getTextOutput, toolSession } from "../helpers/ucodingagen7";

function makeSession(cwd: string): ToolSession {
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "session"),
		allocateOutputArtifact: async () => ({
			id: "a1",
			path: path.join(cwd, "session", `a1.log`),
		}),
	});
}

describe("read tool directory listings honor line selectors (regression: was silently dropping offset)", () => {
	let testDir: string;
	let tool: ReadTool;

	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `read-dir-range-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		for (let i = 1; i <= 60; i++) {
			fs.writeFileSync(path.join(testDir, `file-${String(i).padStart(3, "0")}.txt`), "");
		}
		tool = new ReadTool(makeSession(testDir));
	});

	afterEach(() => {
		removeSyncWithRetries(testDir);
	});

	async function read(suffix = "") {
		return getTextOutput(await tool.execute("read-dir", { path: `${testDir}${suffix}` }));
	}

	it("returns the complete listing and slices ranges, offsets and tails relative to it", async () => {
		const fullResult = await tool.execute("full", { path: testDir });
		const full = getTextOutput(fullResult).split("\n");
		expect(fullResult.details?.isDirectory).toBe(true);
		const paths = (lines: string[]) => lines.filter(line => line.includes("file-"));
		expect(paths(full)).toHaveLength(60);
		const range = await read(":30-40");
		expect(paths(range.split("\n"))).toEqual(paths(full.slice(29, 40)));
		expect(range).toContain("Use :41- to continue");
		const offset = await read(":30-");
		expect(paths(offset.split("\n"))).toEqual(paths(full.slice(29)));
		expect(offset).not.toContain("Use :");
		expect(await read(":-5")).toBe(full.slice(-5).join("\n"));
	});

	it("marks capped child directories inline instead of appending a `limit=` notice (regression)", async () => {
		// The read schema has no `limit`; the inline marker directs callers to read the child.
		const child = path.join(testDir, "child");
		fs.mkdirSync(child);
		for (let i = 1; i <= 13; i++) fs.writeFileSync(path.join(child, `c-${i}.txt`), "");

		const result = await tool.execute("call-capped", { path: testDir });
		const output = getTextOutput(result);

		expect(output).toContain("… 1 more");
		expect(output).not.toContain("limit reached");
		expect(result.details?.meta?.limits).toBeUndefined();

		const expanded = getTextOutput(await tool.execute("call-child", { path: child }));
		expect(expanded).toContain("c-13.txt");
		expect(expanded).not.toContain("more");
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports an unreadable root instead of claiming its files are absent",
		async () => {
			fs.chmodSync(testDir, 0o000);
			try {
				await expect(tool.execute("call-denied-root", { path: testDir })).rejects.toThrow(
					/Cannot read directory:.*(permission denied|os error 13)/i,
				);
			} finally {
				fs.chmodSync(testDir, 0o755);
			}
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"marks an unreadable child and keeps listing its readable siblings",
		async () => {
			const child = path.join(testDir, "blocked");
			fs.mkdirSync(child);
			fs.writeFileSync(path.join(child, "nested.txt"), "present");
			fs.chmodSync(child, 0o000);
			try {
				const output = getTextOutput(await tool.execute("call-denied-child", { path: testDir }));
				expect(output).toMatch(/- blocked\/ \[unreadable: [^\]]*(permission denied|os error 13)[^\]]*\]/i);
				expect(output).toContain("file-001.txt");
				expect(output).toContain("file-060.txt");
			} finally {
				fs.chmodSync(child, 0o755);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"lists sockets and FIFOs with their type instead of omitting them (regression #16014)",
		async () => {
			const child = path.join(testDir, "child");
			fs.mkdirSync(child);
			expect(
				Bun.spawnSync(["mkfifo", path.join(testDir, "SomeFifo"), path.join(child, "NestedFifo")]).exitCode,
			).toBe(0);
			const server = Bun.listen({ unix: path.join(testDir, "SingletonSocket"), socket: { data() {} } });
			try {
				const output = getTextOutput(await tool.execute("call-special", { path: testDir }));
				expect(output).toMatch(/^ {2}- SingletonSocket socket /m);
				expect(output).toMatch(/^ {2}- SomeFifo fifo /m);
				expect(output).toMatch(/^ {4}- NestedFifo fifo /m);
			} finally {
				server.stop(true);
			}
		},
	);

	it("emits a clear `beyond end` notice instead of returning an empty body", async () => {
		const result = await tool.execute("call-beyond", { path: `${testDir}:9999` });
		const output = getTextOutput(result);

		expect(output).toMatch(/Line 9999 is beyond end of listing/);
		expect(output).toMatch(/lines total/);
	});
});
