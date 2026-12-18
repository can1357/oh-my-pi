/**
 * Span-level fold groups: collapse older activity folds each inter-prompt span
 * into one `Worked for <wall time>` row instead of one compact row per
 * card. Prompts, assistant replies and the current turn stay as they are, a
 * running card is never hidden, and the row is a toggle that stays: its own
 * fold control and Ctrl+O return the members under it, folding it again stows
 * them back, and a second collapse never nests a group into another.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import type { SessionContext } from "../src/session/session-context";
import { nativeShell } from "./helpers/native-shell";
import type { InteractiveModeContext, PendingTool } from "../src/modes/types";
import type { TranscriptBlock } from "../src/ui/shell";
import { initTheme } from "../src/ui/theme/service";
import { type ToolCallResult, ToolCall } from "../src/ui/transcript/tool-block";
import {
	type ContextOverrides,
	contextDisplay,
	createInteractiveModeContext,
	renderTranscript,
} from "./helpers/interactive-mode-context";

beforeAll(() => {
	initTheme();
});

const OUTPUT = Array.from({ length: 6 }, (_, i) => `output-line-${i}`).join("\n");

function prompt(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}
function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	} as AssistantMessage;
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
	if (done) pending.updateResult({ content: [{ type: "text", text: outputOf(id) }], details: {} }, false, id);
	return pending;
}

/**
 * A card's unique output. Assertions key on it, not on the command's rendering:
 * shell visualization restates a command semantically (an `echo` draws as the
 * `print` it is), while output rows show exactly when the card's body draws.
 */
function outputOf(id: string): string {
	return Array.from({ length: 6 }, (_, i) => `out-${id}-line-${i}`).join("\n");
}

function reads(ctx: InteractiveModeContext, id: string): PendingTool {
	const group = ctx.presentReadGroup();
	group.updateArgs({ path: `/tmp/${id}.ts` }, id);
	group.updateResult({ content: [{ type: "text", text: "file body" }], details: {} }, false, id);
	group.seal();
	return group;
}

/** Whether `pending`'s block is in the drawn list (a stowed fold member is not). */
function drawn(ctx: InteractiveModeContext, pending: PendingTool): boolean {
	return ctx.shell.transcript.indexOf(pending.block) >= 0;
}

function shows(ctx: InteractiveModeContext, text: string): boolean {
	return renderTranscript(ctx).some(row => row.includes(text));
}

function foldRows(ctx: InteractiveModeContext): string[] {
	return renderTranscript(ctx).filter(row => row.includes("Worked for"));
}

