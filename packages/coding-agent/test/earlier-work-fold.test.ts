/**
 * Folded turns (`Worked for 4m 05s · N turns`): under the automatic rule, settled turns above the
 * `display.autoCollapseKeepTurns` most recent prompts fold into one row standing for
 * whole turns (prompts, span rows and replies). The row grows as turns age, a turn
 * still running or ended by an error stays drawn, and the row opens like any fold.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { Settings } from "../src/config/settings";
import { cfgDisplayAutoCollapseKeepTurns } from "../src/modes/settings";
import type { InteractiveModeContext, PendingTool } from "../src/modes/types";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import type { SessionContext } from "../src/session/session-context";
import { initTheme } from "../src/ui/theme/service";
import { nativeShell } from "./helpers/native-shell";
import {
	type ContextOverrides,
	contextDisplay,
	createInteractiveModeContext,
	renderTranscript,
} from "./helpers/interactive-mode-context";

beforeAll(() => {
	initTheme();
});

function prompt(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		stopReason,
		...(stopReason === "error" ? { errorMessage: text } : {}),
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

function outputOf(id: string): string {
	return Array.from({ length: 4 }, (_, i) => `out-${id}-line-${i}`).join("\n");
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

/** One whole turn: its prompt, a settled card and a final answer. */
function turn(ctx: InteractiveModeContext, name: string): void {
	ctx.presentMessage(prompt(`prompt-${name}`));
	bash(ctx, name);
	ctx.presentAssistant(reply(`answer-${name}`)).finalized.set(true);
}

function autoCtx(keep: number, overrides?: ContextOverrides): InteractiveModeContext {
	const ctx = createInteractiveModeContext(overrides);
	contextDisplay(ctx).autoCollapseOlder.set(true);
	contextDisplay(ctx).autoCollapseKeepTurns.set(keep);
	return ctx;
}

function shows(ctx: InteractiveModeContext, text: string): boolean {
	return renderTranscript(ctx).some(row => row.includes(text));
}

/** A folded-turns row: Tern's `Worked for <time>` head (`Worked` untimed), then its turn count. */
const TURNS_ROW = /• Worked(?: for [^·]+)? · \d+ turns?\b/;

function earlierRows(ctx: InteractiveModeContext): string[] {
	return renderTranscript(ctx).filter(row => TURNS_ROW.test(row));
}

/** The fold rows' toggle nodes (span rows and folded-turns rows), in transcript order. */
function foldNodes(ctx: InteractiveModeContext): UiNode[] {
	const rows: UiNode[] = [];
	for (const block of ctx.shell.transcript.blocks()) {
		const stack = [block.node];
		while (stack.length > 0) {
			const node = stack.pop()!;
			const props = node.props();
			if ("role" in props && props.role === "omp.fold-group") rows.push(node);
			stack.push(...node.children());
		}
	}
	return rows;
}

/** The folded-turns rows' toggle nodes, in transcript order. */
function earlierNodes(ctx: InteractiveModeContext): UiNode[] {
	return foldNodes(ctx).filter(node => {
		const props = node.props();
		return (
			"term" in props &&
			typeof props.term === "object" &&
			props.term !== null &&
			"detail" in props.term &&
			typeof props.term.detail === "string" &&
			/^\d+ turns?$/.test(props.term.detail)
		);
	});
}

function toggle(node: UiNode, collapsed: boolean): void {
	node.handlers.onToggle?.(collapsed, { type: "toggle", key: "", collapsed });
}

/** Counts the list lookups and edits `ctx`'s transcript serves from here on. */
function countListWork(ctx: InteractiveModeContext): { count: number } {
	const transcript = ctx.shell.transcript;
	const work = { count: 0 };
	const insertAt = transcript.insertAt.bind(transcript);
	const detach = transcript.detach.bind(transcript);
	const indexOf = transcript.indexOf.bind(transcript);
	transcript.insertAt = (index, block) => {
		work.count++;
		insertAt(index, block);
	};
	transcript.detach = block => {
		work.count++;
		return detach(block);
	};
	transcript.indexOf = block => {
		work.count++;
		return indexOf(block);
	};
	return work;
}

