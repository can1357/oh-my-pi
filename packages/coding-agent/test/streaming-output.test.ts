import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { outputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice, stripOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import {
	enforceInlineByteCap,
	formatHeadTruncationNotice,
	formatMiddleElisionMarker,
	formatTailTruncationNotice,
	type LiveOutputFrame,
	OutputSink,
	type OutputSinkOptions,
	type OutputSummary,
	TailBuffer,
	truncateHead,
	truncateHeadBytes,
	truncateLine,
	truncateMiddle,
	truncateTail,
	truncateTailBytes,
	windowOverlap,
} from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { flush } from "./helpers/fake-clock";
import { spillTo } from "./helpers/spill";

const createdTempDirs: string[] = [];
const originalEnv = {
	PI_FORCE_IMAGE_PROTOCOL: Bun.env.PI_FORCE_IMAGE_PROTOCOL,
	PI_ALLOW_SIXEL_PASSTHROUGH: Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH,
};

afterEach(async () => {
	vi.useRealTimers();
	for (const dir of createdTempDirs.splice(0)) await removeWithRetries(dir);
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
});

const byteLength = (text: string) => Buffer.byteLength(text, "utf-8");
const ARTIFACT_NOTICE = /\n?\[ARTIFACT TRUNCATED:[^\]]+\]\n?/g;
const noticeOf = (summary: OutputSummary) =>
	formatOutputNotice(outputMeta().truncationFromSummary(summary, { direction: "tail" }).get());
/** The output a live frame reports: what no earlier frame reported, before the end it holds back. */
const newPart = ({ text, newChars, heldChars }: LiveOutputFrame) =>
	text.slice(text.length - heldChars - newChars, text.length - heldChars);

/** A sink spilling to a temp file as artifact `id`; `artifact()` reads the file. */
async function spillingSink(id: string, options: OutputSinkOptions = {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "streaming-output-test-"));
	createdTempDirs.push(dir);
	const file = path.join(dir, `${id}.log`);
	const sink = new OutputSink({ allocateArtifact: spillTo(file, id), ...options });
	return { sink, file, artifact: () => Bun.file(file).text() };
}

/** A sink whose throttled onChunk output is collected. */
function throttledSink(chunkThrottleMs: number) {
	const chunks: string[] = [];
	return { chunks, sink: new OutputSink({ onChunk: chunk => chunks.push(chunk), chunkThrottleMs }) };
}

describe("byte truncation", () => {
	test.each([
		["tail under limit", truncateTailBytes, "hello", 10, { text: "hello", bytes: 5 }],
		["tail at a UTF-8 boundary", truncateTailBytes, "a😀b", 4, { text: "b", bytes: 1 }],
		["tail of Uint8Array input", truncateTailBytes, new TextEncoder().encode("abc😀"), 4, { text: "😀", bytes: 4 }],
		["head under limit", truncateHeadBytes, "hello", 10, { text: "hello", bytes: 5 }],
		["head at a UTF-8 boundary", truncateHeadBytes, "a😀b", 2, { text: "a", bytes: 1 }],
		["head with zero budget", truncateHeadBytes, "abc", 0, { text: "", bytes: 0 }],
	] as const)("%s", (_label, truncate, input, max, expected) => {
		expect(truncate(input, max)).toEqual(expected);
	});
});

describe("line truncation", () => {
	test.each([
		["head within limits", truncateHead, "a\nb", 10, 20, { content: "a\nb" }],
		[
			"head whose first line exceeds the byte limit",
			truncateHead,
			"abcdef\nnext",
			10,
			3,
			{ content: "", truncated: true, truncatedBy: "bytes", firstLineExceedsLimit: true },
		],
		[
			"head whose first line fits the byte budget exactly",
			truncateHead,
			"abc\nx",
			10,
			3,
			{ content: "abc", truncatedBy: "bytes", firstLineExceedsLimit: false, outputBytes: 3 },
		],
		[
			"head by line count",
			truncateHead,
			"l1\nl2\nl3",
			2,
			100,
			{ content: "l1\nl2", truncatedBy: "lines", outputLines: 2 },
		],
		[
			"head by bytes using complete lines",
			truncateHead,
			"12345\nabc\nz",
			10,
			7,
			{ content: "12345", truncatedBy: "bytes", lastLinePartial: false, outputBytes: 5 },
		],
		["tail within limits", truncateTail, "a\nb", 10, 20, { content: "a\nb" }],
		[
			"tail by line count",
			truncateTail,
			"l1\nl2\nl3",
			2,
			100,
			{ content: "l2\nl3", truncatedBy: "lines", outputLines: 2 },
		],
		[
			"tail by bytes on line boundaries",
			truncateTail,
			"aaa\nbbbb\ncc",
			10,
			6,
			{ content: "cc", truncatedBy: "bytes", lastLinePartial: false },
		],
		[
			"tail of a single line over the byte limit",
			truncateTail,
			"abcdefghij",
			10,
			4,
			{ content: "ghij", truncatedBy: "bytes", lastLinePartial: true },
		],
		[
			"tail filling the budget from a giant line before smaller trailing lines",
			truncateTail,
			"abcdefghijk\n}\n```",
			10,
			10,
			{
				content: "hijk\n}\n```",
				truncatedBy: "bytes",
				outputLines: 3,
				outputBytes: 10,
				partialByteWindows: true,
				lastLinePartial: false,
			},
		],
	] as const)("%s", (_label, truncate, content, maxLines, maxBytes, expected) => {
		const result = truncate(content, { maxLines, maxBytes });
		expect(result).toMatchObject(expected);
		if (!("truncatedBy" in expected)) expect([result.truncated, result.truncatedBy]).toEqual([undefined, undefined]);
	});

	test.each([
		["hello", { text: "hello", wasTruncated: false }],
		["abcdefgh", { text: "abcde…", wasTruncated: true }],
	])("truncateLine(%p, 5)", (line, expected) => {
		expect(truncateLine(line, line === "hello" ? 10 : 5)).toEqual(expected);
	});
});

