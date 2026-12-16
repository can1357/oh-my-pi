import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as url from "node:url";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
// Installs the scheme router that decides which reads collapse into the group.
import "@oh-my-pi/pi-coding-agent/internal-urls/router";

import { readArgsCollapseIntoGroup } from "@oh-my-pi/pi-coding-agent/session/transcript/read-tool-group";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";

const ALL_USAGE = new Set(USAGE_ITEMS);
import "../src/ui/styles/tools";
import "../src/ui/styles/transcript/read-group";
import { cfgTuiHyperlinks } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { printRows } from "../src/ui/print-rows";
import { ReadGroup, ReadGroupBlock } from "../src/ui/transcript/read-group";

function extractLinkUris(text: string): string[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;([^\x1b]+)\x1b\\/g)].map(match => match[1]!);
}

function extractLinkTexts(text: string): string[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;[^\x1b]+\x1b\\([\s\S]*?)\x1b\]8;;\x1b\\/g)].map(match =>
		Bun.stripANSI(match[1]!),
	);
}

function addRead(
	group: ReadGroup,
	path: string,
	{
		id = "read",
		text = "contents",
		details,
		raw,
	}: {
		id?: string;
		text?: string;
		details?: unknown;
		raw?: boolean;
	} = {},
) {
	group.updateArgs({ path, raw }, id);
	group.updateResult({ content: [{ type: "text", text }], details }, false, id);
}

function paint(group: ReadGroup) {
	const rendered = printRows(() => ReadGroupBlock({ group })(), 120, {
		hyperlinks: cfgTuiHyperlinks.get(settings) === "always",
	}).join("\n");
	return { rendered, plain: Bun.stripANSI(rendered) };
}

const usage = { input: 1111, output: 11, cacheRead: 0, cacheWrite: 0 };
const time = (second: number) => new Date(2026, 0, 2, 3, 4, second).getTime();
const example = path.resolve("/tmp/example.ts");
const one = path.resolve("/tmp/one.ts");
const two = path.resolve("/tmp/two.ts");
const three = path.resolve("/tmp/three.ts");

const sym = (key: string) => currentTheme().symbols.symbol(key);

