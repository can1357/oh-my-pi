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
import { ToolCall } from "../src/ui/transcript/tool-block";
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
		expect(rows[0]).toContain("Bash ×2");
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
		expect(foldRows(ctx).every(row => row.includes("Bash ×1"))).toBe(true);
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
		expect(foldRows(ctx)[0]).toMatch(/^• Worked for \d+(\.\d)?m?s · Bash ×3$/);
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
		expect(rows[0]).toContain("Bash ×2");
		expect(rows[0]).toContain("IRC ×1");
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
		expect(foldRows(ctx)[0]).toContain("Bash ×1");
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
		expect(foldRows(ctx)).toEqual([expect.stringContaining("Bash ×1")]);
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
		};
		ctx.shell.transcript.attach(host);
		Object.defineProperty(ctx.shell, "host", { value: host, configurable: true });
		try {
			ctx.shell.transcript.remove(stale.block);
			expect(foldRows(ctx)).toEqual([expect.stringContaining("Bash ×1")]);
			expect(replays).toBe(1);
		} finally {
			ctx.shell.transcript.attach(undefined);
		}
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

	it("over Tern, streaming frames into a stowed member emit no invalid document ops", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const pending = bash(ctx, "bg");
		pending.parkAsBackground();
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);

		ctx.collapseOlderToolActivity();
		ui.surface();
		pending.updateResult({ content: [{ type: "text", text: outputOf("bg") + "\nlate" }], details: {} }, true, "bg");
		ui.surface();
		ctx.toolOutputExpanded = true;
		ui.surface();
		const tools = [...ui.tern.doc(ui.sf).nodes.values()].filter(node => node.k === "tool");
		expect(tools).toHaveLength(1);
	});
});

describe("the fold row over Tern", () => {
	it("the fold card carries no terminal-style text child natively", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);
		ctx.collapseOlderToolActivity();
		ui.surface();
		let fold: { c?: string[] } | undefined;
		for (const node of ui.tern.doc(ui.sf).nodes.values()) {
			if ((node.p as { role?: string }).role === "omp.fold-group") fold = node as { c?: string[] };
		}
		expect(fold).toBeDefined();
		expect(fold!.c ?? []).toHaveLength(0);
	});
});

describe("the row's breakdown", () => {
	it("names the kinds with counts in Tern's own fold idiom", () => {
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
		expect(row).toContain("Bash ×2");
		expect(row).toContain("Read ×1");
	});

	it("sends the breakdown as the card meta over Tern", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		reads(ctx, "r1");
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);
		ctx.collapseOlderToolActivity();
		ui.surface();
		let row: { p: Record<string, unknown> } | undefined;
		for (const [, doc] of ui.tern.docs)
			for (const node of doc.nodes.values())
				if ((node.p as { role?: string }).role === "omp.fold-group") row = node as { p: Record<string, unknown> };
		expect(row).toBeDefined();
		expect(String(row!.p.meta)).toContain("Bash ×1");
		expect(String(row!.p.meta)).toContain("Read ×1");
	});
});

describe("fold groups over Tern", () => {
	it("members leave the native document and unfold re-adds them", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		bash(ctx, "two");
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);
		const tools = () => {
			let n = 0;
			for (const [, doc] of ui.tern.docs) for (const node of doc.nodes.values()) if (node.k === "tool") n++;
			return n;
		};
		const foldGroup = () => {
			for (const [, doc] of ui.tern.docs)
				for (const node of doc.nodes.values())
					if ((node.p as { role?: string }).role === "omp.fold-group") return node;
			return undefined;
		};
		expect(tools()).toBe(2);

		ctx.collapseOlderToolActivity();
		ui.surface();
		expect(tools()).toBe(0);
		const row = foldGroup();
		expect(row).toBeDefined();
		expect((row!.p as { head?: { t: string }[] }).head?.[0]?.t).toContain("Worked for");

		// Unfolding through the presenter (the Ctrl+O path) re-adds the member cards
		// under the row, which stays as the span's toggle.
		ctx.toolOutputExpanded = true;
		ui.surface();
		expect(tools()).toBe(2);
		expect(foldGroup()).toBeDefined();
		expect((foldGroup()!.p as { collapsed?: boolean }).collapsed).toBe(false);

		// Tern reports the row folded again; the members leave the document once more.
		ui.send({ ev: "toggle", sf: ui.sf, id: foldGroup()!.id, collapsed: true });
		ui.surface();
		expect(tools()).toBe(0);
		expect((foldGroup()!.p as { collapsed?: boolean }).collapsed).toBe(true);
	});

	it("the row's native fold toggle opens the span and folds it again", async () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		bash(ctx, "one");
		ctx.presentMessage(prompt("second"));
		await using ui = await nativeShell(ctx.shell);
		ctx.collapseOlderToolActivity();
		ui.surface();
		const row = () => {
			for (const [, doc] of ui.tern.docs)
				for (const node of doc.nodes.values())
					if ((node.p as { role?: string }).role === "omp.fold-group") return node;
			return undefined;
		};
		expect(row()).toBeDefined();
		// Tern reports the fold toggle; the span opens and its card comes back.
		ui.send({ ev: "toggle", sf: ui.sf, id: row()!.id, collapsed: false });
		ui.surface();
		const tools = [...ui.tern.doc(ui.sf).nodes.values()].filter(node => node.k === "tool");
		expect(tools).toHaveLength(1);
		// Folding the row again stows the card: the row is a toggle, not a one-shot
		// (the row's wire id moves with the members, so the fresh one addresses it).
		ui.send({ ev: "toggle", sf: ui.sf, id: row()!.id, collapsed: true });
		ui.surface();
		expect([...ui.tern.doc(ui.sf).nodes.values()].filter(node => node.k === "tool")).toHaveLength(0);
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
		const roles = [...ui.tern.doc(ui.sf).nodes.values()].map(node => (node.p as { role?: string }).role);
		expect(roles).toContain("omp.fold-group");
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
			expect(foldRows(ctx)).toEqual([expect.stringContaining("Worked for 9.0s · Bash ×2")]);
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
		return renderTranscript(ctx).filter(row => /Worked for|Folded/.test(row));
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
		expect(rows).toEqual(["• Worked for 3m · Bash ×3"]);
	});

	it("a replayed read group ends at its last result, not at the rebuild", () => {
		const rows = replayFold([
			turn([call("r1", "read", { path: "/a.ts" })], T + 1_000),
			result("r1", "read", T + 61_000),
		]);
		expect(rows).toEqual([expect.stringContaining("Worked for 1m · Read ×1")]);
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
		expect(rows).toEqual([expect.stringContaining("Worked for 1m29s")]);
	});

	it("a replayed read the turn's error answered ends with that turn, not at the rebuild", () => {
		const rows = replayFold([
			{
				...turn([call("r1", "read", { path: "/a.ts" })], T + 1_000, "error"),
				errorMessage: "overloaded",
				duration: 4_000,
			} as AssistantMessage,
		]);
		expect(rows).toEqual([expect.stringContaining("Worked for 4.0s · Read ×1")]);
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
		expect(rows).toEqual([expect.stringContaining("Worked for 1m · Bash ×1")]);
	});
});