describe("TailBuffer", () => {
	test("streams the same window as tail-truncating the whole output", () => {
		const series = [
			["abc", "", "de\n", "fghij", "k"],
			["ab", "é中", "😀x", "line\n", "✓ ok", "yy😀", "z"],
		];
		for (const chunks of series) {
			for (const max of [3, 4, 5, 7, 9, 12, 20]) {
				const tail = new TailBuffer(max);
				let all = "";
				for (let round = 0; round < 3; round++) {
					for (const chunk of chunks) {
						tail.append(chunk);
						all += chunk;
						const expected = truncateTailBytes(all, max);
						expect([tail.text(), tail.bytes()]).toEqual([expected.text, expected.bytes]);
					}
				}
			}
		}
	});

	test("joins a surrogate pair split across appends before trimming", () => {
		const tail = new TailBuffer(6);
		tail.append("ab\uD83D");
		expect(tail.text()).toBe("ab\uD83D");
		tail.append("\uDE00cd");
		expect([tail.text(), tail.bytes()]).toEqual(["😀cd", 6]);
	});

	test("keeps the character after a lone surrogate when trimming a budget-sized chunk", () => {
		const tail = new TailBuffer(6);
		tail.append("ab\uD800x");
		tail.append("yzw");
		expect([tail.text(), tail.bytes()]).toEqual(["xyzw", 4]);
	});
});

