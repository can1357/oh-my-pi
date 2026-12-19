import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { formatTruncationMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

function getTextOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(c => (c.type === "text" && c.text !== undefined ? [c.text] : [])).join("\n");
}

function makeSession(cwd: string, settings = Settings.isolated({ "edit.mode": "hashline" })): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "session"),
		settings,
	};
}

const LARGE = Array.from({ length: 400 }, (_, i) => `line-${String(i + 1).padStart(3, "0")} ${"x".repeat(256)}`);
const OVERSIZED = ["leading-context", `oversized-${"x".repeat(70_000)}-end`, "trailing-one", "trailing-two"].join("\n");
const ARTIFACT_PATH = /local[/\\]0\.log/;

describe("read tool large spill handling", () => {
	let testDir: string;
	let artifactDir: string;
	let tool: ReadTool;
	const read = async (path: string, reader = tool) => {
		const result = await reader.execute("read", { path });
		return { result, output: getTextOutput(result), meta: result.details?.meta };
	};

	beforeEach(async () => {
		// Real path: local:// locates through symlinks (macOS `/var` → `/private/var`).
		testDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-spill-large-")));
		artifactDir = path.join(testDir, "session", "local");
		await Bun.write(path.join(artifactDir, "0.log"), LARGE.join("\n"));
		tool = new ReadTool(makeSession(testDir));
	});

	afterEach(async () => {
		await fs.rm(testDir, { recursive: true, force: true });
	});

	it("preserves a single-line JSON spill within the byte budget in default and raw reads while capping non-spill local files", async () => {
		const json = JSON.stringify({ payload: "x".repeat(15_000), tail: "complete-json" });
		await Bun.write(path.join(artifactDir, "0.log"), json);
		await Bun.write(path.join(artifactDir, "notes.txt"), json);

		const defaultRead = await read("local://0.log");
		expect(defaultRead.output).toContain(json);
		expect(defaultRead.meta?.truncation).toBeUndefined();

		const rawRead = await read("local://0.log:raw");
		expect(rawRead.output).toBe(json);
		expect(rawRead.meta?.truncation).toBeUndefined();

		const scratchRead = await read("local://notes.txt");
		expect(scratchRead.output).not.toContain("complete-json");
		expect(scratchRead.meta?.limits?.columnTruncated?.maxColumn).toBeGreaterThan(0);
	});

	it("preserves distinct long JSON lines in a multi-range spill read", async () => {
		const first = JSON.stringify({ payload: "a".repeat(15_000), tail: "first-json-tail" });
		const last = JSON.stringify({ payload: "z".repeat(15_000), tail: "last-json-tail" });
		await Bun.write(path.join(artifactDir, "0.log"), `${first}\nmiddle\n${last}`);

		const { output, meta } = await read("local://0.log:1-1,3-3");
		expect(output).toContain(first);
		expect(output).toContain(last);
		expect(meta?.truncation).toBeUndefined();
	});

	it("bounds oversized selected lines in buffered multi-range spills and reports omission", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), `${"a".repeat(1_900_000)}\nmiddle\n${"z".repeat(1_900_000)}`);

		const { output, meta } = await read("local://0.log:1-1,3-3");
		expect(Buffer.byteLength(output)).toBeLessThan(50 * 1024);
		expect(output).toContain("local://0.log:raw:1-1");
		expect(output).toContain("local://0.log:raw:3-3");
		expect(output).not.toContain("to continue");
		expect(meta?.truncation).toBeUndefined();
	});

	it("shares one byte budget across the ranges of a spill read and continues with the rest", async () => {
		const lines = Array.from(
			{ length: 120 },
			(_, i) => `line-${String(i + 1).padStart(3, "0")} ${"x".repeat(1_000)}`,
		);
		await Bun.write(path.join(artifactDir, "0.log"), lines.join("\n"));
		const selector = Array.from({ length: 60 }, (_, i) => `${2 * i + 1}-${2 * i + 1}`).join(",");

		const { output } = await read(`local://0.log:${selector}`);
		expect(Buffer.byteLength(output)).toBeLessThan(55_000);
		expect(output).toContain("line-001 ");
		expect(output).not.toContain("line-119 ");
		const next = output.match(/Use local:\/\/0\.log:(\d+)-\d+,[\d,-]*119-119 to continue/)?.[1];
		expect(next).toBeDefined();
		expect(output).toContain(`line-${String(Number(next) - 2).padStart(3, "0")} `);
		expect(output).not.toContain(`line-${String(next).padStart(3, "0")} `);
	});

	it("clips oversized enclosing context without clipping selected spill lines", async () => {
		const selected = JSON.stringify({ item: "x".repeat(15_000), tail: "selected-tail" });
		await Bun.write(
			path.join(artifactDir, "0.log"),
			[
				`{"payload":"${"p".repeat(1_000_000)}","items":[`,
				...Array.from({ length: 520 }, (_, index) => (index === 519 ? `${selected},` : `{"item":${index}},`)),
				"{}]}",
			].join("\n"),
		);

		for (const selector of ["520-522", "2-2,521-522"]) {
			const { output, meta } = await read(`local://0.log:${selector}`);
			expect(Buffer.byteLength(output)).toBeLessThan(50_000);
			expect(output).toContain(selected);
			expect(output).toContain('{"payload":"');
			expect(meta?.limits?.columnTruncated?.maxColumn).toBeGreaterThan(0);
		}
	});

	it("blocks unbounded raw reads and streams bounded pages, naming the backing file for search workflows", async () => {
		// Only the directory prefix varies by host (a Windows temp dir displays shortened), so match the path tail.
		const blocked = await read("local://0.log:raw");
		expect(blocked.output).toMatch(ARTIFACT_PATH);
		expect(blocked.output).not.toContain("line-001");

		const page = await read("local://0.log:1-3");
		expect(page.output).toContain("line-001");
		expect(page.output).toContain("line-003");
		expect(page.output).not.toContain("line-400");
		expect(page.output).toMatch(ARTIFACT_PATH);
		expect(page.meta?.source).toEqual({ type: "internal", value: "local://0.log" });
	});

	it("keeps bounded raw chunks verbatim and exact, recording the line count when they reach EOF", async () => {
		// Raw chunks stay verbatim so copy/paste workflows never absorb the notice.
		expect((await read("local://0.log:raw:1-2")).output).toBe(`${LARGE.slice(0, 2).join("\n")}\n`);
		expect((await read("local://0.log:raw:31-31")).output).toBe(`${LARGE[30]}\n`);
		expect((await read("local://0.log:raw:301-")).result.details?.totalLines).toBe(400);
	});

	it("keeps the continuation when the byte budget stops inside requested artifact content", async () => {
		await Bun.write(
			path.join(artifactDir, "0.log"),
			Array.from({ length: 100 }, (_, i) => `line-${i + 1} ${"x".repeat(1_016)}`).join("\n"),
		);
		const { output, meta } = await read("local://0.log:1-100");
		expect(output).not.toContain("could not fit after preceding context");
		expect(output).not.toContain("to read that line without context");
		const truncation = meta?.truncation;
		if (!truncation?.shownRange) throw new Error("expected truncation metadata with a shown range");
		expect(truncation.nextOffset).toBe(truncation.shownRange.end + 1);
		expect(formatTruncationMetaNotice(truncation)).toContain(`Use :${truncation.nextOffset}- to continue`);
	});

	it("reports an oversized selected line instead of a looping continuation, unless a wider range or raw read fits it", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), OVERSIZED);
		// Uncapped, so the line is charged its full size rather than its column-cut display.
		const uncapped = new ReadTool(
			makeSession(testDir, Settings.isolated({ "edit.mode": "hashline", "tools.outputMaxColumns": 0 })),
		);
		const single = await read("local://0.log:2-2", uncapped);
		expect(single.output).toContain("leading-context");
		expect(single.output).toContain("Line 2 is 68.4KB");
		expect(single.output).toContain("50.0KB read budget");
		expect(single.output).toContain("local://0.log:raw:2-2");
		const truncation = single.meta?.truncation;
		if (!truncation) throw new Error("expected truncation metadata");
		expect(truncation.totalBytes).toBeGreaterThan(70_000);
		expect(truncation.nextOffset).toBeUndefined();
		expect(formatTruncationMetaNotice(truncation)).not.toContain("Use :2- to continue");

		// A wider range raises the byte budget enough to return the line.
		const wide = await read("local://0.log:2-142");
		expect(wide.output).toContain("oversized-");
		expect(wide.output).toContain("trailing-two");
		expect(wide.output).not.toContain("could not fit after preceding context");
		expect(wide.meta?.truncation).toBeUndefined();

		// Raw reads stay context-free and byte-capped.
		const raw = await read("local://0.log:raw:2-2");
		expect(raw.output).toStartWith("oversized-");
		expect(raw.output).not.toContain("leading-context");
		expect(raw.output).not.toContain("trailing-one");
		expect(raw.meta?.truncation).toMatchObject({ partialLine: true, shownRange: { start: 2, end: 2 } });
	});

	it("tails an artifact with :-N by counting lines first, then streaming only that window", async () => {
		// One leading context line joins the requested 398-400 window.
		const { output } = await read("local://0.log:-3");
		expect(output).not.toContain("line-396");
		for (const line of ["line-397", "line-398", "line-400"]) expect(output).toContain(line);
		const raw = (await read("local://0.log:raw:-2")).output;
		expect(raw).toStartWith("line-399");
		expect(raw).toContain("line-400");
	});

	it("pages a spill past local://'s 1 MiB inline cap through its backing file", async () => {
		const lines = Array.from({ length: 5_000 }, (_, i) => `row-${String(i + 1).padStart(4, "0")} ${"y".repeat(300)}`);
		await Bun.write(path.join(artifactDir, "7.log"), lines.join("\n"));
		const head = (await read("local://7.log")).output;
		expect(head).toContain("row-0001");
		expect(head).not.toContain("row-5000");
		expect(head).not.toContain("full internal resolution is blocked");
		const raw = await read("local://7.log:raw:1-3000");
		expect(raw.output).toBe(`${lines.slice(0, 3_000).join("\n")}\n`);
		expect(raw.meta?.truncation).toBeUndefined();
	});

	it("shortens artifact paths under the user's home dir instead of leaking the absolute path", async () => {
		spyOn(os, "homedir").mockReturnValue(testDir);
		try {
			const { output } = await read("local://0.log:raw");
			expect(output).toContain("~/session/local/0.log");
			expect(output).not.toContain(artifactDir);
		} finally {
			mock.restore();
		}
	});
});
