import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { formatTruncationMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgReadSummarizeEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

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

/** The 400-line ~265 B spill with `lineNumber` widened to `fillBytes` bytes. */
function artifactWithOversizedLine(lineNumber: number, fillBytes: number): string {
	const lines = Array.from(
		{ length: 400 },
		(_, index) => `line-${String(index + 1).padStart(3, "0")} ${"x".repeat(256)}`,
	);
	lines[lineNumber - 1] = `line-${String(lineNumber).padStart(3, "0")} ${"y".repeat(fillBytes)}`;
	return lines.join("\n");
}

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

	it("reports an oversized selected line instead of sending a looping continuation selector", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), OVERSIZED);
		// Uncapped, so the line is charged its full size rather than its column-cut display.
		const uncapped = new ReadTool(
			makeSession(testDir, Settings.isolated({ "edit.mode": "hashline", "tools.outputMaxColumns": 0 })),
		);
		const single = await read("local://0.log:2-2", uncapped);
		expect(single.output).toContain("leading-context");
		expect(single.output).toContain("Line 2 is 68.4KB");
		expect(single.output).toContain("32.0KB read budget");
		expect(single.output).toContain("local://0.log:raw:2-2");
		expect(single.output).not.toContain("widen the requested range");
		const truncation = single.meta?.truncation;
		if (!truncation) throw new Error("expected truncation metadata");
		expect(truncation.totalBytes).toBeGreaterThan(70_000);
		expect(truncation.nextOffset).toBeUndefined();
		expect(formatTruncationMetaNotice(truncation)).not.toContain("Use :2- to continue");

		// Raw reads stay context-free and byte-capped.
		const raw = await read("local://0.log:raw:2-2");
		expect(raw.output).toStartWith("oversized-");
		expect(raw.output).not.toContain("leading-context");
		expect(raw.output).not.toContain("trailing-one");
		expect(raw.meta?.truncation).toMatchObject({ partialLine: true, shownRange: { start: 2, end: 2 } });
	});

	it("cuts a wide spill page at the per-call page budget instead of raising it past it", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), OVERSIZED);

		const uncapped = new ReadTool(makeSession(testDir, Settings.isolated({ "tools.outputMaxColumns": 0 })));
		const result = await uncapped.execute("call-wide-oversized-selected", { path: "local://0.log:2-142" });
		const output = getTextOutput(result);

		// The page budget bounds the window even when the requested range would
		// scale the byte budget above it, so the oversized line stays behind the
		// raw-range hint rather than being widened back into the page.
		expect(output).toContain("leading-context");
		expect(output).toContain("32.0KB read budget");
		expect(output).toContain("local://0.log:raw:2-2");
		expect(output).not.toContain("trailing-two");
		expect(result.details?.meta?.truncation).toBeDefined();
	});

	it("bounds one spill range at the per-call page budget and names the next line", async () => {
		// 300 lines of ~265 B ≈ 79 KB; the 32 KB page budget cuts at a line
		// boundary instead of the line-scaled ~150 KB the range would otherwise get.
		const result = await tool.execute("call-page-budget-range", { path: "local://0.log:1-300" });
		const output = getTextOutput(result);
		const truncation = result.details?.meta?.truncation;

		expect(output).toContain("line-001");
		expect(output).toContain("line-123");
		expect(output).not.toContain("line-124");
		expect(output).not.toContain("line-300");
		expect(truncation).toBeDefined();
		if (!truncation) throw new Error("expected truncation metadata");
		expect(truncation.truncatedBy).toBe("bytes");
		expect(truncation.shownRange).toEqual({ start: 1, end: 123 });
		expect(truncation.nextOffset).toBe(124);
		expect(truncation.outputBytes).toBeLessThanOrEqual(32 * 1024);
		expect(formatTruncationMetaNotice(truncation)).toContain("Use :124 to continue");
	});

	it("bounds a multi-range spill read at one per-call page budget", async () => {
		const result = await tool.execute("call-page-budget-multi", { path: "local://0.log:1-100,200-300" });
		const output = getTextOutput(result);

		// The first range consumes most of the 32 KB budget; the second is cut at
		// a line boundary and the notice names where to continue on the spill.
		expect(output).toContain("line-001");
		expect(output).toContain("line-100");
		expect(output).toContain("line-200");
		expect(output).toContain("line-222");
		expect(output).not.toContain("line-223");
		expect(output).not.toContain("line-300");
		expect(output).toContain("Read page budget (32.0KB) reached after lines 200-222");
		expect(output).toContain("Use local://0.log:223-300 to continue");
	});

	it("bounds a raw multi-range spill read at the same per-call page budget", async () => {
		const result = await tool.execute("call-page-budget-raw-multi", { path: "local://0.log:raw:1-100,200-300" });
		const output = getTextOutput(result);

		expect(output).toContain("line-001");
		expect(output).toContain("line-100");
		expect(output).toContain("line-200");
		expect(output).toContain("line-222");
		expect(output).not.toContain("line-223");
		// Raw pages stay verbatim, so the continuation rides in the result notes.
		const notes = result.details?.notes?.join("\n") ?? "";
		expect(notes).toContain("Read page budget (32.0KB) reached after lines 200-222");
		expect(notes).toContain("Use local://0.log:raw:223-300 to continue");
	});

	it("continues from the cut range itself when it showed no line", async () => {
		// Line 150 (10 KB) overshoots the ~6 KB left of the page after range 1-100,
		// so the cut range renders nothing and the hint must start inside it.
		await Bun.write(path.join(artifactDir, "0.log"), artifactWithOversizedLine(150, 10_000));

		const result = await tool.execute("call-page-budget-zero-line-range", { path: "local://0.log:1-100,150-160" });
		const output = getTextOutput(result);

		expect(output).toContain("line-001");
		expect(output).toContain("line-100");
		expect(output).not.toContain("line-101");
		expect(output).not.toContain("line-150");
		expect(output).toContain("Read page budget (32.0KB) reached after lines 1-100");
		expect(output).toContain("Use local://0.log:150-160 to continue");
		// One line past the previous range was never requested.
		expect(output).not.toContain("Use local://0.log:101 to continue");
	});

	it("keeps the rest of the request in the continuation hint", async () => {
		const result = await tool.execute("call-page-budget-remaining", { path: "local://0.log:1-100,200-300,380-390" });
		const output = getTextOutput(result);

		expect(output).toContain("line-200");
		expect(output).toContain("line-222");
		expect(output).not.toContain("line-223");
		expect(output).not.toContain("line-300");
		expect(output).not.toContain("line-380");
		// The hint carries the cut range's end bound and every later range, so the
		// recovery page asks for exactly the lines still owed.
		expect(output).toContain("Use local://0.log:223-300,380-390 to continue");
	});

	it("keeps raw mode in the continuation hint of a raw multi-range read", async () => {
		const result = await tool.execute("call-page-budget-remaining-raw", {
			path: "local://0.log:raw:1-100,200-300,380-390",
		});
		const output = getTextOutput(result);

		expect(output).toContain("line-222");
		expect(output).not.toContain("line-380");
		const notes = result.details?.notes?.join("\n") ?? "";
		expect(notes).toContain("Use local://0.log:raw:223-300,380-390 to continue");
	});

	it("stops a multi-range spill read at the shared spill budget without a page notice", async () => {
		await Bun.write(
			path.join(artifactDir, "0.log"),
			Array.from({ length: 100 }, (_, i) => `line-${i + 1} ${"x".repeat(1_016)}`).join("\n"),
		);
		const wideTool = new ReadTool(makeSession(testDir, Settings.isolated({ "read.pageBudget": 256 })));

		const result = await wideTool.execute("call-page-budget-wide-multi", { path: "local://0.log:raw:1-60,80-85" });
		const output = getTextOutput(result);

		// Range 1-60 stops on the shared 50 KB spill budget, which is not a page
		// cut: the spill notice names the continuation and the read ends there,
		// even though the 256 KB page budget could still deliver range 80-85.
		expect(output).toContain("line-1 ");
		expect(output).not.toContain("line-51 ");
		expect(output).not.toContain("line-60 ");
		expect(output).not.toContain("line-80 ");
		expect(output).not.toContain("Read page budget");
		const notes = result.details?.notes?.join("\n") ?? "";
		expect(notes).toContain("read budget");
		expect(notes).toContain("to continue");
	});

	it("skips a range no page can hold and still returns the ranges that fit", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), artifactWithOversizedLine(350, 40_000));

		const result = await tool.execute("call-page-budget-undeliverable", { path: "local://0.log:350-350,360-370" });
		const output = getTextOutput(result);

		// A one-line range cannot get smaller, so the read must not end on a dead
		// end: the oversized line is skipped with a raw selector while the budget
		// is still spent on the range that fits.
		expect(output).toContain("line-360");
		expect(output).toContain("line-370");
		expect(output).not.toContain("line-350");
		expect(output).not.toContain("read a smaller range");
		expect(output).not.toContain("Read page budget");
		expect(output).toContain("Line 350 is");
		expect(output).toContain("cannot fit the 32.0KB read page budget");
		expect(output).toContain("Use local://0.log:raw:350-350 to read that line on its own");
	});

	it("skips a multi-line range whose first line no page can hold", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), artifactWithOversizedLine(350, 40_000));

		const result = await tool.execute("call-page-budget-undeliverable-multi", {
			path: "local://0.log:350-370,380-395",
		});
		const output = getTextOutput(result);

		expect(output).toContain("line-380");
		expect(output).toContain("line-395");
		expect(output).not.toContain("line-360");
		expect(output).toContain("range 350-370 skipped");
		expect(output).toContain("Use local://0.log:raw:350-350 to read that line on its own");
		expect(output).toContain("Use local://0.log:351-370 for the rest of the range");
	});

	it("keeps raw oversized-line reads context-free and byte-capped", async () => {
		await Bun.write(path.join(artifactDir, "0.log"), OVERSIZED);

		const result = await tool.execute("call-raw-oversized-selected", { path: "local://0.log:raw:2-2" });
		const output = getTextOutput(result);

		expect(output).toStartWith("oversized-");
		expect(output).not.toContain("leading-context");
		expect(output).not.toContain("trailing-one");
		expect(result.details?.meta?.truncation?.partialLine).toBe(true);
		expect(result.details?.meta?.truncation?.shownRange).toEqual({ start: 2, end: 2 });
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

		const raw = await tool.execute("call-mib-raw", { path: "local://7.log:raw:1-3000" });
		expect(getTextOutput(raw)).toStartWith(lines[0]);
		expect(getTextOutput(raw)).not.toContain("row-3000");
		expect(raw.details?.meta?.truncation).toBeDefined();
		expect(raw.details?.notes?.join("\n")).toContain("Use local://7.log:raw:");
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

	it("keeps the widen-range advice for plain files, whose budget still scales with the range", async () => {
		// Past the 4 MiB buffering cap the read streams, which is the path that
		// still applies the line-scaled budget a wider range can raise.
		const padding = Array.from({ length: 45_000 }, () => "p".repeat(100)).join("\n");
		const filePath = path.join(testDir, "plain-oversized.txt");
		await Bun.write(
			filePath,
			["leading-context", `oversized-${"y".repeat(60_000)}-end`, "trailing-one", padding].join("\n"),
		);
		const settings = Settings.isolated({ "tools.outputMaxColumns": 0 });
		cfgReadSummarizeEnabled.set(settings, false);
		const plainTool = new ReadTool({ ...makeSession(testDir), settings });

		const result = await plainTool.execute("call-plain-oversized", { path: `${filePath}:2-2` });
		const output = getTextOutput(result);

		// No page budget clamps a plain-file window, so the line-scaled budget is
		// what a wider range raises — the advice has to stay.
		expect(output).toContain("leading-context");
		expect(output).toContain("Line 2 is 58.6KB");
		expect(output).toContain("50.0KB read budget");
		expect(output).toContain("or widen the requested range to increase the budget");
	});
});
