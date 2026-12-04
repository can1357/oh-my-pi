import { afterEach, expect, test, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/sdk";
import * as hashlineFormat from "../src/tools/hashline-format";
import type { LineRange } from "../src/tools/line-ranges";
import { postProcessToolResult } from "../src/tools/output-meta";
import { buildInMemoryMultiRangeResult, buildInMemoryTextResult } from "../src/tools/read-format";
import { cfgToolsArtifactSpillThreshold } from "../src/tools/settings";

afterEach(() => {
	vi.restoreAllMocks();
});

const spillContext = (settings: Settings, saveArtifact: (text: string) => Promise<string>) =>
	({ settings, sessionManager: { saveArtifact } }) as AgentToolContext;

function reader(threshold: number) {
	const settings = Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false });
	cfgToolsArtifactSpillThreshold.set(settings, threshold);
	const session = { cwd: "/tmp", settings, enableLsp: false } as ToolSession;
	return { settings, session };
}

function textOutput(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
}

for (const { words, count, threshold } of [
	{ words: 20, count: 900, threshold: 50 },
	{ words: 3, count: 3000, threshold: 50 },
	{ words: 20, count: 900, threshold: 20 },
]) {
	test(`in-memory pagination preserves source coordinates (${words} words, ${threshold} KiB)`, async () => {
		const { settings, session } = reader(threshold);
		const source = Array.from({ length: count }, (_, i) => `paragraph ${i + 1} ${"evidence ".repeat(words)}`).join(
			"\n",
		);
		let spills = 0;
		const context = spillContext(settings, async () => {
			spills++;
			return "unexpected";
		});
		const read = async (offset?: number) =>
			postProcessToolResult(
				await buildInMemoryTextResult(session, source, offset, undefined, {
					details: {},
					sourcePath: "/tmp/converted.pdf",
					entityLabel: "document",
				}),
				"read",
				context,
			);
		const first = await read();
		expect(first.details.totalLines).toBe(count);
		expect(first.details.meta.truncation.totalLines).toBe(count);
		expect(first.details.meta.truncation.direction).toBe("head");
		const next = first.details.meta.truncation.nextOffset;
		expect(next).toBeGreaterThan(1);
		expect(next).toBeLessThan(count);
		const second = await read(next);
		const body = textOutput(second);
		expect(body).toContain(`paragraph ${next} `);
		expect(second.details.meta.truncation.nextOffset).toBeGreaterThan(next);
		expect(spills).toBe(0);
	});
}

test("an in-memory page exceeding the rendered allowance retains the spill fallback", async () => {
	const { settings, session } = reader(4);
	const source = Array.from({ length: 10000 }, () => "").join("\n");
	const page = await buildInMemoryTextResult(session, source, undefined, undefined, {
		details: {},
		sourcePath: "/tmp/converted.pdf",
		entityLabel: "document",
	});
	expect(page.details?.meta?.pagedSource).not.toBe(true);
	let saved = "";
	const result = await postProcessToolResult(
		page,
		"read",
		spillContext(settings, async text => {
			saved = text;
			return "bounded";
		}),
	);
	expect(saved).toBe(textOutput(page));
	expect(result.details.meta.truncation.artifactId).toBe("bounded");
});

test("formatting slack does not turn a complete in-memory read into an artifact preview", async () => {
	const { settings, session } = reader(20);
	const source = "x".repeat(20 * 1024 - 10);
	const page = await buildInMemoryTextResult(session, source, undefined, undefined, {
		details: {},
		sourcePath: "/tmp/formatting-slack.txt",
		entityLabel: "file",
	});
	const text = textOutput(page);
	expect(Buffer.byteLength(text)).toBeGreaterThan(20 * 1024);
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(22 * 1024);
	let spills = 0;
	const result = await postProcessToolResult(
		page,
		"read",
		spillContext(settings, async () => {
			spills++;
			return "unexpected";
		}),
	);
	expect(textOutput(result)).toContain(source);
	expect(spills).toBe(0);
});

test("two reads of one large text share its lines, and a changed text gets new lines", async () => {
	const { session } = reader(50);
	const lineCount = 20_000;
	const source = Array.from({ length: lineCount }, (_, i) => `line ${i + 1} ${"a".repeat(52)}`).join("\n");
	expect(source.length).toBeGreaterThanOrEqual(1024 * 1024);

	const splitSpy = vi.spyOn(hashlineFormat, "splitAddressableFileLines");
	const splitsFor = (text: string) => splitSpy.mock.calls.filter(([arg]) => arg === text).length;
	const readSlice = (text: string, offset: number, limit: number) =>
		buildInMemoryTextResult(session, text, offset, limit, {
			details: {},
			sourcePath: "/tmp/shared-lines.txt",
			entityLabel: "file",
		});

	const [first, second] = await Promise.all([readSlice(source, 10, 3), readSlice(source, 10, 3)]);
	expect(splitsFor(source)).toBe(1);
	expect(textOutput(second)).toBe(textOutput(first));
	expect(textOutput(first)).toContain(`10:line 10 ${"a".repeat(52)}`);
	expect(textOutput(first)).toContain(`12:line 12 ${"a".repeat(52)}`);

	const changed = `${source}\nline ${lineCount + 1} ${"b".repeat(52)}`;
	const updated = await readSlice(changed, lineCount + 1, 1);
	expect(splitsFor(changed)).toBe(1);
	expect(splitsFor(source)).toBe(1);
	expect(textOutput(updated)).toContain(`${lineCount + 1}:line ${lineCount + 1} ${"b".repeat(52)}`);
});

test("two multi-range reads of one large text share its lines, and a changed text gets new lines", async () => {
	const { session } = reader(50);
	const lineCount = 20_000;
	// A line body unlike the test above's: the line map is keyed by the text, so the tests share no entry.
	const body = "c".repeat(52);
	const source = Array.from({ length: lineCount }, (_, i) => `row ${i + 1} ${body}`).join("\n");
	expect(source.length).toBeGreaterThanOrEqual(1024 * 1024);

	const splitSpy = vi.spyOn(hashlineFormat, "splitAddressableFileLines");
	const splitsFor = (text: string) => splitSpy.mock.calls.filter(([arg]) => arg === text).length;
	const readRanges = (text: string, ranges: readonly LineRange[]) =>
		buildInMemoryMultiRangeResult(session, text, ranges, {
			details: {},
			sourcePath: "/tmp/shared-ranges.txt",
			entityLabel: "file",
		});
	const windows: LineRange[] = [
		{ startLine: 10, endLine: 12 },
		{ startLine: 15_000, endLine: 15_001 },
	];

	const [first, second] = await Promise.all([readRanges(source, windows), readRanges(source, windows)]);
	expect(splitsFor(source)).toBe(1);
	expect(textOutput(second)).toBe(textOutput(first));
	expect(textOutput(first)).toContain(`10:row 10 ${body}`);
	expect(textOutput(first)).toContain(`12:row 12 ${body}`);
	expect(textOutput(first)).toContain(`15000:row 15000 ${body}`);
	expect(textOutput(first)).toContain(`15001:row 15001 ${body}`);

	const changed = `${source}\nrow ${lineCount + 1} ${"d".repeat(52)}`;
	const updated = await readRanges(changed, [
		{ startLine: 1, endLine: 1 },
		{ startLine: lineCount + 1, endLine: lineCount + 1 },
	]);
	expect(splitsFor(changed)).toBe(1);
	expect(splitsFor(source)).toBe(1);
	expect(textOutput(updated)).toContain(`${lineCount + 1}:row ${lineCount + 1} ${"d".repeat(52)}`);
});