describe("windowOverlap", () => {
	const lines = (from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");
	test.each([
		// `omp ps logs --follow` fetches the log's tail again: the reader already printed its start.
		["a tail window fetched again after it moved", lines(1, 50), lines(20, 60), lines(20, 50).length],
		["a window that only grew", lines(1, 5), lines(1, 9), lines(1, 5).length],
		// The longest repeated end wins, so periodic output never prints a repeat twice.
		["periodic output", "ab".repeat(40), "ab".repeat(60), 80],
		["an end that is only partly the next start", "xabcab", "abcabz", 5],
		// A status snapshot whose unchanged part follows a changed header is not a window that moved.
		["a replaced snapshot with an unchanged end", `Poll 1\n${lines(1, 9)}`, `Poll 2\n${lines(1, 9)}`, 0],
		["windows with nothing in common", lines(1, 5), lines(6, 9), 0],
		["no earlier window", "", lines(1, 3), 0],
	] as const)("%s", (_label, previous, next, overlap) => {
		expect(windowOverlap(previous, next)).toBe(overlap);
	});
});

describe("OutputSink", () => {
	test("tracks totals and adds notice in dump", async () => {
		const sink = new OutputSink();
		sink.push("hello\nworld");
		expect(await sink.dump("notice")).toMatchObject({
			output: "[notice]\nhello\nworld",
			truncated: false,
			totalLines: 2,
			totalBytes: 11,
			outputLines: 2,
			outputBytes: 11,
		});
	});

	test.each([
		[["abc", "def"], 1],
		[["a\n", "b\n\n", "c"], 4],
	])("counts lines across chunk splits %p", async (chunks, lines) => {
		const sink = new OutputSink();
		for (const chunk of chunks) sink.push(chunk);
		expect(await sink.dump()).toMatchObject({ output: chunks.join(""), totalLines: lines, outputLines: lines });
	});

	test("normalizes carriage-return progress frames across chunk boundaries", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({ onChunk: chunk => chunks.push(chunk) });
		for (const chunk of ["start\r", "one\r", "two\r", "\n"]) sink.push(chunk);
		const dumped = await sink.dump();
		expect(chunks.join("")).toBe("start\none\ntwo\n");
		expect(dumped.output).toBe("start\none\ntwo\n");
	});

	test.each([true, false])("keeps SIXEL output only with passthrough gates enabled (%p)", async enabled => {
		const sixel = "\x1bPqabc\x1b\\";
		if (enabled) {
			Bun.env.PI_FORCE_IMAGE_PROTOCOL = "sixel";
			Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = "1";
		} else {
			delete Bun.env.PI_FORCE_IMAGE_PROTOCOL;
			delete Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
		}
		const chunks: string[] = [];
		const sink = new OutputSink({ onChunk: chunk => chunks.push(chunk) });
		sink.push(`before\n${sixel}\nafter`);
		expect((await sink.dump()).output).toBe(enabled ? `before\n${sixel}\nafter` : "before\n\nafter");
		expect(chunks.join("").includes(sixel)).toBe(enabled);
	});

	test("truncates in-memory output when spill threshold is exceeded", async () => {
		const sink = new OutputSink({ spillThreshold: 5 });
		sink.push("abc");
		sink.push("def");
		expect(await sink.dump()).toMatchObject({ truncated: true, output: "bcdef", totalBytes: 6, outputBytes: 5 });
	});

	test("claims a spill file only on overflow, and an empty claim keeps the inline tail without an artifact", async () => {
		let claims = 0;
		const options = {
			allocateArtifact: async () => {
				claims++;
				return {};
			},
		};
		const fits = new OutputSink({ ...options, spillThreshold: 16 });
		fits.push("short\n");
		expect(await fits.dump()).toMatchObject({ truncated: false, artifactId: undefined });
		expect(claims).toBe(0);

		const spills = new OutputSink({ ...options, spillThreshold: 4 });
		spills.push("abcdef");
		await flush();
		spills.push("ghij");
		expect(await spills.dump()).toMatchObject({
			truncated: true,
			output: "ghij",
			artifactId: undefined,
			artifactError: undefined,
		});
		expect(claims).toBe(1);
	});

	test("masks a secret split across chunks before any spill writes", async () => {
		const { sink, file, artifact } = await spillingSink("masked", {
			spillThreshold: 16,
			sanitizeOutput: text => text.replaceAll("private-value", "@@keyed@@"),
		});
		sink.push("prefix private-");
		sink.push("value");
		await flush();
		const onDisk = Bun.file(file);
		if (await onDisk.exists()) expect(await onDisk.text()).toBe("");
		expect(sink.preview()).toBe("ix @@keyed@@");
		expect((await sink.dump()).artifactId).toBe("masked");
		expect(await artifact()).toBe("prefix @@keyed@@");
	});

	test("chunks pushed while the spill file is claimed reach it in order", async () => {
		const { file, artifact } = await spillingSink("late");
		const claim = Promise.withResolvers<{ id: string; path: string }>();
		const sink = new OutputSink({ allocateArtifact: () => claim.promise, spillThreshold: 4, headBytes: 2 });
		for (const chunk of ["ab", "cd", "efgh", "ijkl"]) sink.push(chunk);
		claim.resolve({ id: "late", path: file });
		expect((await sink.dump()).artifactId).toBe("late");
		expect(await artifact()).toBe("abcdefghijkl");
	});

	test.each([
		[undefined, ["abc", "def"], "bcdef"],
		[4, ["head", "abc", "defgh"], "fgh"],
	])("spills the full output, head-retained bytes included (headBytes %p)", async (headBytes, chunks, output) => {
		const { sink, artifact } = await spillingSink("artifact-1", { spillThreshold: 5, headBytes });
		for (const chunk of chunks) sink.push(chunk);
		const dumped = await sink.dump();
		expect(dumped).toMatchObject({ truncated: true, artifactId: "artifact-1" });
		if (headBytes === undefined) expect(dumped.output).toBe(output);
		expect(await artifact()).toBe(chunks.join(""));
	});

	test("throttled onChunk coalesces held-back chunks instead of dropping them", async () => {
		const { chunks, sink } = throttledSink(60_000);
		for (const chunk of ["a", "b", "c"]) sink.push(chunk);
		expect((await sink.dump()).output).toBe("abc");
		expect(chunks).toEqual(["a", "bc"]);
	});

	test("throttled onChunk emits a quiet tail at the boundary; dump flushes it once and cancels its timer", async () => {
		vi.useFakeTimers();
		const quiet = throttledSink(20);
		quiet.sink.push("a");
		quiet.sink.push("b");
		expect(quiet.chunks).toEqual(["a"]);
		vi.advanceTimersByTime(20);
		expect(quiet.chunks).toEqual(["a", "b"]);

		const dumped = throttledSink(20);
		dumped.sink.push("a");
		dumped.sink.push("b");
		expect((await dumped.sink.dump()).output).toBe("ab");
		vi.advanceTimersByTime(20);
		expect(dumped.chunks).toEqual(["a", "b"]);
	});

	test("replace cancels a throttled tail and discards its pending preview", () => {
		vi.useFakeTimers();
		const { chunks, sink } = throttledSink(20);
		sink.push("a");
		sink.push("superseded");
		sink.replace("replacement");
		vi.advanceTimersByTime(20);
		expect(chunks).toEqual(["a"]);
	});

	test("createInput decodes streamed UTF-8 chunks correctly", async () => {
		const sink = new OutputSink();
		const writer = sink.createInput().getWriter();
		const bytes = new TextEncoder().encode("😀X");
		await writer.write(bytes.subarray(0, 2));
		await writer.write(bytes.subarray(2));
		await writer.close();
		expect(await sink.dump()).toMatchObject({ output: "😀X", totalBytes: 5 });
	});
});