describe("fold groups", () => {
	it("folds a turn's cards, reads and notices into exactly one row while prompts stay", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		bash(ctx, "two");
		reads(ctx, "r1");
		ctx.presentMessage(prompt("second"));
		bash(ctx, "new");

		ctx.collapseOlderToolActivity();
		const rows = foldRows(ctx);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain(" · 3 steps");
		// The prompts and the current turn's card stay; the folded output is gone.
		expect(shows(ctx, "first")).toBe(true);
		expect(shows(ctx, "second")).toBe(true);
		expect(renderTranscript(ctx).filter(row => row.includes("out-new-line-0"))).toHaveLength(1);
		expect(renderTranscript(ctx).filter(row => row.includes("out-one-line-0"))).toHaveLength(0);
		// The row carries the span's wall time.
		expect(rows[0]).toMatch(/Worked for \d/);
	});

	it("restores the members in original order on Ctrl+O, the row staying as the toggle", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		bash(ctx, "two");
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		expect(foldRows(ctx)).toHaveLength(1);
		expect(shows(ctx, "out-one-line-0")).toBe(false);

		ctx.toolOutputExpanded = true;
		// The row keeps standing (it is the span's toggle); both cards draw under it,
		// the first above the second.
		expect(foldRows(ctx)).toHaveLength(1);
		const rows = renderTranscript(ctx);
		const rowAt = rows.findIndex(row => row.includes("Worked for"));
		const one = rows.findIndex(row => row.includes("out-one-line-0"));
		const two = rows.findIndex(row => row.includes("out-two-line-0"));
		expect(one).toBeGreaterThan(rowAt);
		expect(two).toBeGreaterThan(one);
	});

	it("folding the row again stows the members back behind it", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		expect(foldRows(ctx)).toHaveLength(1);
		toggleFoldRow(ctx, false);
		expect(drawn(ctx, card)).toBe(true);
		expect(foldRows(ctx)).toHaveLength(1);
		// The same row folds the span again.
		toggleFoldRow(ctx, true);
		expect(foldRows(ctx)).toHaveLength(1);
		expect(drawn(ctx, card)).toBe(false);
	});

	it("restores the members when the group row itself is unfolded, keeping the row", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		expect(foldRows(ctx)).toHaveLength(1);
		toggleFoldRow(ctx, false);
		expect(foldRows(ctx)).toHaveLength(1);
		expect(drawn(ctx, card)).toBe(true);
	});

	it("never folds an assistant reply: it stays visible and splits the span's runs", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		ctx.presentAssistant(reply("the answer")).finalized.set(true);
		bash(ctx, "two");
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		// Two rows, one per run of activity around the reply; the reply's prose shows.
		expect(foldRows(ctx)).toHaveLength(2);
		expect(foldRows(ctx).every(row => row.includes(" · 1 step"))).toBe(true);
		expect(shows(ctx, "the answer")).toBe(true);
	});

	it("folds one live agent run of tool-only requests into one row, the requests uncounted", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		for (const id of ["one", "two", "three"]) {
			// Each request carries only its call: a reply with nothing of its own to show.
			const request = ctx.presentAssistant(undefined);
			request.message.set({ ...reply(""), content: [] } as AssistantMessage);
			request.finalized.set(true);
			bash(ctx, id);
		}
		ctx.presentAssistant(reply("all done")).finalized.set(true);
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		expect(foldRows(ctx)).toHaveLength(1);
		expect(foldRows(ctx)[0]).toMatch(/^• Worked for (\d+\.\ds|\d+m \d\ds) · 3 steps$/);
		expect(shows(ctx, "all done")).toBe(true);
	});

	it("the automatic rule keeps a group the user expanded open; the user's action refolds it", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).autoCollapseOlder.set(true);
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		expect(foldRows(ctx)).toHaveLength(1);

		toggleFoldRow(ctx, false);
		expect(drawn(ctx, card)).toBe(true);
		// A new prompt's automatic collapse leaves the expanded span open.
		ctx.presentMessage(prompt("third"));
		expect(foldRows(ctx)).toHaveLength(1);
		expect(drawn(ctx, card)).toBe(true);
		// The user's collapse action folds it again.
		ctx.collapseOlderToolActivity();
		expect(foldRows(ctx)).toHaveLength(1);
		expect(drawn(ctx, card)).toBe(false);
	});

	it("never hides a card that is still running", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "done");
		const running = bash(ctx, "slow", false);
		bash(ctx, "after");
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		// The running card stays visible (its block is still drawn, not stowed),
		// and no group row claims it; what folds goes behind one row per run.
		expect(ctx.shell.transcript.indexOf(running.block)).toBeGreaterThanOrEqual(0);
		const rows = foldRows(ctx);
		expect(rows.length).toBeGreaterThanOrEqual(1);
		// Once it settles, the next collapse takes it too.
		running.updateResult({ content: [{ type: "text", text: outputOf("slow") }], details: {} }, false, "slow");
		ctx.collapseOlderToolActivity();
		expect(shows(ctx, "out-slow-line-0")).toBe(false);
	});

	it("auto rule: a new prompt folds only the turn that became older", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).autoCollapseOlder.set(true);
		ctx.presentMessage(prompt("first"));
		bash(ctx, "older");
		ctx.presentMessage(prompt("second"));
		// The first turn folded behind one row; the second turn is untouched.
		expect(foldRows(ctx)).toHaveLength(1);
		expect(renderTranscript(ctx).filter(row => row.includes("out-older-line-0"))).toHaveLength(0);

		bash(ctx, "current");
		expect(shows(ctx, "out-current-line-0")).toBe(true);
		ctx.presentMessage(prompt("third"));
		// Now the second turn folded too: two rows, one per span.
		expect(foldRows(ctx)).toHaveLength(2);
	});

	it("a parent's IRC message mid-turn neither ends the turn nor splits its row", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).autoCollapseOlder.set(true);
		ctx.presentMessage(prompt("first"));
		bash(ctx, "before");
		ctx.presentMessage({
			role: "user",
			content: "keep going",
			parentIrc: { from: "Main", body: "keep going" },
			timestamp: 1,
		} as AgentMessage);
		// No turn ended: nothing folded yet.
		expect(foldRows(ctx)).toHaveLength(0);
		bash(ctx, "after");
		ctx.presentMessage(prompt("second"));
		const rows = foldRows(ctx);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain(" · 3 steps");
	});

	it("does not nest groups on a second collapse", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		bash(ctx, "two");
		ctx.presentMessage(prompt("third"));

		ctx.collapseOlderToolActivity();
		const once = foldRows(ctx);
		expect(once).toHaveLength(2);
		ctx.collapseOlderToolActivity();
		// Same rows, same count: no group swallowed another.
		expect(foldRows(ctx)).toHaveLength(2);
		expect(foldRows(ctx)[0]).toContain(" · 1 step");
	});

	it("keeps a card the user opened visible under the automatic rule", () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).autoCollapseOlder.set(true);
		ctx.presentMessage(prompt("first"));
		bash(ctx, "plain");
		const opened = bash(ctx, "opened");
		opened.call!.toggle(false);
		expect(shows(ctx, "out-opened-line-0")).toBe(true);

		ctx.presentMessage(prompt("second"));
		// The opened card keeps its rows; the plain one hides behind the group row.
		expect(shows(ctx, "out-opened-line-0")).toBe(true);
		expect(shows(ctx, "out-plain-line-0")).toBe(false);
		expect(foldRows(ctx)).toHaveLength(1);
	});
});

