/**
 * Status-line segments under pressure: the session name's accent follows the
 * `sessionAccent` setting, the path segment shrinks with its `maxLength`
 * option, and a bar too narrow for every segment drops the model before the
 * working directory.
 */
import { describe, expect, it } from "bun:test";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { composerShape } from "@oh-my-pi/pi-coding-agent/ui/styles/composer/shapes";
import { composerShapePreviewRows } from "@oh-my-pi/pi-coding-agent/ui/styles/overlays/composer-shape-preview";
import { createStatusLine } from "../src/ui/status/status-line";
import type { StatusFacts } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { segmentText, statusFacts, statusText } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

/** The bar in the box composer's top border at `width` cells, plain. */
function borderRows(settings: StatusLineSettings, facts: StatusFacts, width: number): string[] {
	return createRoot(dispose => {
		try {
			const { preview } = createStatusLine({
				settings: () => settings,
				facts: () => facts,
				placement: () => ({ bar: "none", gap: false, autocomplete: false }),
			});
			return paintNode(staticEnvironment(currentTheme()), preview("top-border"), width).rows.map(Bun.stripANSI);
		} finally {
			dispose();
		}
	});
}

describe("status line two-line overflow", () => {
	const modelName = `MODEL_KEPT_ON_LINE2_${"x".repeat(20)}`;
	const facts = statusFacts({
		model: { id: modelName, name: modelName, thinking: false },
		cwd: "/tmp/root/cwdxyz",
		home: "/home/user",
		sessionName: "Right session",
	});
	const base: StatusLineSettings = {
		preset: "custom",
		separator: "none",
		sessionAccent: false,
		transparent: true,
		segmentOptions: {
			model: { showThinkingLevel: false },
			path: { abbreviate: false, maxLength: 32, stripWorkPrefix: false },
		},
	};
	const left: StatusLineSettings = { ...base, leftSegments: ["pi", "model", "path"], rightSegments: [] };

	it("moves the dropped left segment to a second line and stays single-line when wide", () => {
		expect(borderRows(left, facts, 160)).toHaveLength(1);
		const rows = borderRows(left, facts, 50);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toContain("xyz");
		expect(rows[0]).not.toContain(modelName);
		expect(rows[1]).toContain(modelName);
	});

	it("moves popped right segments to a second line, clamped to the requested width", () => {
		const rows = borderRows({ ...base, leftSegments: ["pi"], rightSegments: ["model", "session_name"] }, facts, 30);
		expect(rows).toHaveLength(2);
		expect(rows[0]).not.toContain("MODEL_");
		expect(rows[1]).toContain("MODEL_KEPT");
		expect(rows[1]!.endsWith("…")).toBe(true);
		expect(visibleWidth(rows[1]!)).toBeLessThanOrEqual(30);
	});

	it("frames the second line inside the box and leaves the other shapes alone", () => {
		const status = {
			top: () => ({ content: "line one", width: 8, overflow: "line two" }),
			bottom: () => "",
		};
		const rows = composerShapePreviewRows(currentTheme(), "box", 40, status).map(Bun.stripANSI);
		expect(rows.map(visibleWidth)).toEqual(rows.map(() => 40));
		expect(rows[1]).toMatch(/^│ {2}line two +│$/);
		expect(composerShape("band").overflow).toBeUndefined();
	});
});

describe("status line segments under pressure", () => {
	it("paints the session name with the session accent only when enabled", () => {
		const nameTokens = (sessionAccent: boolean) =>
			(
				segmentView(
					"session_name",
					statusFacts({ sessionName: "Named session" }),
					effectiveStatusSettings({ preset: "custom", sessionAccent }),
				)?.look.pieces ?? []
			).flatMap(piece => ("t" in piece && piece.s ? [piece.s] : []));
		expect(nameTokens(true)).toContain("sessionAccent");
		expect(nameTokens(false)).toContain("accent");
		expect(nameTokens(false)).not.toContain("sessionAccent");
	});

	it("joins the plain bar's segments with the configured separator, a dot for the powerline styles", () => {
		const facts = statusFacts({ sessionName: "Named", usage: { ...statusFacts().usage, cost: 1.5 } });
		const bar = (separator?: StatusLineSettings["separator"]) =>
			statusText({ preset: "custom", leftSegments: [], rightSegments: ["session_name", "cost"], separator }, facts);
		expect(bar()).toMatch(/Named · .*\$1\.50/);
		expect(bar("powerline")).toMatch(/Named · .*\$1\.50/);
		expect(bar("pipe")).toMatch(/Named │ .*\$1\.50/);
		expect(bar("none")).toMatch(/Named {2}\S*\$1\.50/);
	});

	it("truncates the path with an ellipsis, narrowing monotonically down to a visible stub", () => {
		const cwd = "/home/user/omp-overflow-very-long-directory-name-for-testing-abcdef/nested/leaf";
		const pathText = (maxLength: number) =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { maxLength, abbreviate: false, stripWorkPrefix: false } },
			}) ?? "";
		expect(pathText(10)).toContain("…");
		const widths = [200, 40, 20, 10, 4].map(maxLength => visibleWidth(pathText(maxLength)));
		for (let i = 1; i < widths.length; i++) expect(widths[i]).toBeLessThanOrEqual(widths[i - 1]!);
		expect(widths[3]).toBeLessThan(widths[0]!);
		expect(widths[4]).toBeGreaterThan(0);
	});

	it("keeps the head of the path when truncate is end", () => {
		const cwd = "/home/user/monorepo-root/packages/very-long-package-name/src/deeply/nested/leaf";
		const pathText = (truncate?: "start" | "end") =>
			segmentText("path", statusFacts({ cwd, home: "/home/user" }), {
				preset: "custom",
				segmentOptions: { path: { maxLength: 24, abbreviate: false, stripWorkPrefix: false, truncate } },
			}) ?? "";
		const head = pathText("end");
		expect(head).toBe("/home/user/monorepo-roo…");
		expect(head).not.toContain("leaf");
		// Cut in terminal cells, so wide path components stay within maxLength.
		const wide = segmentText("path", statusFacts({ cwd: "/home/user/项目仓库/包/源代码/叶子", home: "/home/user" }), {
			preset: "custom",
			segmentOptions: { path: { maxLength: 16, abbreviate: false, stripWorkPrefix: false, truncate: "end" } },
		});
		expect(wide).toEndWith("…");
		expect(visibleWidth(wide ?? "")).toBeLessThanOrEqual(16);
		const tail = pathText();
		expect(tail).toContain("leaf");
		expect(tail).not.toContain("monorepo-root");
		expect(pathText("start")).toBe(tail);
	});

	it("drops the model segment before the cwd path when both cannot fit", () => {
		const modelName = `MODEL_SHOULD_DROP_${"x".repeat(24)}`;
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["pi", "model", "path"],
			rightSegments: [],
			separator: "none",
			sessionAccent: false,
			transparent: true,
			segmentOptions: {
				model: { showThinkingLevel: false },
				path: { abbreviate: false, maxLength: 32, stripWorkPrefix: false },
			},
		};
		const facts = statusFacts({
			model: { id: modelName, name: modelName, thinking: false },
			cwd: "/tmp/root/cwdxyz",
			home: "/home/user",
		});
		expect(statusText(settings, facts, 160)).toContain(modelName);
		const narrow = statusText(settings, facts, 40);
		expect(narrow).toContain("xyz");
		expect(narrow).not.toContain("MODEL_SHOULD_DROP");
	});
});