describe("OutputSink artifact cap", () => {
	test("caps the artifact to head + notice + tail when the stream exceeds it", async () => {
		const { sink, artifact } = await spillingSink("art-cap", {
			spillThreshold: 16,
			artifactMaxBytes: 32,
			artifactHeadBytes: 16,
		});
		sink.push("0123456789ABCDEF".repeat(4));
		await sink.dump();
		const text = await artifact();
		expect(text).toStartWith("0123456789ABCDEF");
		expect(text).toEndWith("0123456789ABCDEF");
		expect(text).toContain("elided from the middle");
		expect(byteLength(text.replace(ARTIFACT_NOTICE, ""))).toBe(32);
	});

	test.each([
		// PR #2083: the head budget is full but the rest fits the tail ring, so nothing is dropped.
		[
			"spillover past the head budget that fits the cap",
			{ spillThreshold: 8, artifactMaxBytes: 32, artifactHeadBytes: 16 },
			"0123456789ABCDEFghijklmn",
		],
		["artifactMaxBytes=0", { spillThreshold: 16, artifactMaxBytes: 0 }, "X".repeat(1024)],
	])("keeps the artifact verbatim for %s", async (_label, options, payload) => {
		const { sink, artifact } = await spillingSink("art", options);
		sink.push(payload);
		await sink.dump();
		expect(await artifact()).toBe(payload);
	});

	test("head-retained bytes count against the artifact cap", async () => {
		// The head replayed into the artifact on overflow must consume the artifact head budget.
		const { sink, artifact } = await spillingSink("art-head-cap", {
			spillThreshold: 4,
			headBytes: 8,
			artifactMaxBytes: 16,
			artifactHeadBytes: 8,
		});
		for (let i = 0; i < 16; i++) sink.push("abcd");
		await sink.dump();
		const text = await artifact();
		expect(text).toContain("[ARTIFACT TRUNCATED:");
		expect(byteLength(text.replace(ARTIFACT_NOTICE, ""))).toBe(16);
	});

	test("default sink caps an oversized artifact at 16 MiB with one notice after the 3 MiB head", async () => {
		const { sink, artifact } = await spillingSink("art-oversized");
		const line = `${"x".repeat(1023)}\n`;
		const block = line.repeat(64);
		sink.push("HEAD-START\n");
		for (let i = 0; i < 320; i++) sink.push(block);
		sink.push("TAIL-END\n");
		expect((await sink.dump()).artifactId).toBe("art-oversized");
		const text = await artifact();
		expect(text).toStartWith("HEAD-START\n");
		expect(text).toEndWith(`${line}TAIL-END\n`);
		expect(text.match(/\[ARTIFACT TRUNCATED:[^\]]+\]/g)).toHaveLength(1);
		expect(byteLength(text.replace(ARTIFACT_NOTICE, ""))).toBe(16 * 1024 * 1024);
		expect(text.indexOf("[ARTIFACT TRUNCATED:")).toBe(3 * 1024 * 1024 + 1);
	});

	test("default sink keeps a spilled artifact below the cap lossless and advertises it as full output", async () => {
		const { sink, artifact } = await spillingSink("art-small-default");
		const payload = Array.from({ length: 4096 }, (_, i) => `line ${i} ${"y".repeat(40)}`).join("\n");
		sink.push(payload);
		const summary = await sink.dump();
		expect(summary).toMatchObject({
			truncated: true,
			artifactId: "art-small-default",
			artifactElidedBytes: undefined,
		});
		expect(await artifact()).toBe(payload);
		expect(noticeOf(summary)).toContain("Read local://art-small-default.log for full output");
	});

	test("a small cap without an explicit head budget still keeps the most recent output", async () => {
		const { sink, artifact } = await spillingSink("art-small-cap", { spillThreshold: 8, artifactMaxBytes: 64 });
		const payload = Array.from({ length: 50 }, (_, i) => String(i).padStart(4, "0")).join("");
		sink.push(payload);
		await sink.dump();
		expect((await artifact()).replace(ARTIFACT_NOTICE, "")).toBe(payload.slice(0, 32) + payload.slice(-32));
	});

	test("a capped artifact is advertised as a head/tail sample, not as full output", async () => {
		const { sink } = await spillingSink("art-sampled", {
			spillThreshold: 16,
			maxColumns: 8,
			artifactMaxBytes: 32,
			artifactHeadBytes: 16,
		});
		sink.push("0123456789ABCDEF\n".repeat(8));
		const summary = await sink.dump();
		expect(summary.artifactElidedBytes).toBe(136 - 32);
		const meta = outputMeta().truncationFromSummary(summary, { direction: "tail" }).get();
		expect(meta?.truncation?.artifactElidedBytes).toBe(104);
		expect(meta?.limits?.columnTruncated?.artifactElidedBytes).toBe(104);
		const notice = formatOutputNotice(meta);
		// Both the truncation and the column-cap notices carry the reference.
		expect(
			notice.match(
				/Read local:\/\/art-sampled\.log for a head\/tail sample of the output; 104B from its middle was not saved/g,
			),
		).toHaveLength(2);
		expect(notice).not.toContain("for full output");
	});
});