describe("read group", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		cfgTuiHyperlinks.clearOverride(settings);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	it("shows a success row without previewing file contents by default", () => {
		const group = new ReadGroup();
		addRead(group, example, { text: "line 1\nline 2\nline 3\nline 4" });
		const { rendered, plain } = paint(group);
		expect(plain).toContain(`${sym("status.success")} Read ${example}`);
		expect(plain).not.toContain("line 1");
		expect(plain.toLowerCase()).not.toContain("ctrl+o");
		expect(rendered).toContain(currentTheme().fg("success", sym("status.success")));
	});

	it("omits successful child glyphs and places each turn's usage under its last path", () => {
		const group = new ReadGroup();
		addRead(group, one, { id: "one" });
		addRead(group, `${two}:1-2,${three}:1-2`, { id: "two" });
		addRead(group, `${two}:3-4`, { id: "three" });
		group.attachUsage(["one"], { usage, durationMs: 1_000, ttftMs: 500, timestamp: time(5), items: ALL_USAGE });
		group.attachUsage(["two", "three"], {
			usage: { ...usage, input: 2222 },
			durationMs: 2_000,
			ttftMs: 600,
			timestamp: time(6),
			items: ALL_USAGE,
		});

		const { plain } = paint(group);
		expect(plain).toContain("Read (3)");
		expect(plain).toContain(`${sym("tree.branch")} ${one}`);
		expect(plain).toContain(`${sym("tree.last")} ${three}`);
		const lines = plain.split("\n");
		const row = (text: string) => lines.findIndex(line => line.includes(text));
		expect(row("2026-01-02 03:04:05")).toBe(row(one) + 1);
		expect(row(two)).toBeGreaterThan(row("2026-01-02 03:04:05"));
		expect(row(three)).toBeGreaterThan(row(two));
		expect(row("2026-01-02 03:04:06")).toBe(row(three) + 1);
		expect(lines.filter(line => line.includes("2026-01-02 03:04:06"))).toHaveLength(1);
	});

	it("splits one argument with comma and semicolon selectors into child rows", () => {
		const group = new ReadGroup();
		addRead(group, `${one}:1-2,${two}:3-4;${three}:5-6`);
		const { plain } = paint(group);
		expect(plain).toContain("Read (3)");
		expect(plain).toContain(`${sym("tree.branch")} ${one}:1-2`);
		expect(plain).toContain(`${sym("tree.branch")} ${two}:3-4`);
		expect(plain).toContain(`${sym("tree.last")} ${three}:5-6`);
	});

	it.each([
		["5-10,20-30", "5-10,20-30"],
		["20:40,85:100", "20-40,85-100"],
	])("keeps multiple ranges (%s) on one file row", (input, printed) => {
		const group = new ReadGroup();
		addRead(group, `${example}:${input}`);
		const { plain } = paint(group);
		expect(plain).toContain(`Read ${example}:${printed}`);
		expect(plain).not.toContain("Read (2)");
		expect(plain).not.toContain("full file");
	});

	it("merges repeated reads of the same file and truncates long selector lists", () => {
		const group = new ReadGroup();
		addRead(group, `${example}:507-605`, { id: "one" });
		addRead(group, `${example}:1070-1194,1210-1240,1270-1274`, { id: "two" });
		const { plain } = paint(group);
		expect(plain.split(example)).toHaveLength(2);
		expect(plain).toContain(`${example}:507-605,1070-1194,…,1270-1274`);
		expect(plain).not.toContain("1210-1240");
	});

	it("uses recovered targets and links supplied by the grouped result (#12123)", () => {
		cfgTuiHyperlinks.override(settings, "always");
		const group = new ReadGroup();
		addRead(group, "src/one.ts src/two.ts", {
			details: {
				displayReadTargets: ["src/one.ts:1-5", "src/two.ts:9-12"],
				displayReadTargetLinks: [one, two],
			},
		});
		const { plain, rendered } = paint(group);
		expect(plain).toContain("Read (2)");
		expect(plain).toContain(`${sym("tree.branch")} src/one.ts:1-5`);
		expect(plain).toContain(`${sym("tree.last")} src/two.ts:9-12`);
		expect(extractLinkUris(rendered)).toEqual(
			expect.arrayContaining([url.pathToFileURL(one).href, url.pathToFileURL(two).href]),
		);
		expect(extractLinkTexts(rendered)).toEqual(expect.arrayContaining(["src/one.ts", "src/two.ts"]));
	});

	it.each([false, true])("marks suffix-corrected reads as warnings (preview %s)", showContentPreview => {
		const group = new ReadGroup({ showContentPreview });
		const from = path.resolve("/tmp/exampl.ts");
		addRead(group, from, { details: { suffixResolution: { from, to: example } } });
		const { plain } = paint(group);
		expect(plain).toContain(sym("status.warning"));
		expect(plain).not.toContain(sym("status.success"));
		expect(plain).toContain("corrected from");
	});

	it("shows the collapsed preview once, followed by its usage line", () => {
		const group = new ReadGroup({ showContentPreview: true });
		const target = `${example}:L10-L20`;
		addRead(group, target, { text: "line 1\nline 2\nline 3\nline 4\nline 5" });
		group.attachUsage(["read"], { usage, durationMs: 1_000, ttftMs: 500, timestamp: time(5), items: ALL_USAGE });
		const { plain } = paint(group);
		expect(plain.split(`Read ${target}`)).toHaveLength(2);
		expect(plain).toContain("line 1");
		expect(plain).toContain("line 3");
		expect(plain).not.toContain("line 4");
		expect(plain).toContain("2 more lines");
		expect(plain.split("2026-01-02 03:04:05")).toHaveLength(2);
		expect(plain.indexOf("2026-01-02 03:04:05")).toBeGreaterThan(plain.indexOf("line 3"));
	});

	it.each([
		[false, { meta: { source: { type: "path", value: example } } }],
		[true, { resolvedPath: example }],
	] as const)(
		"links to the resolved filesystem path, not its selector (preview %s)",
		(showContentPreview, details) => {
			cfgTuiHyperlinks.override(settings, "always");
			const group = new ReadGroup({ showContentPreview });
			addRead(group, "src/example.ts:7-9", { details });
			const { plain, rendered } = paint(group);
			expect(plain).toContain("Read src/example.ts:7-9");
			expect(extractLinkUris(rendered)).toContain(url.pathToFileURL(example).href);
			expect(extractLinkTexts(rendered)).toContain("src/example.ts");
			expect(extractLinkTexts(rendered)).not.toContain("src/example.ts:7-9");
		},
	);

	it("renders Markdown unless raw source was requested, including late args (#15007)", () => {
		const readme = path.resolve("/tmp/README.md");
		const group = new ReadGroup({ showContentPreview: true });
		const result = { text: "# Title\n\nSome **bold** text.", details: { contentType: "text/markdown" } };
		addRead(group, readme, result);
		expect(paint(group).plain).toContain("Some bold text.");
		expect(paint(group).plain).not.toContain("# Title");

		group.updateArgs({ path: readme, raw: true }, "read");
		expect(paint(group).plain).toContain("Some **bold** text.");
		const withSelector = new ReadGroup({ showContentPreview: true });
		addRead(withSelector, `${readme}:raw`, result);
		expect(paint(withSelector).plain).toContain("# Title");
		expect(paint(withSelector).plain).toContain("Some **bold** text.");
	});
});

describe("readArgsCollapseIntoGroup", () => {
	it.each([
		["skill://my-skill"],
		["omp://docs/tools/read.md"],
		["issue://123"],
		["pr://can1357/oh-my-pi/456"],
		["agent://abc"],
		["memory://root"],
		["rule://name"],
		["mcp://server/resource"],
		["local://PLAN.md"],
	])("keeps %s as a full tool execution (not grouped)", target => {
		expect(readArgsCollapseIntoGroup({ path: target })).toBe(false);
		expect(readArgsCollapseIntoGroup({ file_path: target })).toBe(false);
	});

	it.each([[path.resolve("/tmp/example.ts")], ["./relative/path.md"], ["https://example.com/file"], ["help://"]])(
		"collapses %s into the read group",
		target => {
			expect(readArgsCollapseIntoGroup({ path: target })).toBe(true);
			expect(readArgsCollapseIntoGroup({ file_path: target })).toBe(true);
		},
	);

	it("returns false for non-record / missing arguments", () => {
		expect(readArgsCollapseIntoGroup(undefined)).toBe(false);
		expect(readArgsCollapseIntoGroup(null)).toBe(false);
		expect(readArgsCollapseIntoGroup("help://x")).toBe(false);
		expect(readArgsCollapseIntoGroup(["help://x"])).toBe(false);
		expect(readArgsCollapseIntoGroup({})).toBe(false);
		expect(readArgsCollapseIntoGroup({ path: 42 })).toBe(false);
	});
});
