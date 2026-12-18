import { describe, expect, it } from "bun:test";
import {
	formatOutputNotice,
	type OutputMeta,
	stripGeneratedOutputNotice,
	stripOutputNotice,
} from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { outputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta";

const truncation: OutputMeta = {
	truncation: {
		direction: "middle",
		truncatedBy: "middle",
		totalLines: 8,
		totalBytes: 320,
		outputLines: 4,
		outputBytes: 105,
		headRange: { start: 1, end: 2 },
		tailRange: { start: 7, end: 8 },
		elidedLines: 4,
		elidedBytes: 215,
	},
};

const tailTruncation: OutputMeta = {
	truncation: {
		direction: "tail",
		truncatedBy: "bytes",
		totalLines: 100,
		totalBytes: 10_000,
		outputLines: 40,
		outputBytes: 4_000,
		maxBytes: 4_000,
		shownRange: { start: 61, end: 100 },
		artifactId: "abc123",
	},
};

const limitsOnly: OutputMeta = {
	limits: { matchLimit: { reached: 50, suggestion: 100 } },
};

describe("stripOutputNotice", () => {
	it.each([
		["middle truncation", truncation, "[Showing"],
		["tail truncation with artifact", tailTruncation, "local://abc123.log"],
		["match limit", limitsOnly, "matches limit reached"],
	] as const)("strips the wrapper's %s notice so the renderer doesn't print it twice", (_, meta, marker) => {
		const body = "first line\nsecond line";
		const notice = formatOutputNotice(meta);
		expect(notice).toContain(marker);
		const wrapped = `${body}${notice}\n\n`;
		expect(stripOutputNotice(wrapped.trimEnd(), meta)).toBe(body);
		expect(stripOutputNotice(wrapped, meta).trimEnd()).toBe(body);
	});

	it("returns input unchanged when meta has no notice-emitting fields", () => {
		// e.g. meta carries only `source` info; formatOutputNotice yields "".
		const sourceOnly: OutputMeta = { source: { type: "path", value: "/tmp/x" } };
		expect(formatOutputNotice(sourceOnly)).toBe("");
		expect(stripOutputNotice("plain text", sourceOnly)).toBe("plain text");
	});

	it("returns input unchanged when body does not actually carry the notice (streaming case)", () => {
		// During streaming, `renderContext.output` is the live sink content
		// before wrappedExecute has appended anything. Calling stripOutputNotice
		// eagerly must not corrupt that prefix.
		const streaming = "partial output so far…";
		expect(stripOutputNotice(streaming, truncation)).toBe(streaming);
	});

	it.each<OutputMeta["limits"]>([
		{ resultLimit: { reached: 200 } },
		{ resultLimit: { reached: 200, requested: 400 } },
		{ resultLimit: { reached: 100, suggestion: 200 }, columnTruncated: { maxColumn: 512, unit: "chars" } },
	])("strips result-limit notices even without metadata", limits => {
		const notice = formatOutputNotice({ limits });
		expect(stripGeneratedOutputNotice(`body${notice}`)).toBe("body");
	});

	it("only strips the trailing occurrence, not a coincidental earlier match", () => {
		const noticeText = formatOutputNotice(truncation);
		// The same notice text appearing mid-body (unlikely but possible if the
		// command literally printed it) must be preserved when not at the tail.
		const body = `prefix${noticeText} middle suffix`;
		expect(stripOutputNotice(body, truncation)).toBe(body);
	});

	it("formats single-line byte windows without impossible line counts", () => {
		const meta = outputMeta()
			.truncation(
				{
					content: "head\n[…100B elided…]\ntail",
					truncated: true,
					truncatedBy: "middle",
					totalLines: 1,
					totalBytes: 200,
					outputLines: 3,
					outputBytes: 100,
					elidedBytes: 100,
					elidedLines: 0,
					headLines: 1,
					tailLines: 1,
					partialByteWindows: true,
				},
				{ direction: "middle" },
			)
			.get();

		const notice = formatOutputNotice(meta);

		expect(notice).toContain("Showing head and tail bytes of 1 line");
		expect(notice).not.toContain("Showing 3 of 1 lines");
	});
});
