/**
 * Tool runs: back-to-back `wait` polls and IRC sends fold under one row
 * (`Waiting ×3 · 2m`, `IRC ×3 · Main, Reviewer`) while the run's newest call
 * stays drawn. Prose between calls, a failed call, a call still running and a
 * call already in scrollback end the run; a later span fold takes the row in
 * like the calls it stands for.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import type { InteractiveModeContext, PendingTool } from "../src/modes/types";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

beforeAll(() => {
	initTheme();
});

function prompt(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function reply(text: string, thinking?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [...(thinking ? [{ type: "thinking", thinking }] : []), ...(text ? [{ type: "text", text }] : [])],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		stopReason: "toolUse",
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

/** A model request that carried only thinking before its call. */
function thought(ctx: InteractiveModeContext, text: string): void {
	ctx.presentAssistant(reply("", text)).finalized.set(true);
}

function call(
	ctx: InteractiveModeContext,
	spec: { name: string; args: Record<string, unknown>; id: string; at: number },
	result?: { text: string; details: unknown; isError?: boolean },
): PendingTool {
	const pending = ctx.presentToolCall({
		name: spec.name,
		args: spec.args,
		tool: undefined,
		id: spec.id,
		cwd: "/",
		timestamp: spec.at,
	});
	pending.setArgsComplete(spec.id);
	pending.setExecutionStarted(spec.id);
	if (result)
		pending.updateResult(
			{
				content: [{ type: "text", text: result.text }],
				details: result.details,
				...(result.isError ? { isError: true } : {}),
			},
			false,
			spec.id,
		);
	return pending;
}

function poll(ctx: InteractiveModeContext, id: string, minute: number, done = true): PendingTool {
	return call(
		ctx,
		{ name: "wait", args: { jobs: [id] }, id, at: minute * 60_000 },
		done
			? {
					text: `job ${id} finished`,
					details: { jobs: [{ id: `job-${id}`, status: "completed", label: `label-${id}` }] },
				}
			: undefined,
	);
}

function send(ctx: InteractiveModeContext, id: string, to: string, outcome = "delivered"): PendingTool {
	return call(
		ctx,
		{ name: "write", args: { path: `agent://${to}`, content: `note ${id}` }, id, at: 1_000 },
		{
			text: outcome,
			details: { message: { to, receipts: [{ to, outcome }] } },
			...(outcome === "failed" ? { isError: true } : {}),
		},
	);
}

function drawn(ctx: InteractiveModeContext, pending: PendingTool): boolean {
	return ctx.shell.transcript.indexOf(pending.block) >= 0;
}

function rows(ctx: InteractiveModeContext, text: string): string[] {
	return renderTranscript(ctx).filter(row => row.includes(text));
}

/** A small terminal drawing the context's transcript; `replays` counts scrollback rewrites it asked for. */
function attachTerminal(ctx: InteractiveModeContext) {
	const transcript = ctx.shell.transcript;
	const term = createTestTerminal(() => ({ main: transcript.nodes }), {
		columns: 80,
		rows: 8,
		separator: transcript.separator,
	});
	let replays = 0;
	transcript.attach({
		retired: node => term.backend.retired(node),
		contentInHistory: node => term.backend.contentInHistory(node),
		replayHistory: () => replays++,
		redescribe: () => {},
	});
	return {
		term,
		replays: () => replays,
		[Symbol.dispose]() {
			transcript.attach(undefined);
			term.dispose();
		},
	};
}

