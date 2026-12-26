import { expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TutorCourse } from "../../../src/tutor/course";
import type { TutorToolDetails, TutorToolInput } from "../../../src/tutor/tools/tutor-tool";
import "../../../src/ui/tools";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { plainToolRows } from "./screens";
const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
const course: TutorCourse = {
	id: "tcp",
	topic: "TCP",
	goal: "Explain congestion control",
	target: 4,
	created: "",
	updated: "",
	notes: "",
	preferences: ["Use diagrams"],
	terms: [],
	subskills: [
		{ name: "Slow start", level: 2, group: "Growth" },
		{ name: "Fast recovery", level: 1, group: "Loss" },
		{ name: "Avoidance", level: 0, group: "Growth" },
	],
};
function paint(args: TutorToolInput, details?: TutorToolDetails, width = 48): string[] {
	const call = new ToolCall({ id: "t", name: "tutor", args });
	if (details) call.updateResult({ content: [], details }, false);
	return plainToolRows(call, env, width).filter(Boolean);
}
test("pending level names the step instead of dumping arguments", () => {
	const rows = paint({ op: "level", level: 3, subskill: "Slow start" });
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain("Tutor · level  Slow start → 3");
	expect(rows[0]).not.toContain("{");
});
test("level cards tie evidence to the new level and mark only newly crossed targets", () => {
	for (const [from, to] of [
		[2, 3],
		[3, 4],
		[4, 3],
		[4, 4],
	] as const) {
		const rows = paint(
			{ op: "level" },
			{ op: "level", course, change: { subskill: "Slow start", from, to, because: "Explained window growth" } },
		).join("\n");
		expect(rows).toContain("Slow start");
		expect(rows).toContain(`${from} → ${to} · ${to === 3 ? "does it with help" : "does it alone"}`);
		expect(rows).toContain("Explained window growth");
		expect(rows.includes("Target reached")).toBe(from === 3 && to === 4);
	}
});
test("definition associates a term, its meaning and its introducing skill", () => {
	const rows = paint(
		{ op: "define" },
		{ op: "define", course, term: { term: "ssthresh", meaning: "Slow start threshold", subskill: "Slow start" } },
	).join("\n");
	expect(rows).toContain("ssthresh");
	expect(rows).toContain("Slow start threshold");
	expect(rows).toContain("Introduced in Slow start");
});
test("course outlines group even non-adjacent subskills; creation includes preferences", () => {
	for (const op of ["create", "outline"] as const) {
		const rows = paint({ op }, { op, course }).join("\n");
		expect(rows).toMatch(
			/TCP.*Explain congestion control.*Growth.*2\/5  Slow start.*0\/5  Avoidance.*Loss.*1\/5  Fast recovery/s,
		);
		expect(rows.includes("Use diagrams")).toBe(op === "create");
	}
});
test("folding an outline hides its subskills in the terminal and closes the native card", () => {
	const call = new ToolCall({ id: "outline", name: "tutor", args: { op: "outline" } });
	call.updateResult({ content: [], details: { op: "outline", course } }, false);
	try {
		createRoot(dispose => {
			try {
				const node = ToolBlock({ call });
				if (!isUiNode(node)) throw new Error("Missing outline card");
				expect(node.props()).toMatchObject({ collapsed: false });
				call.toggle(true);
				expect(node.props()).toMatchObject({ collapsed: true });
				const rows = plainToolRows(call, env).filter(Boolean);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toContain("Tutor · outline  TCP");
				call.toggle(false);
				expect(plainToolRows(call, env).join("\n")).toContain("Slow start");
			} finally {
				dispose();
			}
		});
	} finally {
		call.dispose();
	}
});
test("a shadowing tutor extension stays concise even for an outline operation", () => {
	const ctx = createInteractiveModeContext({ session: { hasBuiltInTool: () => false } });
	contextDisplay(ctx).toolActivity.set("concise");
	try {
		const pending = ctx.presentToolCall({
			id: "extension",
			name: "tutor",
			args: { op: "outline" },
			tool: undefined,
			cwd: ".",
		});
		pending.updateResult({ content: [{ type: "text", text: "Extension outline body" }] }, false, "extension");
		expect(renderTranscript(ctx).join("\n")).not.toContain("Extension outline body");
		contextDisplay(ctx).toolActivity.set("detailed");
		expect(renderTranscript(ctx).join("\n")).toContain("Extension outline body");
	} finally {
		ctx.shell.surface.dispose();
	}
});
test("get is a quiet progress summary; notes and preferences stay distinct", () => {
	const rows = paint({ op: "get" }, { op: "get", course });
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain("TCP · 25%");
	for (const op of ["note", "prefer"] as const) {
		const result = paint({ op, text: "Try a diagram" }, { op, course }).join("\n");
		expect(result).toContain(op === "note" ? "Tutor · note" : "Tutor · standing preference");
		expect(result).toContain("Try a diagram");
	}
});
test("narrow cards sanitize hostile text and keep wide glyphs inside their frame", () => {
	const unsafe = "\x1b[31mTCP\t控制\n" + "控制".repeat(52);
	const rows = paint({ op: "outline" }, { op: "outline", course: { ...course, topic: unsafe, goal: unsafe } }, 30);
	expect(rows.join("")).toContain("控制");
	expect(rows.every(row => visibleWidth(row) <= 30 && !/[\t\n]/.test(row))).toBe(true);
});