describe("truncation notice formatting", () => {
	test("formatTailTruncationNotice", () => {
		expect(formatTailTruncationNotice(truncateTail("a\nb", { maxLines: 10, maxBytes: 50 }))).toBe("");
		expect(
			formatTailTruncationNotice(truncateTail("abcdefghij", { maxLines: 10, maxBytes: 4 }), {
				fullOutputPath: "/tmp/full.log",
				originalContent: "abcdefghij",
				suffix: " [suffix]",
			}),
		).toBe("\n\n[Showing last 4B of line 1 (line is 10B). Full output: /tmp/full.log [suffix]]");
		expect(formatTailTruncationNotice(truncateTail("l1\nl2\nl3", { maxLines: 2, maxBytes: 100 }))).toBe(
			"\n\n[Showing lines 2-3 of 3]",
		);
		expect(formatTailTruncationNotice(truncateTail("aaa\nbbbb\ncc", { maxLines: 10, maxBytes: 6 }))).toBe(
			"\n\n[Showing lines 3-3 of 3]",
		);
		expect(formatTailTruncationNotice(truncateTail("abcdefghijk\n}\n```", { maxLines: 10, maxBytes: 10 }))).toBe(
			"\n\n[Showing last 10B across lines 1-3 of 3; line 1 is partial]",
		);
	});

	test("formatHeadTruncationNotice", () => {
		expect(formatHeadTruncationNotice(truncateHead("a\nb", { maxLines: 10, maxBytes: 50 }))).toBe("");
		expect(formatHeadTruncationNotice(truncateHead("l1\nl2\nl3", { maxLines: 2, maxBytes: 100 }))).toBe(
			"\n\n[Showing lines 1-2 of 3. Use :3- to continue]",
		);
		expect(
			formatHeadTruncationNotice(truncateHead("12345\nabc\nz", { maxLines: 10, maxBytes: 7 }), {
				startLine: 100,
				totalFileLines: 500,
			}),
		).toBe("\n\n[Showing lines 100-100 of 500. Use :101- to continue]");
	});

	test("formatMiddleElisionMarker uses lines, falling back to bytes for <=1 line", () => {
		expect([
			formatMiddleElisionMarker(0, 512),
			formatMiddleElisionMarker(1, 100),
			formatMiddleElisionMarker(123, 4096),
		]).toEqual(["[…512B elided…]", "[…100B elided…]", "[…123ln elided…]"]);
	});
});

describe("truncateMiddle", () => {
	const middle = (
		content: string,
		maxBytes = 8192,
		extra: { maxLines?: number; maxHeadBytes?: number; maxHeadLines?: number } = {},
	) => truncateMiddle(content, { maxBytes, maxLines: 80, ...extra });

	test("returns content unchanged when within budget", () => {
		const result = middle("a\nb\nc", 100);
		expect([result.content, result.truncated]).toEqual(["a\nb\nc", undefined]);
	});

	test("keeps head and tail with a marker for byte-overflow content", () => {
		const lines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n");
		const result = middle(lines, 24, { maxLines: 12, maxHeadBytes: 12, maxHeadLines: 3 });
		expect(result).toMatchObject({ truncated: true, truncatedBy: "middle" });
		expect(result.content).toStartWith("line-1\n");
		expect(result.content).toEndWith("line-12");
		expect(result.content).toContain("elided");
		expect(result.content).not.toContain("line-7");
		expect(result.elidedLines).toBeGreaterThan(0);
	});

	test("uses non-overlapping byte windows when the first line exceeds the head budget", () => {
		const result = middle(`${"x".repeat(200)}\nshort-2\nshort-3`, 40, {
			maxLines: 10,
			maxHeadBytes: 8,
			maxHeadLines: 1,
		});
		expect(result).toMatchObject({
			truncatedBy: "middle",
			headLines: 1,
			tailLines: 3,
			partialByteWindows: true,
			lastLinePartial: false,
		});
		expect(result.content).toStartWith("xxxxxxxx");
		expect(result.content).toEndWith("short-3");
		expect(result.elidedBytes).toBeGreaterThan(0);
	});

	test("does not duplicate overlapping fallback windows", () => {
		const result = middle(`${"x".repeat(5000)}\n${Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n")}`);
		expect(result).toMatchObject({ truncatedBy: "middle", headLines: 1 });
		expect(result.content).not.toContain("[…0B elided…]");
		expect(result.tailLines).toBeLessThanOrEqual(40);
		expect(result.outputBytes).toBeLessThanOrEqual(8192 + 64);
	});

	test.each([
		[`${"x".repeat(20_000)}\n${"y".repeat(20_000)}`, {}],
		["x".repeat(20_000), { headLines: 1, tailLines: 1 }],
	])("marks byte windows inside lines as partial", (content, lines) => {
		expect(middle(content)).toMatchObject({ truncatedBy: "middle", partialByteWindows: true, ...lines });
	});

	test("keeps a giant trailing line within budget", () => {
		const result = middle(`label\n${"x".repeat(20_000)}`);
		expect(result).toMatchObject({ truncated: true, truncatedBy: "middle" });
		expect(result.content).toStartWith("label\n");
		expect(result.outputBytes).toBeLessThanOrEqual(8192 + 64);
	});
});