describe("fold group lifecycle", () => {
	it("truncate at the span start disposes the stowed members with the row", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		const first = ctx.shell.transcript.blocks()[0]!;
		ctx.shell.transcript.truncate(first);
		expect(card.block.node.disposed).toBe(true);
	});

	it("retain dropping the row disposes its members; nothing leaks live blocks", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		const blocks = ctx.shell.transcript.blocks();
		ctx.shell.transcript.retain(new Set([blocks[blocks.length - 1]!]));
		expect(card.block.node.disposed).toBe(true);
		expect(ctx.shell.transcript.blocks()).toHaveLength(1);
	});

	it("clear disposes the stowed members", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		ctx.shell.transcript.clear();
		expect(card.block.node.disposed).toBe(true);
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
	});

	it("a rebuild commit disposes the stowed members with the shown blocks", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		ctx.shell.transcript.stage();
		ctx.shell.transcript.commit();
		expect(card.block.node.disposed).toBe(true);
	});

	it("a preserving commit keeps the group intact", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		ctx.shell.transcript.stage();
		ctx.shell.transcript.commit({ preserve: true });
		expect(card.block.node.disposed).toBe(false);
		expect(foldRows(ctx)).toHaveLength(1);
	});

	it("a truncate above the span keeps the group and its members live", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const card = bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		const blocks = ctx.shell.transcript.blocks();
		ctx.shell.transcript.truncate(blocks[blocks.length - 1]!);
		expect(card.block.node.disposed).toBe(false);
		expect(foldRows(ctx)).toHaveLength(1);
	});

	it("removing a stowed member disposes it and drops it from the group", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const stale = bash(ctx, "stale");
		bash(ctx, "kept");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		// A displaced snapshot (a superseded todo, a finished wait poll) goes while stowed.
		ctx.shell.transcript.remove(stale.block);
		expect(stale.block.node.disposed).toBe(true);
		expect(foldRows(ctx)).toEqual([expect.stringContaining(" · 1 step")]);
		ctx.toolOutputExpanded = true;
		expect(shows(ctx, "out-stale-line-0")).toBe(false);
		expect(shows(ctx, "out-kept-line-0")).toBe(true);
	});

	it("removing the only stowed member ends its group", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const only = bash(ctx, "only");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		ctx.shell.transcript.remove(only.block);
		expect(only.block.node.disposed).toBe(true);
		expect(foldRows(ctx)).toHaveLength(0);
	});

	it("removing a member of an open group while a rebuild is staged takes it off the shown list", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const gone = bash(ctx, "gone");
		bash(ctx, "kept");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		ctx.toolOutputExpanded = true;
		ctx.shell.transcript.stage();
		ctx.shell.transcript.remove(gone.block);
		ctx.shell.transcript.commit({ preserve: true });
		expect(gone.block.node.disposed).toBe(true);
		expect(drawn(ctx, gone)).toBe(false);
	});

	it("removing a stowed member redraws a row already in scrollback with the new breakdown", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const stale = bash(ctx, "stale");
		bash(ctx, "kept");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		const row = foldRow(ctx).block;
		// Only the row reached scrollback; the stowed member has no rows there.
		let replays = 0;
		const host = {
			retired: (node: UiNode) => node === row.node,
			contentInHistory: (node: UiNode) => node === row.node,
			replayHistory: () => replays++,
			redescribe: () => {},
			renew: () => {},
		};
		ctx.shell.transcript.attach(host);
		Object.defineProperty(ctx.shell, "host", { value: host, configurable: true });
		try {
			ctx.shell.transcript.remove(stale.block);
			expect(foldRows(ctx)).toEqual([expect.stringContaining(" · 1 step")]);
			expect(replays).toBe(1);
		} finally {
			ctx.shell.transcript.attach(undefined);
		}
	});

	it("a span parked for a focus switch comes back folded, and a dropped park takes its members", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const one = bash(ctx, "one");
		bash(ctx, "two");
		ctx.presentMessage(prompt("second"));
		ctx.collapseOlderToolActivity();
		const transcript = ctx.shell.transcript;
		transcript.stage();
		transcript.commit({ parkExcept: new Set() });
		transcript.unpark();
		expect(foldRows(ctx)).toHaveLength(1);
		expect(drawn(ctx, one)).toBe(false);

		transcript.stage();
		transcript.commit({ parkExcept: new Set() });
		transcript.dropParked();
		expect(one.block.node.disposed).toBe(true);
	});
});

