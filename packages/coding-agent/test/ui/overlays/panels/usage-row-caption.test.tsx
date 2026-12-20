/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The usage row's step caption (`display.stepSummaries`): a caption that lands after the row
 * is mounted sits on its own line above the unchanged metrics, in the terminal and natively.
 */
import { describe, expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { UsageRow } from "../../../../src/ui/overlays/panels/usage-row";
import { STEP_SUMMARY_MARKER } from "../../../../src/utils/caption";
import { USAGE_ITEMS } from "../../../../src/modes/view-model/overlays/usage-row";
import { nodeText } from "../../../helpers/transcript-text";

const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });
const USAGE = { input: 100, output: 500, cacheRead: 0, cacheWrite: 0 };
const STAMP = new Date(2026, 0, 1, 18, 5, 9).getTime();
const ALL_USAGE = new Set(USAGE_ITEMS);

interface Tree {
	readonly k: string;
	readonly p?: { role?: string; spans?: readonly { s?: string; t: string }[] };
	readonly c?: readonly Tree[];
}

function mount() {
	const summary = signal<string | undefined>(undefined);
	const holder = createRoot(
		() =>
			(
				<col>
					{
						(
							<UsageRow
								usage={USAGE}
								durationMs={2000}
								ttftMs={900}
								timestamp={STAMP}
								summary={summary}
								items={ALL_USAGE}
							/>
						) as JSXNode
					}
				</col>
			) as unknown,
	) as UiNode;
	const block = (): UiNode => {
		const child = holder.children()[0];
		if (!isUiNode(child)) throw new Error("usage row must be one node");
		return child;
	};
	return { summary, block, native: () => describeTree(block(), env) as Tree };
}

describe("usage row step caption", () => {
	test("TTFT and throughput share a wrapping text run when the metrics exceed a narrow pane", () => {
		const { native } = mount();
		const spans = native().c?.[0]?.p?.spans;
		const text = spans?.map(span => span.t).join("") ?? "";
		expect(Bun.stringWidth(text)).toBeGreaterThan(50);
		expect(text).toContain("ttft 0.9s · 250.0 tok/s");
	});

	test("a late caption sits on its own line above the unchanged metrics", () => {
		const { summary, block, native } = mount();
		const metrics = native();
		expect(metrics.p?.role).toBe("omp.usage.turn");
		const ansiMetrics = nodeText(block()).split("\n");

		summary.set("Fixed the add operator in calc.py");
		const captioned = native();
		expect(captioned.k).toBe("col");
		expect(captioned.p?.role).toBe("omp.usage.step");
		const [caption, row] = captioned.c ?? [];
		expect(caption?.p?.spans).toEqual([
			{ s: "accent", t: `${STEP_SUMMARY_MARKER} ` },
			{ s: "muted em", t: "Fixed the add operator in calc.py" },
		]);
		expect(row).toEqual(metrics);

		const lines = nodeText(block()).split("\n");
		expect(lines).toHaveLength(ansiMetrics.length + 1);
		expect(lines[1]?.trim()).toBe(`${STEP_SUMMARY_MARKER} Fixed the add operator in calc.py`);
		expect(lines.slice(2)).toEqual(ansiMetrics.slice(1));
	});

	test("a caption is painted as one display-safe line, cut to the caption width", () => {
		const { summary, block } = mount();

		summary.set("Ran\x1b[31m the\ntests\x07");
		const lines = nodeText(block()).split("\n");
		expect(lines[1]?.trim()).toBe(`${STEP_SUMMARY_MARKER} Ran the tests`);

		summary.set("word ".repeat(60));
		const long = nodeText(block(), 200).split("\n");
		expect(long[1]?.trim().length).toBeLessThanOrEqual(122);
		expect(long).toHaveLength(3);

		// A pane narrower than the caption still gets one caption row, cut with an ellipsis.
		summary.set(undefined);
		const metricsOnly = nodeText(block(), 40).split("\n");
		summary.set("word ".repeat(60));
		const narrow = nodeText(block(), 40).split("\n");
		expect(narrow).toHaveLength(metricsOnly.length + 1);
		expect(narrow[1]?.trimEnd().endsWith("…")).toBe(true);
		expect(narrow.slice(2)).toEqual(metricsOnly.slice(1));
	});

	test("a row without a caption paints only its metrics", () => {
		const { block, native } = mount();
		expect(native().p?.role).toBe("omp.usage.turn");
		expect(nodeText(block()).split("\n")).toHaveLength(2);
	});
});