describe("OutputSink head-retain mode", () => {
	test("middle elision splices head, marker, and tail", async () => {
		const sink = new OutputSink({ spillThreshold: 6, headBytes: 6 });
		const lines = Array.from({ length: 12 }, (_, i) => `L${i}`).join("\n");
		sink.push(lines);
		const dumped = await sink.dump();
		expect(dumped).toMatchObject({ truncated: true, totalBytes: byteLength(lines) });
		expect(dumped.elidedLines).toBeGreaterThan(0);
		expect(dumped.output).toStartWith("L0\n");
		expect(dumped.output).toEndWith("L11");
		expect(dumped.output).toContain("elided");
	});

	test("middle elision keeps whole lines, and its notice names the lines shown, a timeout notice aside", async () => {
		const text = `${Array.from({ length: 5200 }, (_, i) => `sync batch ${i + 1}: wrote ${(i * 37) % 1000} rows ok`).join("\n")}\n`;
		/** Chunk sizes land the head window's end and the tail window's start mid-line. */
		const dumpChunked = (notice?: string) => {
			const sink = new OutputSink({ headBytes: 20 * 1024 });
			for (let at = 0; at < text.length; at += 4093) sink.push(text.slice(at, at + 4093));
			return sink.dump(notice);
		};
		const dumped = await dumpChunked();
		const shown = dumped.output.split("\n");
		const marker = shown.findIndex(line => line.startsWith("[…"));
		const batch = (line: string) => Number(/^sync batch (\d+): wrote \d+ rows ok$/.exec(line)?.[1]);
		const [head, tail] = [batch(shown[marker - 1]), batch(shown[marker + 1])];
		expect(head).toBeGreaterThan(0);
		expect(tail).toBeGreaterThan(head);
		const range = `Showing lines 1-${head} and ${tail}-5200 of 5200`;
		expect(noticeOf(dumped)).toContain(range);

		const withNotice = await dumpChunked("Command timed out after 1 seconds");
		expect(withNotice.output).toStartWith("[Command timed out after 1 seconds]\n");
		expect(noticeOf(withNotice)).toContain(range);
	});

	test("head fills cleanly across chunks without elision when total fits", async () => {
		const sink = new OutputSink({ spillThreshold: 50, headBytes: 4 });
		sink.push("abcdefgh");
		expect(await sink.dump()).toMatchObject({ output: "abcdefgh", truncated: false, elidedBytes: undefined });
	});

	test("replace + push appends to the tail, realigns totals, and emits no elision marker", async () => {
		// The bash-minimizer flow: stale pre-replace totals must not trigger middle elision.
		const sink = new OutputSink({ spillThreshold: 1024, headBytes: 64 });
		sink.push(Array.from({ length: 50 }, (_, i) => `noise line ${i}`).join("\n"));
		sink.replace("OK\n");
		sink.push("[raw output: local://8.log]\n");
		const output = "OK\n[raw output: local://8.log]\n";
		expect(await sink.dump()).toMatchObject({
			output,
			truncated: false,
			elidedBytes: undefined,
			elidedLines: undefined,
			totalBytes: byteLength(output),
		});
	});

	test("middle-elided dump body fits the inline budget (no double truncation)", async () => {
		// Regression: separate head and tail budgets re-tripped enforceInlineByteCap and saved a duplicate artifact.
		const spillThreshold = 1000;
		const sink = new OutputSink({ spillThreshold, headBytes: 400 });
		sink.push(Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n"));
		const dumped = await sink.dump();
		expect(dumped.elidedLines).toBeGreaterThan(0);
		expect(byteLength(dumped.output)).toBeLessThanOrEqual(spillThreshold + 64);
		let saved: string | undefined;
		const capped = await enforceInlineByteCap(dumped.output, {
			maxBytes: spillThreshold + 2048,
			saveArtifact: full => {
				saved = full;
				return "duplicate";
			},
		});
		expect(capped).toBe(dumped.output);
		expect(saved).toBeUndefined();
	});

	test("preview() matches the dump body mid-stream and onChunk already sees the chunk", async () => {
		const previews: string[] = [];
		const sink: OutputSink = new OutputSink({
			spillThreshold: 64,
			headBytes: 16,
			onChunk: () => previews.push(sink.preview()),
		});
		for (let i = 0; i < 40; i++) sink.push(`row ${i}\n`);
		expect(previews.at(-1)).toEndWith("row 39\n");
		const preview = sink.preview();
		expect(preview).toBe((await sink.dump()).output);
		expect(preview).toStartWith("row 0\n");
		expect(preview).toContain("elided");
	});

	test("preview() omits the newline dump() adds after a trailing carriage return", async () => {
		const sink = new OutputSink({ spillThreshold: 1024 });
		sink.push("progress 50%\r");
		expect(sink.preview()).toBe("progress 50%");
		expect((await sink.dump()).output).toBe("progress 50%\n");
	});

	test("livePreview() counts only output no earlier call showed, never reaching back past the verbatim tail", () => {
		const sink = new OutputSink({ spillThreshold: 300, headBytes: 100 });
		const rows = Array.from({ length: 200 }, (_, i) => `row ${i}\n`);
		sink.push(rows.slice(0, 5).join(""));
		const first = sink.livePreview();
		expect(newPart(first)).toBe(first.text);
		sink.push(rows.slice(5, 8).join(""));
		expect(newPart(sink.livePreview())).toBe(rows.slice(5, 8).join(""));
		// A burst past both windows: the new part is the rolling tail, not the head or the elision marker.
		sink.push(rows.slice(8).join(""));
		const burst = sink.livePreview();
		expect(burst.text).toContain("elided");
		expect(newPart(burst)).not.toContain("elided");
		expect(rows.join("").endsWith(newPart(burst))).toBe(true);
		expect(newPart(burst).length).toBeGreaterThan(100);
		expect(sink.livePreview().newChars).toBe(0);
	});

	test.each([
		["a shorter mask", "@@k@@"],
		["a longer mask", "@@a-much-longer-placeholder@@"],
	] as const)("livePreview() counts new output in the masked view when %s changes its length", (_label, mask) => {
		const sink = new OutputSink({ sanitizeOutput: text => text.replaceAll("private-value", mask) });
		sink.push("old\n");
		expect(newPart(sink.livePreview())).toBe("old\n");
		sink.push("private-value\n");
		expect(newPart(sink.livePreview())).toBe(`${mask}\n`);
		sink.push("next\n");
		expect(newPart(sink.livePreview())).toBe("next\n");
	});

	test("livePreview() reports a secret split across two frames only once it arrived, masked", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: "private-value" }], "Q".repeat(43));
		const sink = new OutputSink({
			sanitizeOutput: text => obfuscator.obfuscate(text),
			streamPrefixEnd: (text, from) => obfuscator.streamPrefixEnd(text, from),
		});
		sink.push("old\nprivate-");
		const first = sink.livePreview();
		sink.push("value\nnext\n");
		const second = sink.livePreview();
		// A consumer appending each frame's new output never holds the secret's start, and ends with the masked output.
		const reported = [newPart(first), newPart(second)];
		for (const part of reported) expect(part).not.toContain("private");
		expect(reported.join("")).toBe(obfuscator.obfuscate("old\nprivate-value\nnext\n"));
	});

	test("livePreview() counts the whole view as new once replace() swapped the output", () => {
		const sink = new OutputSink();
		sink.push("raw 1\nraw 2\n");
		sink.livePreview();
		sink.replace("summary\n");
		sink.push("[summarized]\n");
		const live = sink.livePreview();
		expect(live.text).toBe("summary\n[summarized]\n");
		expect(newPart(live)).toBe(live.text);
	});
});