describe("streaming into a folded span", () => {
	it("a backgrounded card folded while frames stream neither breaks nor loses them", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const pending = bash(ctx, "bg");
		pending.parkAsBackground();
		ctx.presentMessage(prompt("second"));

		ctx.collapseOlderToolActivity();
		expect(foldRows(ctx)).toHaveLength(1);

		pending.updateResult(
			{ content: [{ type: "text", text: outputOf("bg") + "\nlate-frame" }], details: {} },
			true,
			"bg",
		);
		pending.updateResult(
			{ content: [{ type: "text", text: outputOf("bg") + "\nlate-frame-2" }], details: {} },
			true,
			"bg",
		);

		ctx.toolOutputExpanded = true;
		expect(shows(ctx, "late-frame-2")).toBe(true);
		toggleFoldRow(ctx, true);
		expect(foldRows(ctx)).toHaveLength(1);
		expect(shows(ctx, "late-frame-2")).toBe(false);
	});
});

describe("the row's step count", () => {
	it("counts the steps in Tern's own idiom", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		bash(ctx, "two");
		reads(ctx, "r1");
		ctx.presentMessage(prompt("second"));
		bash(ctx, "new");

		ctx.collapseOlderToolActivity();
		const row = foldRows(ctx)[0]!;
		expect(row).toContain("Worked for");
		expect(row).toContain(" · 3 steps");
	});
});

