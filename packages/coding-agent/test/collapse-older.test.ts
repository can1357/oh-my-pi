/**
 * Collapse older activity: the blocks above the latest prompt fold into one row each; the turn
 * under it, a running card and (for the automatic rule) a card the user opened stay as they are,
 * and Ctrl+O still opens everything.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type NativeNode, type NativeSurface, nativeShell } from "./helpers/native-shell";
import { olderBlocks } from "../src/modes/interactive/collapse-older";
import type { InteractiveModeContext, PendingTool } from "../src/modes/types";
import { initTheme } from "../src/ui/theme/service";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

beforeAll(() => {
	initTheme();
});

describe("olderBlocks", () => {
	const isPrompt = (block: string) => block.startsWith("P");

	it("is every block above the last prompt", () => {
		expect(olderBlocks(["P1", "a", "b", "P2", "c"], isPrompt)).toEqual(["P1", "a", "b"]);
	});

	it("is nothing without a prompt above the current turn", () => {
		expect(olderBlocks(["a", "b"], isPrompt)).toEqual([]);
		expect(olderBlocks(["P1", "a"], isPrompt)).toEqual([]);
		expect(olderBlocks([], isPrompt)).toEqual([]);
	});

	it("keeps blocks before the first prompt (startup notices) older", () => {
		expect(olderBlocks(["n", "P1", "a", "P2"], isPrompt)).toEqual(["n", "P1", "a"]);
	});

	it("with lastTurnOnly is just the turn that became older", () => {
		expect(olderBlocks(["P1", "a", "P2", "b", "c", "P3", "d"], isPrompt, { lastTurnOnly: true })).toEqual([
			"P2",
			"b",
			"c",
		]);
		expect(olderBlocks(["n", "a", "P1"], isPrompt, { lastTurnOnly: true })).toEqual(["n", "a"]);
	});
});

const OUTPUT = Array.from({ length: 6 }, (_, i) => `output-line-${i}`).join("\n");

function prompt(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function bash(ctx: InteractiveModeContext, id: string, done = true): PendingTool {
	const pending = ctx.presentToolCall({
		name: "bash",
		args: { command: `echo ${id}` },
		tool: undefined,
		id,
		cwd: "/",
	});
	pending.setArgsComplete(id);
	pending.setExecutionStarted(id);
	if (done) pending.updateResult({ content: [{ type: "text", text: OUTPUT }], details: {} }, false, id);
	return pending;
}

/** The transcript rows of `pending`'s card (between the command and the next prompt). */
function shows(ctx: InteractiveModeContext, text: string): boolean {
	return renderTranscript(ctx).some(row => row.includes(text));
}

describe("collapse older tool activity", () => {
	it("folds settled cards above the latest prompt to one row and leaves the current turn", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "old");
		ctx.presentMessage(prompt("second"));
		bash(ctx, "new");
		const before = renderTranscript(ctx).filter(row => row.includes("output-line-0")).length;
		expect(before).toBe(2);

		// One member stowed behind one group row: two display units.
		expect(ctx.collapseOlderToolActivity()).toBe(2);
		const rows = renderTranscript(ctx);
		expect(rows.filter(row => row.includes("output-line-0"))).toHaveLength(1);
		expect(rows.some(row => row.includes("echo old"))).toBe(false);
		expect(rows.some(row => row.includes("Worked for"))).toBe(true);
		// Nothing left to fold: a second press changes nothing.
		expect(ctx.collapseOlderToolActivity()).toBe(0);
	});

	it("leaves a card still running alone", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const running = bash(ctx, "slow", false);
		ctx.presentMessage(prompt("second"));
		expect(ctx.collapseOlderToolActivity()).toBe(0);
		running.updateResult({ content: [{ type: "text", text: OUTPUT }], details: {} }, false, "slow");
		// The settled card stows behind the span's group row.
		expect(ctx.collapseOlderToolActivity()).toBe(2);
	});

	it("folds a card the user opened when asked, and Ctrl+O opens it again", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const old = bash(ctx, "old");
		old.call!.toggle(false);
		ctx.presentMessage(prompt("second"));
		expect(ctx.collapseOlderToolActivity()).toBe(2);
		expect(shows(ctx, "output-line-0")).toBe(false);

		ctx.toolOutputExpanded = true;
		expect(shows(ctx, "output-line-5")).toBe(true);
	});

	it("auto rule: a new prompt folds the turn above it, but not a card the user opened", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).autoCollapseOlder.set(true);
		ctx.presentMessage(prompt("first"));
		bash(ctx, "plain");
		const opened = bash(ctx, "opened");
		opened.call!.toggle(false);
		expect(shows(ctx, "output-line-0")).toBe(true);

		ctx.presentMessage(prompt("second"));
		const rows = renderTranscript(ctx);
		// The opened card keeps all its rows; the plain one shows none of its output.
		expect(rows.filter(row => row.includes("output-line-5"))).toHaveLength(1);
		expect(rows.filter(row => row.includes("output-line-0"))).toHaveLength(1);
	});
});

describe("collapse older tool activity over Tern", () => {
	/** The tool node of call `id` as Tern holds it now (anywhere in the session's main region). */
	function card(ui: { surface(): NativeSurface; children(parent: NativeNode): readonly NativeNode[] }, id: string) {
		const stack = [...ui.surface().main];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node.k === "tool" && node.p.key === id) return node;
			stack.push(...ui.children(node));
		}
		throw new Error(`no card ${id}`);
	}

	it("leaves a settled card in the document for Tern's own work fold, and Ctrl+O opens it", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const old = bash(ctx, "old");
		old.call!.toggle(false);
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);
		expect(card(ui, "old").p.collapsed).toBe(false);

		ctx.collapseOlderToolActivity();
		// No fold row of omp's: the card stays, folded, for Tern to group with its run.
		expect(card(ui, "old").p.collapsed).toBe(true);
		expect(ui.surface().main.some(node => node.p.role === "omp.fold-group")).toBe(false);

		ctx.toolOutputExpanded = true;
		ui.surface();
		expect(card(ui, "old").p.collapsed).toBe(false);
	});
});
