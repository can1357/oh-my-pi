import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import "../src/ui/styles/messages";
import { printRows } from "../src/ui/print-rows";
import { ResultCard, type ResultCardProps as Props } from "../src/ui/transcript/messages/result-card";
import { structuredSummary } from "../src/task/report-summary";
import { PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "../src/utils/render-utils";

interface NativeCard {
	readonly k: string;
	readonly p: Record<string, unknown>;
	readonly c: { readonly k: string; readonly p: { readonly text: string } }[];
}

function rows(props: Props): string {
	return Bun.stripANSI(printRows(() => ResultCard(props), 160).join("\n"));
}

/** The native (Tern) card the result describes to. */
function nativeCard(props: Props): NativeCard {
	const env = corpusEnvironment("dark");
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(() => ResultCard(props))();
			return describeTree(node!, env, 100) as NativeCard;
		} finally {
			dispose();
		}
	});
}

const REVIEW = {
	verdict: "clean",
	reviewed_head: "01cdc8ed8d33cfc71afd3930fa3aae9a9764d410",
	checklist: { soundness: "I traced every role-driven switch.", tests: "Covered." },
	findings: [{ id: "R2-N1", severity: "nit" }],
	summary: "The fast-mode layering is sound. Nothing blocks the merge.",
};

const base = { name: "Review11", facts: ["anthropic/claude-opus-5-5", "4m12s"], expanded: false } as const;

describe("result card", () => {
	it("summarizes a structured report by its fields and folds its pretty-printed JSON", () => {
		const props: Props = { ...base, status: "done", report: JSON.stringify(REVIEW) };
		const collapsed = rows(props);
		expect(collapsed).toContain("Review11");
		expect(collapsed).toContain("verdict: clean");
		expect(collapsed).toContain("findings: 1");
		expect(collapsed).toContain("The fast-mode layering is sound.");
		expect(collapsed).not.toContain('"verdict"');
		expect(collapsed).not.toContain("I traced every role-driven switch.");
		const expanded = rows({ ...props, expanded: true });
		expect(expanded).toContain('"verdict": "clean"');
		expect(expanded).toContain('"soundness": "I traced every role-driven switch."');
		const card = nativeCard(props);
		expect(card.k).toBe("card");
		expect(card.p).toMatchObject({
			head: [{ t: "Review11" }, { t: " done" }],
			meta: "anthropic/claude-opus-5-5 · 4m12s",
			status: "done",
			collapsible: true,
			collapsed: true,
			preview: { lines: 2 },
		});
		expect(card.c[0]!.p.text.split("\n")[0]).toContain("verdict: clean");
		expect(card.c[0]!.p.text).toContain('"verdict": "clean"');
	});

	it("leads a text report with its first line that is no heading and folds the whole report as Markdown", () => {
		const report = [
			"## Result",
			"",
			"All gates passed.",
			"",
			...Array.from({ length: 8 }, (_, i) => `- step ${i + 1}`),
		].join("\n");
		const props: Props = { ...base, status: "done", report };
		const collapsed = rows(props);
		expect(collapsed).toContain("All gates passed.");
		expect(collapsed).not.toContain("Result");
		expect(collapsed).not.toContain("step 1");
		const expanded = rows({ ...props, expanded: true });
		expect(expanded).toContain("Result");
		expect(expanded).toContain("step 8");
		const card = nativeCard(props);
		expect(card.p).toMatchObject({ collapsible: true, collapsed: true, preview: { lines: 2 } });
		expect(card.c[0]!.p.text.split("\n")[0]).toBe("All gates passed.");
	});

	it("marks a failed result with its error status and shows a one-line report unfolded", () => {
		const props: Props = { ...base, status: "failed", report: "Build failed: tsc reported 3 errors" };
		const collapsed = rows(props);
		expect(collapsed).toContain("Review11 failed");
		expect(collapsed).toContain("Build failed: tsc reported 3 errors");
		const card = nativeCard(props);
		expect(card.p).toMatchObject({ status: "error", tone: "error", head: [{ t: "Review11" }, { t: " failed" }] });
		expect(card.p.collapsible).toBe(false);
	});

	it("skips a thematic break when it leads a text report with no supplied summary", () => {
		const report = ["## Result", "", "---", "", "All gates passed.", "", "- step 1", "- step 2"].join("\n");
		const collapsed = rows({ ...base, status: "done", report });
		expect(collapsed).toContain("All gates passed.");
		expect(collapsed).not.toContain("---");
	});

	it("shows home paths in a structured summary as ~", () => {
		const report = JSON.stringify({ summary: `Updated ${os.homedir()}/project/config.ts.` });
		const collapsed = rows({ ...base, status: "done", report });
		expect(collapsed).toContain("~/project/config.ts");
		expect(collapsed).not.toContain(`${os.homedir()}/project`);
	});

	it("shows home paths in a supplied summary as ~, over a structured or text report", () => {
		const home = os.homedir();
		const summary = `Output does not match its schema: unexpected property ${home}/project/config.ts`;
		for (const report of [JSON.stringify({ verdict: "clean" }), "All gates passed."]) {
			for (const expanded of [false, true]) {
				const drawn = rows({ ...base, status: "done", report, summary, expanded });
				expect(drawn).toContain("~/project/config.ts");
				expect(drawn).not.toContain(`${home}/project`);
			}
		}
	});

	it("shows home paths in the expanded report as ~, structured or text", () => {
		const home = os.homedir();
		const structured = JSON.stringify({ verdict: "clean", file: `${home}/project/config.ts` });
		const text = ["All gates passed.", "", `- edited ${home}/project/config.ts`].join("\n");
		for (const report of [structured, text]) {
			const expanded = rows({ ...base, status: "done", report, expanded: true });
			expect(expanded).toContain("~/project/config.ts");
			expect(expanded).not.toContain(`${home}/project`);
		}
	});

	it("strips terminal controls from the expanded structured report", () => {
		// JSON escapes C0 controls but leaves C1 ones (CSI, U+009B) literal.
		const report = String.raw`{"verdict":"clean","note":"\u009b2J wiped"}`;
		const expanded = rows({ ...base, status: "done", report, expanded: true });
		expect(expanded).toContain('"note": "2J wiped"');
		expect(expanded).not.toContain("\u009b");
	});

	it("caps a structured summary and the scalars it quotes at the shared truncation lengths", () => {
		const quoted = "q".repeat(TRUNCATE_LENGTHS.SHORT);
		const dropped = "d".repeat(TRUNCATE_LENGTHS.SHORT + 4);
		const summary = structuredSummary({ quoted, dropped, summary: `${"word ".repeat(80)}end.` });
		expect(summary).toContain(`quoted: ${quoted}`);
		expect(summary).not.toContain("dropped");
		expect(summary.length).toBe(TRUNCATE_LENGTHS.SUMMARY);
	});

	it("lists as many facts in a structured summary as the shared preview limit allows", () => {
		const count = PREVIEW_LIMITS.REPORT_FACTS + 2;
		const report = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, i]));
		const summary = structuredSummary(report);
		expect(summary).toContain(`f${PREVIEW_LIMITS.REPORT_FACTS - 1}: ${PREVIEW_LIMITS.REPORT_FACTS - 1}`);
		expect(summary).not.toContain(`f${PREVIEW_LIMITS.REPORT_FACTS}:`);
	});
});