describe("Tern's own work fold", () => {
	it("gets no span fold row natively: the cards stay, folded, carrying their access", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		const edit = ctx.presentToolCall({
			name: "edit",
			args: { path: "src/a.ts", i: "Fixing the export" },
			tool: undefined,
			id: "e1",
			cwd: "/",
		});
		edit.setArgsComplete("e1");
		edit.setExecutionStarted("e1");
		edit.updateResult(
			{ content: [{ type: "text", text: "ok" }], details: { diff: "-1│a\n+1│b", firstChangedLine: 1 } },
			false,
			"e1",
		);
		reads(ctx, "r1");
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);

		ctx.collapseOlderToolActivity();
		ui.surface();
		const nodes = [...ui.tern.doc(ui.sf).nodes.values()];
		expect(nodes.filter(node => node.p.role === "omp.fold-group")).toEqual([]);
		const tools = nodes.filter(node => node.k === "tool");
		expect(tools.map(node => node.p.key)).toEqual(expect.arrayContaining(["one", "e1"]));
		expect(tools).toHaveLength(3);
		expect(tools.find(node => node.p.key === "one")!.p.collapsed).toBe(true);
		expect(tools.find(node => node.p.key === "e1")!.p).toMatchObject({
			intent: "Fixing the export",
			access: "write",
		});
		expect(tools.find(node => node.p.name === "read")!.p).toMatchObject({ access: "read" });
	});

	it("keeps each tucked call one of main's own children, where Tern's work fold reads it", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		reads(ctx, "r1");
		bash(ctx, "two");
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);

		// Tucked, the calls draw compact; packed into one gapless column they would be nested
		// calls, which Tern's fold never folds.
		ctx.collapseOlderToolActivity();
		expect(ui.surface().main.map(node => node.p.role)).toEqual([
			"omp.user",
			"omp.tool.bash",
			"omp.tool.read",
			"omp.tool.bash",
			"omp.user",
		]);
	});

	it("gets write access only from calls that changed files", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("change things"));
		const settle = (id: string, name: string, args: unknown, result: ToolCallResult): void => {
			const pending = ctx.presentToolCall({ name, args, tool: undefined, id, cwd: "/" });
			pending.setArgsComplete(id);
			pending.setExecutionStarted(id);
			pending.updateResult(result, false, id);
		};
		const rewrite = { ops: [{ pat: "a($A)", out: "b($A)" }], paths: ["src/a.ts"] };
		const rewritten = (applied: boolean): ToolCallResult => ({
			content: [{ type: "text", text: "src/a.ts\n-1│a(x)\n+1│b(x)" }],
			details: { applied, totalReplacements: 1, filesTouched: 1, displayContent: "src/a.ts\n-1│a(x)\n+1│b(x)" },
		});
		settle("proposed", "ast_edit", rewrite, rewritten(false));
		settle("applied", "ast_edit", rewrite, rewritten(true));
		settle(
			"failed-edit",
			"edit",
			{ path: "src/a.ts" },
			{
				content: [{ type: "text", text: "oldText not found in src/a.ts" }],
				details: { diff: "", errorKind: "no_match" },
				isError: true,
			},
		);
		settle(
			"edited",
			"edit",
			{ path: "src/a.ts" },
			{
				content: [{ type: "text", text: "ok" }],
				details: { diff: "-1│a(x)\n+1│b(x)", firstChangedLine: 1 },
			},
		);
		settle(
			"failed-write",
			"write",
			{ path: "src/b.ts", content: "b" },
			{
				content: [{ type: "text", text: "EACCES: permission denied" }],
				isError: true,
			},
		);
		settle("written", "write", { path: "src/b.ts", content: "b" }, { content: [{ type: "text", text: "ok" }] });
		await using ui = await nativeShell(ctx.shell);
		ui.surface();

		const access = Object.fromEntries(
			[...ui.tern.doc(ui.sf).nodes.values()]
				.filter(node => node.k === "tool")
				.map(node => [node.p.key, node.p.access ?? "none"]),
		);
		expect(access).toEqual({
			proposed: "none",
			applied: "write",
			"failed-edit": "none",
			edited: "write",
			"failed-write": "none",
			written: "write",
		});
	});

	it("gets no read access from a step whose reads all failed", async () => {
		const ctx = createInteractiveModeContext();
		await using ui = await nativeShell(ctx.shell);
		ctx.presentMessage(prompt("read a missing file"));
		const group = ctx.presentReadGroup();
		group.updateArgs({ path: "src/missing.ts" }, "rm");
		group.updateResult({ content: [{ type: "text", text: "ENOENT" }], details: {}, isError: true }, false, "rm");
		group.seal();
		ui.surface();

		const reads = [...ui.tern.doc(ui.sf).nodes.values()].filter(node => node.k === "tool");
		expect(reads).toHaveLength(1);
		expect(reads[0]!.p.access).toBeUndefined();
	});

	it("gets consecutive reads as one step naming their files, with their time and read access", async () => {
		const ctx = createInteractiveModeContext();
		await using ui = await nativeShell(ctx.shell);
		ctx.presentMessage(prompt("read both"));
		const group = ctx.presentReadGroup();
		const start = 2_000_000;
		group.updateArgs({ path: "src/a.ts", i: "Reading a.ts" }, "ra", start);
		group.updateArgs({ path: "src/b.ts:1-20", i: "Reading b.ts" }, "rb", start + 100);
		group.updateResult({ content: [{ type: "text", text: "a" }], details: {}, timestamp: start + 300 }, false, "ra");
		group.updateResult({ content: [{ type: "text", text: "b" }], details: {}, timestamp: start + 800 }, false, "rb");
		group.seal();
		ctx.presentAssistant(reply("read")).finalized.set(true);
		ui.surface();

		const reads = [...ui.tern.doc(ui.sf).nodes.values()].filter(node => node.k === "tool");
		expect(reads).toHaveLength(1);
		expect(reads[0]!.p).toMatchObject({ name: "read", intent: "a.ts, b.ts", took: 800, access: "read" });
	});

	it("keeps the turn's usage line when the reply carrying it shows nothing else", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		// The turn ends on a request that only thought: its usage line is all it draws.
		const end = ctx.presentAssistant(undefined);
		end.message.set({
			...reply(""),
			content: [{ type: "thinking", thinking: "nothing to add" }],
		} as AssistantMessage);
		end.finalized.set(true);
		end.turnUsage.set({ elapsedMs: 50, input: 1200, output: 300, cost: 0 });
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);
		ctx.collapseOlderToolActivity();
		ui.surface();
		const roles = [...ui.tern.doc(ui.sf).nodes.values()].map(node => node.p.role);
		expect(roles).not.toContain("omp.fold-group");
		expect(roles).toContain("omp.turn.usage");
	});
});