describe("tool run folds", () => {
	it("folds a wait loop under one row and keeps the newest poll drawn", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		const first = poll(ctx, "a", 0);
		thought(ctx, "still going");
		const second = poll(ctx, "b", 5);
		thought(ctx, "one more");
		const third = poll(ctx, "c", 19);

		expect(drawn(ctx, first)).toBe(false);
		expect(drawn(ctx, second)).toBe(false);
		expect(drawn(ctx, third)).toBe(true);
		const folded = rows(ctx, "Waiting ×");
		expect(folded).toHaveLength(1);
		expect(folded[0]).toContain("Waiting ×3 · 19m");
	});

	it("folds IRC sends under one row naming each recipient once", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("relay"));
		const first = send(ctx, "s1", "Main");
		const second = send(ctx, "s2", "Reviewer");
		const latest = send(ctx, "s3", "Main");

		expect(drawn(ctx, first)).toBe(false);
		expect(drawn(ctx, second)).toBe(false);
		expect(drawn(ctx, latest)).toBe(true);
		const folded = rows(ctx, "IRC ×");
		expect(folded).toHaveLength(1);
		expect(folded[0]).toContain("IRC ×3 · Main, Reviewer");
	});

	it("keeps prose, failures and running calls out of a run", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		const beforeProse = send(ctx, "s1", "Main");
		ctx.presentAssistant(reply("Told Main; now the reviewer.")).finalized.set(true);
		const failed = send(ctx, "s2", "Reviewer", "failed");
		const afterFailure = send(ctx, "s3", "Reviewer");

		expect(drawn(ctx, beforeProse)).toBe(true);
		expect(drawn(ctx, failed)).toBe(true);
		expect(drawn(ctx, afterFailure)).toBe(true);
		expect(rows(ctx, "IRC ×")).toHaveLength(0);

		const running = poll(ctx, "a", 0, false);
		const next = poll(ctx, "b", 1);
		expect(drawn(ctx, running)).toBe(true);
		expect(drawn(ctx, next)).toBe(true);
		expect(rows(ctx, "Waiting ×")).toHaveLength(0);
	});

	it("leaves a wait loop next to IRC sends as two runs", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		send(ctx, "s1", "Main");
		send(ctx, "s2", "Main");
		poll(ctx, "a", 0);
		poll(ctx, "b", 2);

		expect(rows(ctx, "IRC ×2 · Main")).toHaveLength(1);
		expect(rows(ctx, "Waiting ×2 · 2m")).toHaveLength(1);
	});

	it("opens under its row and is taken into a later span fold with its calls counted", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		const first = poll(ctx, "a", 0);
		const second = poll(ctx, "b", 1);
		const third = poll(ctx, "c", 2);

		ctx.toolOutputExpanded = true;
		expect(drawn(ctx, first)).toBe(true);
		expect(drawn(ctx, second)).toBe(true);
		ctx.toolOutputExpanded = false;

		ctx.presentMessage(prompt("next"));
		ctx.collapseOlderToolActivity();
		expect(drawn(ctx, first)).toBe(false);
		expect(drawn(ctx, third)).toBe(false);
		expect(rows(ctx, "Waiting ×")).toHaveLength(0);
		const span = rows(ctx, "Worked for");
		expect(span).toHaveLength(1);
		expect(span[0]).toContain("Wait ×3");

		ctx.toolOutputExpanded = true;
		expect(drawn(ctx, first)).toBe(true);
		expect(drawn(ctx, second)).toBe(true);
		expect(drawn(ctx, third)).toBe(true);
	});

	it("leaves a poll already in scrollback as history while the loop goes on", () => {
		const ctx = createInteractiveModeContext();
		using attached = attachTerminal(ctx);
		const { term, replays } = attached;
		ctx.presentMessage(prompt("go"));
		const first = poll(ctx, "a", 0);
		term.render();
		// Tool-only requests thinking at length push the first poll off the screen.
		for (let i = 0; i < 4; i++) thought(ctx, `thinking ${i}`);
		term.render();
		expect(term.backend.retired(first.block.node)).toBe(true);
		const history = [...term.history()];

		poll(ctx, "b", 5);
		term.render();
		poll(ctx, "c", 9);
		term.render();
		const latest = poll(ctx, "d", 12);
		term.render();

		// Folding it would rewrite all of scrollback: it stays, and the loop folds below it.
		expect(replays()).toBe(0);
		expect(term.history().slice(0, history.length)).toEqual(history);
		expect(drawn(ctx, first)).toBe(true);
		expect(drawn(ctx, latest)).toBe(true);
		const shown = [...term.history().map(stripEscapes), ...term.screen()].join("\n");
		expect(shown).toContain("label-a");
		expect(shown).toContain("Waiting ×3 · 7m");
	});
});
