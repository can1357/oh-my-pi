import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { getConflictHistory } from "@oh-my-pi/pi-coding-agent/tools/conflict-detect";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { formatTruncationMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";

import { resultText as getTextOutput, toolSession } from "../helpers/Ucodingagen5";

function makeSession(cwd: string, bridge?: ClientBridge) {
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => path.join(cwd, "session"),
		getClientBridge: bridge ? () => bridge : undefined,
	});
}

function registerBody(content: string) {
	InternalUrlRouter.resetForTests();
	InternalUrlRouter.instance().register({
		scheme: "verbatim",
		spec: { backing: "virtual", selectors: "lines", immutable: true },
		resolve: async url => ({ url: url.href, content, contentType: "text/plain" }),
	});
}

describe("read tool raw range exactness", () => {
	let testDir: string;
	let filePath: string;
	let tool: ReadTool;
	const programmaticContext = { programmatic: true } as AgentToolContext;
	const read = (selector: string, target = filePath, context?: AgentToolContext) =>
		tool.execute("read", { path: `${target}:${selector}` }, undefined, undefined, context);
	const wrappedRead = (selector: string, path = filePath) =>
		wrapToolWithMetaNotice(tool).execute("read", { path: `${path}:${selector}` });

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-raw-range-"));
		filePath = path.join(testDir, "data.txt");
		const lines = Array.from({ length: 60 }, (_, index) => `L${String(index + 1).padStart(2, "0")}`);
		await Bun.write(filePath, lines.join("\n"));
		tool = new ReadTool(makeSession(testDir));
	});

	afterEach(async () => {
		InternalUrlRouter.resetForTests();
		await fs.rm(testDir, { recursive: true, force: true });
	});

	describe.each(["disk", "located", "in-memory"])("%s raw reads", source => {
		let target: string;
		const entity = source === "in-memory" ? "resource" : "file";

		beforeEach(async () => {
			const body = "A\nB\nC\nD\n";
			if (source === "located") {
				await Bun.write(path.join(testDir, "session", "local", "0.log"), body);
				target = "local://0.log";
			} else if (source === "in-memory") {
				registerBody(body);
				target = "verbatim://fixture";
			} else {
				await Bun.write(filePath, body);
				target = filePath;
			}
		});

		it.each([
			["raw:2", "B\n"],
			["2:raw", "B\n"],
			["2-2:raw", "B\n"],
			["raw:1,3", "A\nC\n"],
			["1,3:raw", "A\nC\n"],
			["1-1:raw,3:raw", "A\nC\n"],
			["raw:3-4,2-3", "B\nC\nD\n"],
			["raw:-2", "C\nD\n"],
			["2-:raw", "B\nC\nD\n"],
			["raw:1,3-", "A\nC\nD\n"],
			["raw:1,3-99", "A\nC\nD\n"],
			["raw:1,99", "A\n"],
		])("returns only selected source lines for %s", async (selector, expected) => {
			const result = await wrappedRead(selector, target);
			expect(getTextOutput(result)).toBe(expected);
			expect(result.details?.meta?.truncation).toBeUndefined();
			if (selector === "raw:1,99") {
				expect(result.details?.notes?.join("\n")).toContain("beyond end");
			}
		});

		it("explains a raw range past EOF in the body", async () => {
			const result = await wrappedRead("99-100:raw", target);
			const text = getTextOutput(result);
			expect(text).toContain(`Line 99 is beyond end of ${entity} (4 lines total)`);
			expect(text).toContain(":4 to read the last line");
			expect(result.details?.raw).toBe(true);
		});

		it("explains each skipped range in the body when a raw list is entirely past EOF", async () => {
			const result = await wrappedRead("99-100,201-202:raw", target);
			const text = getTextOutput(result);
			expect(text).toContain(`Range 99-100 is beyond end of ${entity} (4 lines total)`);
			expect(text).toContain(`Range 201-202 is beyond end of ${entity} (4 lines total)`);
			expect(result.details?.raw).toBe(true);
		});

		it.each<[string, string[]]>([
			["99-100:raw", [`Line 99 is beyond end of ${entity} (4 lines total)`]],
			[
				"99-100,201-202:raw",
				[
					`Range 99-100 is beyond end of ${entity} (4 lines total)`,
					`Range 201-202 is beyond end of ${entity} (4 lines total)`,
				],
			],
		])("keeps past-EOF diagnostics in notes for a programmatic %s read", async (selector, expectedNotices) => {
			const result = await read(selector, target, programmaticContext);
			expect(getTextOutput(result)).toBe("");
			const notes = result.details?.notes?.join("\n");
			for (const notice of expectedNotices) expect(notes).toContain(notice);
		});
	});

	it.each(["disk", "in-memory"])("keeps skipped ranges in notes for an empty %s source", async source => {
		let target = filePath;
		if (source === "disk") await Bun.write(filePath, "");
		else {
			registerBody("");
			target = "verbatim://fixture";
		}

		const result = await wrappedRead("2,4:raw", target);
		expect(getTextOutput(result)).toBe("");
		const entity = source === "disk" ? "file" : "resource";
		const notes = result.details?.notes?.join("\n");
		expect(notes).toContain(`Range 2-2 is beyond end of ${entity}`);
		expect(notes).toContain(`Range 4-4 is beyond end of ${entity}`);
	});

	it("keeps a programmatic raw archive member's past-EOF notice out of its bytes", async () => {
		await writeArchive(path.join(testDir, "fixture.zip"), "zip", [["data.txt", "A\nB\n"]]);
		const result = await read("99-100:raw", "fixture.zip:data.txt", programmaticContext);
		expect(getTextOutput(result)).toBe("");
		expect(result.details?.notes?.join("\n")).toContain("Line 99 is beyond end of archive entry (2 lines total)");
	});

	it.each(["disk", "in-memory"])("keeps non-raw out-of-bounds notices in the %s body", async source => {
		await Bun.write(filePath, "A\nB\n");
		registerBody("A\nB\n");

		const target = source === "disk" ? filePath : "verbatim://fixture";
		const result = await tool.execute("normal-bounds", { path: `${target}:1-1,99-99` });
		expect(getTextOutput(result)).toContain("A");
		expect(getTextOutput(result)).toContain("Range 99-99 is beyond end");
		expect(result.details?.notes).toBeUndefined();
	});

	it.each(["disk", "bridge", "archive", "json"])(
		"keeps a recovered %s source path in details rather than a raw prefix",
		async source => {
			const nested = path.join(testDir, "nested");
			let target: string;
			let bridge: ClientBridge | undefined;
			if (source === "archive") {
				await writeArchive(path.join(nested, "recovered.zip"), "zip", [["lines.txt", "A\nB\n"]]);
				target = "recovered.zip:lines.txt";
			} else if (source === "json") {
				await Bun.write(path.join(nested, "recovered.json"), '["A","B"]');
				target = "recovered.json?q=.[]&raw=true";
			} else {
				await Bun.write(path.join(nested, "recovered.txt"), source === "bridge" ? "disk A\ndisk B\n" : "A\nB\n");
				target = "recovered.txt";
				if (source === "bridge") {
					bridge = {
						capabilities: { readTextFile: true },
						readTextFile: async () => "A\nB\n",
					};
				}
			}
			const read = wrapToolWithMetaNotice(new ReadTool(makeSession(testDir, bridge)));
			for (const [selector, expected] of [
				// The query output's last line has no terminator.
				["2:raw", source === "json" ? "B" : "B\n"],
				["1,99:raw", "A\n"],
			]) {
				const result = await read.execute("recovered-raw", { path: `${target}:${selector}` });
				expect(getTextOutput(result)).toBe(expected);
				expect(result.details?.suffixResolution?.to).toContain("nested/recovered.");
			}
			expect(getTextOutput(await read.execute("recovered-normal", { path: target }))).toContain("via suffix match");
		},
	);

	it("keeps repeated raw content unchanged while retaining the loop diagnostic in details", async () => {
		await Bun.write(filePath, "A\nB\n");
		const read = wrapToolWithMetaNotice(tool);
		for (let count = 1; count <= 4; count++) {
			const result = await read.execute("repeat-raw", { path: `${filePath}:2:raw` });
			expect(getTextOutput(result)).toBe("B\n");
			if (count >= 3) expect(result.details?.notes?.join("\n")).toContain(`identical output ${count} times`);
		}
		const normal = wrapToolWithMetaNotice(new ReadTool(makeSession(testDir)));
		await normal.execute("normal-first", { path: filePath });
		await normal.execute("normal-second", { path: filePath });
		expect(getTextOutput(await normal.execute("normal-third", { path: filePath }))).toContain(
			"identical output 3 times",
		);
	});

	it.each([
		["1,3:raw", "A\r\nC\r\n"],
		["2:raw", "B\r\n"],
		["raw:3-", "C\r\nD\r\n"],
	])("preserves CRLF and original terminators for %s", async (selector, expected) => {
		await Bun.write(filePath, "A\r\nB\r\nC\r\nD\r\n");
		expect(getTextOutput(await wrappedRead(selector))).toBe(expected);
	});

	it("keeps conflict diagnostics in details without changing raw bytes or conflict registration", async () => {
		const conflict = "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs";
		await Bun.write(filePath, `before\n${conflict}\nafter\n`);
		const session = makeSession(testDir);
		const wrapped = wrapToolWithMetaNotice(new ReadTool(session));
		const raw = await wrapped.execute("raw-conflict", { path: `${filePath}:2-6:raw` });

		expect(getTextOutput(raw)).toBe(`${conflict}\n`);
		expect(raw.details?.conflictCount).toBe(1);
		expect(raw.details?.notes?.join("\n")).toContain("conflict://<N>");
		expect(getConflictHistory(session).entries()).toMatchObject([{ id: 1, startLine: 2, endLine: 6 }]);

		const normal = await wrapped.execute("normal-conflict", { path: `${filePath}:2-6` });
		expect(getTextOutput(normal)).toContain("conflict://<N>");
		expect(normal.details?.conflictCount).toBe(1);
		expect(normal.details?.notes).toBeUndefined();
	});

	it("reports a finite raw byte ceiling and accounts for its partial line (#10768)", async () => {
		const line = "x".repeat(DEFAULT_MAX_BYTES + 10);
		await Bun.write(filePath, `first\n${line}\nlast\n`);
		const result = await wrappedRead("2:raw");
		const truncation = result.details?.meta?.truncation;
		if (!truncation) throw new Error("expected byte-limit metadata");
		expect(truncation).toMatchObject({
			truncatedBy: "bytes",
			partialLine: true,
			outputLines: 1,
			outputBytes: DEFAULT_MAX_BYTES,
			totalBytes: line.length,
		});
		const notice = formatTruncationMetaNotice(truncation);
		expect(getTextOutput(result)).toBe(`${line.slice(0, DEFAULT_MAX_BYTES)}\n\n[${notice}]`);
		expect(notice).toContain("(partial,");
		expect(notice).not.toMatch(/Showing 0 of|0B limit/);
	});

	it("still reports a real line ceiling for an open-ended raw read", async () => {
		await Bun.write(filePath, Array.from({ length: 320 }, (_, i) => `line ${i + 1}`).join("\n"));
		const result = await wrappedRead("raw");
		const truncation = result.details?.meta?.truncation;
		if (!truncation) throw new Error("expected line-limit metadata");

		expect(truncation).toMatchObject({
			truncatedBy: "lines",
			shownRange: { start: 1, end: 300 },
			nextOffset: 301,
		});
		expect(getTextOutput(result)).toEndWith(`\n\n[${formatTruncationMetaNotice(truncation)}]`);
	});

	it.each([
		["raw:31-31", "L31\n"],
		["raw:1-2", "L01\nL02\n"],
		["58-:raw", "L58\nL59\nL60"],
	])("does not pad %s with surrounding lines", async (selector, expected) => {
		expect(getTextOutput(await read(selector))).toBe(expected);
	});

	it("returns only a closed raw range from a newline-terminated file and counts its lines", async () => {
		const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
		await Bun.write(filePath, `${lines.join("\n")}\n`);

		const result = await read("raw:5-8");
		expect(getTextOutput(result)).toBe(`${lines.slice(4, 8).join("\n")}\n`);
		expect(result.details?.totalLines).toBe(40);

		const last = await read("raw:-1");
		expect(getTextOutput(last)).toBe("line 40\n");

		const open = await read("raw:40-");
		expect(getTextOutput(open)).toBe("line 40\n");
		expect(open.details?.totalLines).toBe(40);
	});

	it("returns a closed raw range without a paging footer when the file is streamed", async () => {
		const streamedFile = path.join(testDir, "large.txt");
		await Bun.write(streamedFile, `${"x".repeat(4 * 1024 * 1024)}\nline 2\nline 3\nline 4\n`);

		const result = await wrappedRead("raw:2-3", streamedFile);
		expect(getTextOutput(result)).toBe("line 2\nline 3\n");
	});

	it("reads an empty archive member verbatim in raw mode, matching an empty disk file", async () => {
		await writeArchive(path.join(testDir, "empty.zip"), "zip", [["empty.txt", ""]]);
		await Bun.write(filePath, "");

		const archive = await tool.execute("empty-archive-raw", { path: "empty.zip:empty.txt:raw" });
		const disk = await read("raw");
		expect(getTextOutput(archive)).toBe("");
		expect(getTextOutput(disk)).toBe("");
		expect(archive.details?.totalLines).toBe(disk.details?.totalLines);
	});

	it("keeps the terminal newline when the last raw multi-range is open-ended", async () => {
		await Bun.write(filePath, "one\ntwo\nthree\n");
		const streamedFile = path.join(testDir, "large-multi.txt");
		await Bun.write(streamedFile, `${"x".repeat(4 * 1024 * 1024)}\ntwo\nthree\nfour\n`);

		const buffered = await read("raw:1,3-");
		const streamed = await tool.execute("streamed-open-multi", { path: `${streamedFile}:raw:2,4-` });
		expect(getTextOutput(buffered)).toBe("one\nthree\n");
		expect(getTextOutput(streamed)).toBe("two\nfour\n");
	});

	it("keeps context padding for numbered range reads", async () => {
		// Numbered mode intentionally pads (leading anchor buffer + trailing
		// disambiguation lines) — line numbers make the padding self-describing.
		const result = await read("31-31");
		const output = getTextOutput(result);

		expect(output).toContain("L31");
		expect(output).toContain("L30");
		expect(output).toContain("L32");
	});

	it("keeps the continuation when the byte budget stops inside requested buffered content", async () => {
		const bufferedFile = path.join(testDir, "buffered-range.txt");
		await Bun.write(
			bufferedFile,
			Array.from({ length: 100 }, (_, index) => `line-${index + 1} ${"x".repeat(1_016)}`).join("\n"),
		);

		const result = await read("1-100", bufferedFile);
		const output = getTextOutput(result);
		const truncation = result.details?.meta?.truncation;

		expect(output).not.toContain("could not fit after preceding context");
		expect(output).not.toContain(":raw:");
		if (!truncation) throw new Error("expected truncation metadata");
		const shownRange = truncation.shownRange;
		if (!shownRange) throw new Error("expected shown range");
		expect(truncation.nextOffset).toBe(shownRange.end + 1);
		expect(formatTruncationMetaNotice(truncation)).toContain(`Use :${truncation.nextOffset}- to continue`);
	});

	it("reports an oversized selected line from a buffered local file with a safe raw recovery selector", async () => {
		const bufferedFile = path.join(testDir, "buffered-oversized.txt");
		await Bun.write(
			bufferedFile,
			["leading-context", `oversized-${"x".repeat(70_000)}-end`, "trailing-one", "trailing-two"].join("\n"),
		);

		// Uncapped, so the line is charged its full size rather than its column-cut display.
		const uncapped = new ReadTool({
			...makeSession(testDir),
			settings: Settings.isolated({ "tools.outputMaxColumns": 0 }),
		});
		const result = await uncapped.execute("call-buffered-oversized-selected", { path: `${bufferedFile}:2-2` });
		const output = getTextOutput(result);

		expect(output).toContain("leading-context");
		expect(output).toContain("Line 2 is 68.4KB");
		expect(output).toContain("50.0KB read budget");
		expect(output).toContain(":raw:2-2");
		const truncation = result.details?.meta?.truncation;
		expect(truncation?.totalBytes).toBeGreaterThan(70_000);
		expect(truncation?.nextOffset).toBeUndefined();
		if (!truncation) throw new Error("expected truncation metadata");
		expect(formatTruncationMetaNotice(truncation)).not.toContain("Use :2- to continue");

		const recovered = await read("raw:2-2", bufferedFile);
		const recoveredOutput = getTextOutput(recovered);
		expect(recoveredOutput).toStartWith("oversized-");
		expect(recoveredOutput).not.toContain("leading-context");
		expect(recoveredOutput).not.toContain("trailing-one");
		expect(recovered.details?.meta?.truncation?.partialLine).toBe(true);
	});
});