describe("honest elapsed times", () => {
	it("a card's elapsed covers the thinking gap before its execution start", () => {
		let clock = 1_000;
		const call = new ToolCall({ id: "c1", name: "bash", args: { command: "echo hi" }, now: () => clock });
		// The card's block mounts; the model thinks for five seconds before execution starts.
		call.recordMount();
		clock += 5_000;
		call.setArgsComplete();
		call.setExecutionStarted();
		clock += 2_000;
		call.updateResult({ content: [{ type: "text", text: "hi" }], details: {} }, false);
		// 7s from mount to settle, not only the 2s of execution.
		expect(call.state().elapsedMs).toBe(7_000);
	});

	it("without a recorded mount the elapsed measures execution start to settle", () => {
		let clock = 1_000;
		const call = new ToolCall({ id: "c2", name: "bash", args: {}, now: () => clock });
		call.setExecutionStarted();
		clock += 2_000;
		call.updateResult({ content: [{ type: "text", text: "hi" }], details: {} }, false);
		expect(call.state().elapsedMs).toBe(2_000);
	});

	it("a live card's elapsed runs from its mount, not from its streaming message's start", () => {
		const ctx = createInteractiveModeContext();
		// The live call carries its streaming message's time: the model thought for 20s before the call arrived.
		const pending = ctx.presentToolCall({
			name: "bash",
			args: { command: "echo hi" },
			tool: undefined,
			id: "live",
			cwd: "/",
			timestamp: Date.now() - 20_000,
		});
		pending.setArgsComplete("live");
		pending.setExecutionStarted("live");
		pending.updateResult({ content: [{ type: "text", text: "hi" }], details: {} }, false, "live");
		expect(pending.call?.state().elapsedMs).toBeLessThan(20_000);
	});

	it("the span wall time runs from the first member's mount to the last member's settle", () => {
		const ctx = createInteractiveModeContext();
		try {
			setSystemTime(new Date(1_000_000));
			ctx.presentMessage(prompt("first"));
			const one = bash(ctx, "one", false);
			setSystemTime(new Date(1_004_000));
			one.updateResult({ content: [{ type: "text", text: outputOf("one") }], details: {} }, false, "one");
			const two = bash(ctx, "two", false);
			setSystemTime(new Date(1_009_000));
			two.updateResult({ content: [{ type: "text", text: outputOf("two") }], details: {} }, false, "two");
			// The collapse comes a minute after the last settle: none of that wait counts.
			setSystemTime(new Date(1_069_000));
			ctx.presentMessage(prompt("second"));
			ctx.collapseOlderToolActivity();
			expect(foldRows(ctx)).toEqual([expect.stringContaining("Worked for 9.0s · 2 steps")]);
		} finally {
			setSystemTime();
		}
	});
});

/** The transcript's fold group row: its block and the `omp.fold-group` card node inside it. */
function foldRow(ctx: InteractiveModeContext): { readonly block: TranscriptBlock; readonly node: UiNode } {
	for (const block of ctx.shell.transcript.blocks()) {
		const stack = [block.node];
		while (stack.length > 0) {
			const node = stack.pop()!;
			const props = node.props();
			if ("role" in props && props.role === "omp.fold-group") return { block, node };
			stack.push(...node.children());
		}
	}
	throw new Error("no fold group row");
}

/** Toggle the transcript's fold group row the way its own fold control would (`collapsed` the new state). */
function toggleFoldRow(ctx: InteractiveModeContext, collapsed: boolean): void {
	foldRow(ctx).node.handlers.onToggle?.(collapsed, { type: "toggle", key: "", collapsed });
}