describe("OutputSink maxColumns (per-line cap)", () => {
	test("caps an overlong line with an ellipsis without calling the output truncated (#4735)", async () => {
		const sink = new OutputSink({ maxColumns: 8, spillThreshold: 1000 });
		const input = `short\n${"x".repeat(50)}\nfooter\n`;
		sink.push(input);
		const dumped = await sink.dump();
		expect(dumped).toMatchObject({
			output: "short\nxxxxx…\nfooter\n",
			truncated: false,
			columnTruncatedLines: 1,
			columnMax: 8,
			totalBytes: byteLength(input),
		});
		expect(dumped.columnDroppedBytes).toBeGreaterThan(0);

		// Every line is present: a column notice, no window/byte footer and no artifact pointer.
		const meta = outputMeta().truncationFromSummary(dumped, { direction: "tail" }).get();
		expect(meta?.truncation).toBeUndefined();
		expect(meta?.limits?.columnTruncated).toEqual({ maxColumn: 8, unit: "bytes" });
		const notice = formatOutputNotice(meta);
		expect(notice).toContain("Some lines truncated to 8 bytes");
		expect(notice).not.toMatch(/Showing lines|limit|local:\/\/\d+\.log/);
	});

	/** A column-capped summary carrying a mirrored artifact. */
	const columnSummary = (extra: Partial<OutputSummary>): OutputSummary => ({
		output: "x…",
		truncated: false,
		totalLines: 1,
		totalBytes: 100,
		outputLines: 1,
		outputBytes: 4,
		columnTruncatedLines: 1,
		columnMax: 8,
		artifactId: "77",
		...extra,
	});

	test("column-cap notice advertises the mirrored artifact when one exists (#10877)", () => {
		const meta = outputMeta()
			.truncationFromSummary(columnSummary({ columnDroppedBytes: 42 }), { direction: "tail" })
			.get();
		expect(meta?.truncation).toBeUndefined();
		expect(meta?.limits?.columnTruncated).toEqual({ maxColumn: 8, unit: "bytes", artifactId: "77" });
		expect(formatOutputNotice(meta)).toContain("Read local://77.log for full output");
	});

	test("column-cap notice keeps the plain artifact pointer when the artifact is a head/tail sample", () => {
		const notice = noticeOf(
			columnSummary({ columnTruncatedRange: { first: 1, last: 1 }, artifactElidedBytes: 1024 }),
		);
		expect(notice).not.toContain(":raw:");
		expect(notice).toContain("Read local://77.log for a head/tail sample");
	});

	test("column-cap notice names a raw artifact line per cut line, across a push boundary", async () => {
		const { sink, artifact } = await spillingSink("77", { maxColumns: 8, spillThreshold: 100_000 });
		const [wideX, wideY] = ["x".repeat(50), "y".repeat(50)];
		sink.push(`a\n${wideX.slice(0, 20)}`);
		sink.push(`${wideX.slice(20)}\nb\n${wideY}\nc\n`);
		const dumped = await sink.dump();
		expect(dumped.columnTruncatedRange).toEqual({ first: 2, last: 4 });
		expect(noticeOf(dumped)).toContain(
			"Some lines truncated to 8 bytes. Use local://77.log:raw:2-2 to read line 2 whole; cut lines run to line 4, each read the same way",
		);
		const lines = (await artifact()).split("\n");
		expect([lines[1], lines[3]]).toEqual([wideX, wideY]);
	});

	test("column-cap notice names one line, not a span a single read cannot return", async () => {
		const { sink } = await spillingSink("77", { maxColumns: 8, spillThreshold: 100_000 });
		const lines = Array.from({ length: 8000 }, (_, i) => (i === 0 || i === 7999 ? "w".repeat(50) : `${i + 1}`));
		sink.push(`${lines.join("\n")}\n`);
		const dumped = await sink.dump();
		expect(dumped.columnTruncatedRange).toEqual({ first: 1, last: 8000 });
		const notice = noticeOf(dumped);
		expect(notice).toContain("Use local://77.log:raw:1-1 to read line 1 whole; cut lines run to line 8000");
		expect(notice).not.toContain(":raw:1-8000");
	});

	test("replace() holds the replacement to the column cap but withholds the cut-line range", async () => {
		const { sink } = await spillingSink("77", { maxColumns: 8, spillThreshold: 100_000 });
		sink.push("raw\n");
		const replacement = `ok\n${"x".repeat(50)}\n`;
		sink.replace(replacement);
		expect(await sink.dump()).toMatchObject({
			output: "ok\nxxxxx…\n",
			truncated: false,
			columnTruncatedLines: 1,
			columnTruncatedRange: undefined,
			totalBytes: byteLength(replacement),
		});
	});

	test("multibyte line: cap counts UTF-8 bytes and the notice says bytes (#10888)", async () => {
		const sink = new OutputSink({ maxColumns: 768, spillThreshold: 100_000 });
		sink.push("é".repeat(385));
		const dumped = await sink.dump();
		// 765 bytes of room after the 3-byte "…" → 382 two-byte "é".
		expect(dumped.output).toBe(`${"é".repeat(382)}…`);
		expect(noticeOf(dumped)).toContain("Some lines truncated to 768 bytes");
	});

	test("legacy metadata without a unit falls back to chars and still strips", () => {
		const legacyMeta = { limits: { columnTruncated: { maxColumn: 768 } } };
		const notice = formatOutputNotice(legacyMeta);
		expect(notice).toContain("Some lines truncated to 768 chars");
		expect(stripOutputNotice(`body${notice}`, legacyMeta)).toBe("body");
	});

	test("middle elision math subtracts column-dropped bytes", async () => {
		const sink = new OutputSink({ maxColumns: 4, spillThreshold: 6, headBytes: 6 });
		sink.push(`head\n${"M".repeat(200)}\ntail`);
		const dumped = await sink.dump();
		const dropped = dumped.columnDroppedBytes ?? 0;
		expect(dropped).toBeGreaterThan(0);
		expect((dumped.elidedBytes ?? 0) + dropped).toBeLessThan(dumped.totalBytes);
	});
});