describe("folded turns", () => {
	it("folds the turns above the kept ones into one row that grows as turns age", () => {
		const ctx = autoCtx(2);
		turn(ctx, "one");
		turn(ctx, "two");
		turn(ctx, "three");
		expect(earlierRows(ctx)).toHaveLength(1);
		expect(earlierRows(ctx)[0]).toContain("1 turn");
		ctx.presentMessage(prompt("prompt-four"));

		let rows = earlierRows(ctx);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("2 turns");
		// Whole turns stow: their prompts and answers too; the kept turns stay as they are.
		expect(shows(ctx, "prompt-one")).toBe(false);
		expect(shows(ctx, "answer-two")).toBe(false);
		expect(shows(ctx, "prompt-three")).toBe(true);
		expect(shows(ctx, "answer-three")).toBe(true);
		expect(shows(ctx, "prompt-four")).toBe(true);

		bash(ctx, "four");
		ctx.presentMessage(prompt("prompt-five"));
		// The next aged turn joins the same row instead of starting a second one.
		rows = earlierRows(ctx);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("3 turns");
		expect(shows(ctx, "prompt-three")).toBe(false);
	});

	it("grows the row in place: aging a turn costs the same however many turns the row holds", () => {
		const ctx = autoCtx(1);
		for (const name of ["one", "two", "three"]) turn(ctx, name);
		const work = countListWork(ctx);
		turn(ctx, "four");
		const early = work.count;
		expect(earlierRows(ctx)[0]).toContain("3 turns");
		for (let i = 0; i < 30; i++) turn(ctx, `more-${i}`);
		work.count = 0;
		turn(ctx, "last");
		expect(earlierRows(ctx)[0]).toContain("34 turns");
		// The aged turn's blocks join the folded row: nothing it already stows returns to the list.
		expect(work.count).toBe(early);
	});

	it("stays off without the automatic rule or with no turns to keep", () => {
		const manual = createInteractiveModeContext();
		contextDisplay(manual).autoCollapseKeepTurns.set(1);
		for (const name of ["one", "two", "three"]) turn(manual, name);
		manual.collapseOlderToolActivity();
		expect(earlierRows(manual)).toHaveLength(0);
		expect(shows(manual, "prompt-one")).toBe(true);

		const never = autoCtx(0);
		for (const name of ["one", "two", "three"]) turn(never, name);
		expect(earlierRows(never)).toHaveLength(0);
		expect(shows(never, "answer-one")).toBe(true);
	});

	it("rejects a turn count that is not a whole number instead of folding the latest turns", async () => {
		using dir = TempDir.createSync("@omp-earlier-work-");
		const config = dir.join("overlay.yml");
		for (const keep of [2.5, -1]) {
			await Bun.write(config, YAML.stringify({ display: { autoCollapseKeepTurns: keep } }));
			await expect(Settings.loadIsolated({ inMemory: true, configFiles: [config] })).rejects.toThrow(
				"Turns kept unfolded",
			);
		}
		expect(() => cfgDisplayAutoCollapseKeepTurns.override(Settings.isolated(), 1.5)).toThrow("Turns kept unfolded");
	});

	it("a turn ended by an error or still running stays drawn and splits the run", () => {
		const ctx = autoCtx(1);
		turn(ctx, "one");
		ctx.presentMessage(prompt("prompt-two"));
		ctx.presentAssistant(reply("provider exploded", "error")).finalized.set(true);
		ctx.presentMessage(prompt("prompt-three"));
		const slow = bash(ctx, "slow", false);
		turn(ctx, "four");
		ctx.presentMessage(prompt("prompt-five"));

		// One row above the failed turn, one between the running turn and the kept one.
		expect(earlierRows(ctx)).toHaveLength(2);
		expect(shows(ctx, "prompt-one")).toBe(false);
		expect(shows(ctx, "prompt-two")).toBe(true);
		expect(shows(ctx, "provider exploded")).toBe(true);
		expect(shows(ctx, "prompt-three")).toBe(true);
		expect(ctx.shell.transcript.indexOf(slow.block)).toBeGreaterThanOrEqual(0);
		expect(shows(ctx, "prompt-four")).toBe(false);

		// Once the card settles, the next prompt folds its turn and merges the rows around it.
		slow.updateResult({ content: [{ type: "text", text: outputOf("slow") }], details: {} }, false, "slow");
		ctx.presentMessage(prompt("prompt-six"));
		const rows = earlierRows(ctx);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toContain("1 turn");
		expect(rows[1]).toContain("3 turns");
		expect(shows(ctx, "prompt-two")).toBe(true);
		expect(shows(ctx, "prompt-three")).toBe(false);
	});

	it("opens to its turns in order; the automatic rule leaves it open and the collapse key refolds it", () => {
		const ctx = autoCtx(1);
		turn(ctx, "one");
		turn(ctx, "two");
		ctx.presentMessage(prompt("prompt-three"));
		expect(earlierRows(ctx)[0]).toContain("2 turns");

		toggle(earlierNodes(ctx)[0]!, false);
		const rows = renderTranscript(ctx);
		const at = (text: string) => rows.findIndex(row => row.includes(text));
		expect(at("prompt-one")).toBeGreaterThan(rows.findIndex(row => TURNS_ROW.test(row)));
		expect(at("answer-one")).toBeGreaterThan(at("prompt-one"));
		expect(at("prompt-two")).toBeGreaterThan(at("answer-one"));
		// The turns' own span rows stay folded inside.
		expect(shows(ctx, "out-one-line-0")).toBe(false);

		ctx.presentMessage(prompt("prompt-four"));
		expect(shows(ctx, "prompt-one")).toBe(true);
		expect(shows(ctx, "prompt-three")).toBe(true);

		ctx.collapseOlderToolActivity();
		expect(earlierRows(ctx)).toHaveLength(1);
		expect(earlierRows(ctx)[0]).toContain("3 turns");
		expect(shows(ctx, "prompt-one")).toBe(false);
	});

	it("Ctrl+O opens the row and the span rows inside it", () => {
		const ctx = autoCtx(1);
		turn(ctx, "one");
		ctx.presentMessage(prompt("prompt-two"));
		expect(shows(ctx, "prompt-one")).toBe(false);

		ctx.toolOutputExpanded = true;
		const rows = renderTranscript(ctx);
		const at = (text: string) => rows.findIndex(row => row.includes(text));
		expect(at("prompt-one")).toBeGreaterThanOrEqual(0);
		expect(at("out-one-line-0")).toBeGreaterThan(at("prompt-one"));
		expect(at("prompt-two")).toBeGreaterThan(at("out-one-line-0"));
	});

	it("folding the row again also closes a span row the user opened inside it", () => {
		const ctx = autoCtx(1);
		ctx.presentMessage(prompt("prompt-one"));
		const card = bash(ctx, "one");
		ctx.presentAssistant(reply("answer-one")).finalized.set(true);
		const drawn = () => ctx.shell.transcript.indexOf(card.block) >= 0;
		ctx.presentMessage(prompt("prompt-two"));
		toggle(earlierNodes(ctx)[0]!, false);
		// The span row of turn one, now drawn under the open folded-turns row.
		const span = foldNodes(ctx).find(node => !earlierNodes(ctx).includes(node));
		expect(span).toBeDefined();
		toggle(span!, false);
		expect(drawn()).toBe(true);

		toggle(earlierNodes(ctx)[0]!, true);
		expect(shows(ctx, "prompt-one")).toBe(false);
		expect(drawn()).toBe(false);
		// Reopened, the turn comes back in order with its span folded again.
		toggle(earlierNodes(ctx)[0]!, false);
		const rows = renderTranscript(ctx);
		const at = (text: string) => rows.findIndex(row => row.includes(text));
		expect(at("prompt-one")).toBeGreaterThan(rows.findIndex(row => TURNS_ROW.test(row)));
		expect(at("answer-one")).toBeGreaterThan(at("prompt-one"));
		expect(at("prompt-two")).toBeGreaterThan(at("answer-one"));
		expect(drawn()).toBe(false);
	});

	it("a span row the user opened before its turn aged folds with the turn", () => {
		const ctx = autoCtx(2);
		ctx.presentMessage(prompt("prompt-one"));
		const card = bash(ctx, "one");
		ctx.presentAssistant(reply("answer-one")).finalized.set(true);
		const drawn = () => ctx.shell.transcript.indexOf(card.block) >= 0;
		ctx.presentMessage(prompt("prompt-two"));
		expect(earlierNodes(ctx)).toHaveLength(0);
		const span = foldNodes(ctx)[0];
		expect(span).toBeDefined();
		toggle(span!, false);
		expect(drawn()).toBe(true);

		bash(ctx, "two");
		ctx.presentMessage(prompt("prompt-three"));
		expect(earlierRows(ctx)[0]).toContain("1 turn");
		// Opened, closed and opened again, the turn shows its span row folded over the card.
		for (const collapsed of [false, true, false]) toggle(earlierNodes(ctx)[0]!, collapsed);
		expect(shows(ctx, "prompt-one")).toBe(true);
		expect(drawn()).toBe(false);

		// A later row absorbing this one keeps the card behind the span row too.
		toggle(earlierNodes(ctx)[0]!, true);
		ctx.presentMessage(prompt("prompt-four"));
		expect(earlierRows(ctx)[0]).toContain("2 turns");
		toggle(earlierNodes(ctx)[0]!, false);
		expect(shows(ctx, "prompt-one")).toBe(true);
		expect(drawn()).toBe(false);
	});

	it("removing the last card of a span row it stows drops that row from the turn", () => {
		const ctx = autoCtx(1);
		ctx.presentMessage(prompt("prompt-one"));
		const card = bash(ctx, "one");
		ctx.presentAssistant(reply("answer-one")).finalized.set(true);
		ctx.presentMessage(prompt("prompt-two"));
		expect(earlierRows(ctx)[0]).toContain("1 turn");

		// A displaced snapshot goes while stowed behind its span row, itself behind the folded-turns row.
		ctx.shell.transcript.remove(card.block);
		expect(card.block.node.disposed).toBe(true);
		// Opened, the turn draws no leftover span row standing for nothing.
		toggle(earlierNodes(ctx)[0]!, false);
		expect(shows(ctx, "prompt-one")).toBe(true);
		expect(foldNodes(ctx)).toHaveLength(1);
		expect(renderTranscript(ctx).filter(row => row.includes("• Worked") && !TURNS_ROW.test(row))).toEqual([]);
	});

	it.each([
		["a rebuild", (ctx: InteractiveModeContext) => ctx.shell.transcript.retain(new Set())],
		["a session clear", (ctx: InteractiveModeContext) => ctx.shell.transcript.clear()],
		["a rewind", (ctx: InteractiveModeContext) => ctx.shell.transcript.truncate(ctx.shell.transcript.blocks()[0]!)],
		[
			"a staged replay",
			(ctx: InteractiveModeContext) => {
				ctx.shell.transcript.stage();
				ctx.shell.transcript.commit();
			},
		],
	])("%s drops the span rows the row stows along with it", (_name, drop) => {
		const ctx = autoCtx(1);
		turn(ctx, "one");
		turn(ctx, "two");
		// The row grows once: the drop takes the turn it took in too.
		ctx.presentMessage(prompt("prompt-three"));
		expect(earlierRows(ctx)).toEqual([expect.stringContaining("2 turns")]);

		drop(ctx);
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
		// Nothing the dropped row stood for comes back when Ctrl+O opens what is left.
		ctx.toolOutputExpanded = true;
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
		expect(shows(ctx, "out-one-line-0")).toBe(false);
		expect(shows(ctx, "out-two-line-0")).toBe(false);
	});

	it("reaches Tern as one collapsed fold card standing for the turns", async () => {
		const ctx = autoCtx(1);
		turn(ctx, "one");
		turn(ctx, "two");
		ctx.presentMessage(prompt("prompt-three"));
		await using ui = await nativeShell(ctx.shell);
		ui.surface();
		const cards = [...ui.tern.doc(ui.sf).nodes.values()].filter(
			node => (node.p as { role?: string }).role === "omp.fold-group",
		);
		const earlier = cards.find(node => /^\d+ turns?$/.test((node.p as { meta?: string }).meta ?? ""));
		expect(earlier).toBeDefined();
		const props = earlier!.p as { meta?: string; collapsed?: boolean; head?: { t: string }[] };
		expect(props.head?.[0]?.t).toMatch(/^Worked(?: for .+)?$/);
		expect(props.meta).toBe("2 turns");
		expect(props.collapsed).toBe(true);
		expect([...ui.tern.doc(ui.sf).nodes.values()].some(node => node.k === "tool")).toBe(false);
	});

	it("tells Tern the grown count once another turn joins the row", async () => {
		const ctx = autoCtx(1);
		turn(ctx, "one");
		turn(ctx, "two");
		ctx.presentMessage(prompt("prompt-three"));
		await using ui = await nativeShell(ctx.shell);
		ui.surface();
		bash(ctx, "three");
		ctx.presentAssistant(reply("answer-three")).finalized.set(true);
		ctx.presentMessage(prompt("prompt-four"));
		ui.surface();
		const metas = [...ui.tern.doc(ui.sf).nodes.values()].flatMap(node =>
			typeof node.p.meta === "string" && /^\d+ turns?$/.test(node.p.meta) ? [node.p.meta] : [],
		);
		expect(metas).toEqual([expect.stringContaining("3 turns")]);
	});

	it("keeps a subagent's assignment drawn above the row when its view replays", () => {
		const ctx = autoCtx(3, { focusedAgentId: "0-Worker" });
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const assignment = {
			role: "user",
			content: Array.from({ length: 40 }, (_, i) => `assignment-line-${i}`).join("\n"),
			attribution: "agent",
			timestamp: 1,
		} as AgentMessage;
		const turns = ["one", "two", "three", "four"].flatMap(name => [
			prompt(`prompt-${name}`),
			reply(`answer-${name}`),
		]);
		// Opening a subagent's view replays its session, folding turn by turn.
		helpers.renderSessionContext({ messages: [assignment, reply("answer-input"), ...turns] } as SessionContext);

		const rows = renderTranscript(ctx);
		const input = rows.findIndex(row => row.includes("assignment-line-0"));
		expect(earlierRows(ctx)).toHaveLength(1);
		expect(earlierRows(ctx)[0]).toContain("2 turns");
		expect(input).toBeGreaterThanOrEqual(0);
		expect(input).toBeLessThan(rows.findIndex(row => TURNS_ROW.test(row)));
		expect(shows(ctx, "answer-input")).toBe(false);
		expect(shows(ctx, "prompt-one")).toBe(false);
		// The kept turns count from the end, the open one included.
		for (const name of ["two", "three", "four"]) expect(shows(ctx, `answer-${name}`)).toBe(true);
	});

	it("folds a prompt the agent sends mid-history with its turn in the main session's view", () => {
		const ctx = autoCtx(3);
		turn(ctx, "one");
		// An MCP resource-update batch: a user-role prompt the agent sends, not synthetic.
		ctx.presentMessage({
			role: "user",
			content: [{ type: "text", text: "[MCP notification] 1 resource(s) updated" }],
			attribution: "agent",
			timestamp: 1,
		} as AgentMessage);
		ctx.presentAssistant(reply("answer-notification")).finalized.set(true);
		for (const name of ["two", "three", "four"]) turn(ctx, name);
		ctx.presentMessage(prompt("prompt-five"));

		const rows = earlierRows(ctx);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("3 turns");
		expect(shows(ctx, "[MCP notification]")).toBe(false);
		expect(shows(ctx, "answer-notification")).toBe(false);
		expect(shows(ctx, "prompt-two")).toBe(false);
		expect(shows(ctx, "prompt-three")).toBe(true);
	});
});