describe("span times across a transcript replay", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterAll(() => {
		resetSettingsForTest();
	});

	/** A day ago: a rebuild's own clock is far from every recorded time. */
	const T = Date.now() - 86_400_000;
	const call = (id: string, name: string, args: Record<string, unknown>) =>
		({ type: "toolCall", id, name, arguments: args }) as const;
	function turn(content: AssistantMessage["content"], timestamp: number, stopReason = "toolUse"): AssistantMessage {
		return { ...reply(""), content, stopReason, timestamp } as AssistantMessage;
	}
	function result(id: string, toolName: string, timestamp: number): AgentMessage {
		return {
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [{ type: "text", text: OUTPUT }],
			isError: false,
			timestamp,
		} as AgentMessage;
	}
	/** Replay `activity` between two prompts, collapse, and return the fold rows. */
	function replayFold(activity: AgentMessage[], overrides?: ContextOverrides): string[] {
		const ctx = createInteractiveModeContext(overrides);
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({
			messages: [
				{ ...prompt("first"), timestamp: T } as AgentMessage,
				...activity,
				turn([{ type: "text", text: "all done" }], T + 200_000, "stop"),
				{ ...prompt("second"), timestamp: T + 300_000 } as AgentMessage,
			],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		} as unknown as SessionContext);
		ctx.collapseOlderToolActivity();
		return renderTranscript(ctx).filter(row => row.startsWith("• Worked"));
	}

	it("one agent run of tool-only requests folds into one row spanning the whole run", () => {
		const rows = replayFold([
			turn([call("b1", "bash", { command: "ls" })], T + 1_000),
			result("b1", "bash", T + 61_000),
			turn([call("b2", "bash", { command: "pwd" })], T + 62_000),
			result("b2", "bash", T + 121_000),
			turn([call("b3", "bash", { command: "id" })], T + 122_000),
			result("b3", "bash", T + 181_000),
		]);
		// The tool-only requests ride in the row unseen: they are no activity of their own.
		expect(rows).toEqual(["• Worked for 3m 00s · 3 steps"]);
	});

	it("a replayed read group ends at its last result, not at the rebuild", () => {
		const rows = replayFold([
			turn([call("r1", "read", { path: "/a.ts" })], T + 1_000),
			result("r1", "read", T + 61_000),
		]);
		expect(rows).toEqual([expect.stringContaining("Worked for 1m 00s · 1 step")]);
	});

	it("a replayed `!` run in the span ends at its recorded time, not at the rebuild", () => {
		const rows = replayFold([
			turn([call("b1", "bash", { command: "ls" })], T + 1_000),
			result("b1", "bash", T + 61_000),
			{
				role: "bashExecution",
				command: "git status",
				output: "clean",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: T + 90_000,
			} as AgentMessage,
		]);
		expect(rows).toEqual([expect.stringContaining("Worked for 1m 29s")]);
	});

	it("a replayed read the turn's error answered ends with that turn, not at the rebuild", () => {
		const rows = replayFold([
			{
				...turn([call("r1", "read", { path: "/a.ts" })], T + 1_000, "error"),
				errorMessage: "overloaded",
				duration: 4_000,
			} as AssistantMessage,
		]);
		expect(rows).toEqual([expect.stringContaining("Worked for 4.0s · 1 step")]);
	});

	it("a replayed call the turn's error answered ends with that turn, not at the rebuild", () => {
		const rows = replayFold([
			{
				...turn([call("b1", "bash", { command: "ls" })], T + 1_000, "error"),
				errorMessage: "overloaded",
				duration: 4_000,
			} as AssistantMessage,
		]);
		expect(rows).toEqual([expect.stringContaining("Worked for 4.0s")]);
	});

	it("a replayed background call ends when it returned, not at its job's last frame", () => {
		const job = (state: string) => ({ async: { state, jobId: "job-1" } });
		const rows = replayFold(
			[
				turn([call("j1", "bash", { command: "sleep 600" })], T + 1_000),
				{ ...result("j1", "bash", T + 61_000), details: job("running") } as AgentMessage,
			],
			{
				viewSession: {
					activeToolExecutionUpdates: () => [
						{
							type: "tool_execution_update",
							toolCallId: "j1",
							toolName: "bash",
							args: {},
							partialResult: { content: [{ type: "text", text: OUTPUT }], details: job("completed") },
						},
					],
				},
			},
		);
		expect(rows).toEqual([expect.stringContaining("Worked for 1m 00s · 1 step")]);
	});
});
