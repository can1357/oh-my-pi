/** @jsxImportSource @oh-my-pi/pi-tui */
/** Guard below the transcript: its badge in the status line, and the reviewer's reason in the approval prompt. */
import { beforeEach, describe, expect, test } from "bun:test";
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import type { StatusLineSettings } from "../../src/modes/view-model/status-line/types";
import { ApprovalDialog, type ApprovalDialogOptions } from "../../src/ui/overlays/panels/approval-dialog";
import { printRows } from "../../src/ui/print-rows";
import { StatusBarPreview } from "../../src/ui/status/composer-facts";
import type { StatusFacts } from "../../src/ui/status/facts";
import { createStatusLine } from "../../src/ui/status/status-line";
import "../../src/ui/styles";
import { initTheme, setTerminalSymbolPreset } from "../../src/ui/theme/service";
import { nativeShell } from "../helpers/native-shell";
import { corpusStatusFacts } from "../ui/status/fixture";

const BAR: StatusLineSettings = { preset: "custom", leftSegments: ["mode"], rightSegments: [], sessionAccent: false };

// Other tests leave their icon set behind.
beforeEach(async () => {
	await setTerminalSymbolPreset(undefined);
	initTheme({ symbolPreset: "unicode" });
});

function rows(view: () => JSXNode, width: number): string[] {
	return printRows(view, width).map(row => stripEscapes(row).trim());
}

describe("the status line's guard badge", () => {
	const facts = (state: Partial<StatusFacts>): StatusFacts => ({ ...corpusStatusFacts(), ...state });

	function bar(state: Partial<StatusFacts>, width = 80): string[] {
		const placement = { bar: "full", gap: false, autocomplete: false } as const;
		const model = { settings: () => BAR, facts: () => facts(state), placement: () => placement };
		return rows(() => createStatusLine(model).preview(undefined), width);
	}

	test.each<[string, Partial<StatusFacts>, RegExp[]]>([
		["is absent outside guard mode", {}, []],
		["is absent beside the plan badge outside guard mode", { plan: true }, [/Plan$/]],
		["shows in guard mode", { guard: { pending: 0 } }, [/^Guard$/]],
		["follows the plan badge", { plan: true, guard: { pending: 0 } }, [/Plan · Guard$/]],
		["counts the reviews in flight", { guard: { pending: 2 } }, [/^Guard reviewing 2$/]],
		["warns without a reviewer", { guard: { pending: 0, unavailable: "no key" } }, [/^\S+ Guard no reviewer$/]],
	])("%s", (_name, state, painted) => {
		expect(bar(state)).toEqual(painted.map(row => expect.stringMatching(row)));
	});

	test.each([4, 16, 26, 30])("shows whole or not at all %i columns wide", width => {
		const state = { plan: true, guard: { pending: 12 } };
		const whole = bar(state);
		expect(whole).toEqual([expect.stringMatching(/Plan · Guard reviewing 12$/)]);
		expect(bar(state, width)).toEqual(Bun.stringWidth(whole[0]!) <= width ? whole : []);
	});

	test("reaches a native client and follows the session", async () => {
		const state = signal(facts({ guard: { pending: 1 } }));
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => <StatusBarPreview settings={() => BAR} facts={state} />);
		const badge = () => ui.node("seg", "mode").p;
		const reviewing = { t: " reviewing 1", s: "dim" };
		expect(badge().spans).toEqual([{ t: "Guard", s: "accent" }, reviewing]);
		expect(badge().title).toContain("second model");
		expect(badge().tone).toBeUndefined();
		state.set(facts({ plan: true, guard: { pending: 0 } }));
		expect(badge().spans).toMatchObject([{ t: "Plan" }, { t: " · " }, { t: "Guard", s: "accent" }]);
		state.set(facts({ guard: { pending: 0, unavailable: "no key for\nthe reviewer" } }));
		const spans = ["Guard", " no reviewer"].map(t => ({ t, s: "warning" }));
		expect(badge()).toMatchObject({ spans, tone: "warning", icon: "warning" });
		expect(badge().title).toEndWith("no key for the reviewer");
	});
});

describe("the approval prompt of an escalated call", () => {
	const REASON = "The user asked to plan the change; applying it to production was not clearly authorized.";
	const LONG_REASON = Array(6).fill(REASON).join(" ");
	const dialog = (options: ApprovalDialogOptions) =>
		ApprovalDialog({ prompt: "Allow tool: bash\nCommand: ls", options, onApprove() {}, onDeny() {} });

	/** The prompt painted at `width`: all its rows, those giving the reviewer's reason, and the key hints. */
	function prompt(width: number, reviewNote?: string) {
		const painted = rows(() => dialog({ reviewNote }), width);
		const at = (label: string) => painted.findIndex(row => row.includes(label));
		const reason = painted.slice(at("Reviewer:"), at("Command:")).map(row => row.slice(1, -1).trim());
		return { painted, reason, hints: painted.at(-2) };
	}

	test.each([
		[120, "Reviewer: Review timed out.", 1],
		[44, `Reviewer: ${REASON}`, 3],
	])("shows the whole reason when it fits in three rows: %i columns, %s", (width, note, height) => {
		const { reason, hints } = prompt(width, note);
		expect(reason).toHaveLength(height);
		expect(reason.join(" ")).toBe(note);
		expect(hints).not.toContain("details");
	});

	test.each([120, 32])("clips a longer reason to three rows and offers the rest, %i columns wide", width => {
		const { painted, reason, hints } = prompt(width, `Reviewer: ${LONG_REASON}`);
		expect(reason).toHaveLength(3);
		expect(reason[2]).toEndWith("…");
		expect(`Reviewer: ${LONG_REASON}`).toStartWith(reason.slice(0, 2).join(" "));
		expect(hints).toContain("details");
		expect(Math.max(...painted.map(row => Bun.stringWidth(row)))).toBeLessThanOrEqual(width);
	});

	test("differs from an ordinary prompt only by one line of plain text", () => {
		const paint = (options: ApprovalDialogOptions) => printRows(() => dialog(options), 60).join("\n");
		const escalated = paint({ reviewNote: "Reviewer: first\nsecond\x1b[2J\x07 third" });
		expect(stripEscapes(escalated)).toContain("Reviewer: first second third");
		expect(stripEscapes(escalated).replace(/.*Reviewer: .*\n/, "")).toBe(stripEscapes(paint({})));
		expect(escalated).not.toMatch(/\x1b\[2J|\x07/);
	});

	test("a native client can expand a clipped reason, even beside a complete shell command", async () => {
		const reviewNote = `Reviewer: ${LONG_REASON}`;
		await using ui = await nativeShell();
		ui.shell.dock.slot("ask").set(() => dialog({ shellCommand: "ls", reviewNote }));
		const reason = () => ui.node("text", "reviewNote").p;
		expect(reason()).toMatchObject({ text: reviewNote, wrap: "word", lines: 3 });
		ui.click("button", "expand");
		expect(reason().lines).toBeUndefined();
		ui.click("button", "expand");
		expect(reason().lines).toBe(3);
	});
});
