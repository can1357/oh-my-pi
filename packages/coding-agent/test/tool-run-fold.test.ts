/**
 * Tool runs: back-to-back `wait` polls and IRC sends fold under one row
 * (`Waited for 2m 00s · 3 calls`, `Sent 3 messages · Main, Reviewer`) while the run's newest call
 * stays drawn. Prose between calls, a failed call, a call still running and a
 * call already in scrollback end the run; a later span fold takes the row in
 * like the calls it stands for.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import type { InteractiveModeContext, PendingTool } from "../src/modes/types";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import type { SessionContext } from "../src/session/session-context";
import { termOf } from "../src/ui/styles/messages/fill";
import { initTheme } from "../src/ui/theme/service";
import { type FoldGroupTerm, foldGroupLabel } from "../src/ui/transcript/fold-group";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { nativeShell } from "./helpers/native-shell";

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

/** Open (`false`) or fold (`true`) the fold row whose head and detail (`Waited for 2m 00s · 3 calls`) contain `head`, as its own toggle does. */
function toggleRow(ctx: InteractiveModeContext, head: string, collapsed: boolean): void {
	for (const block of ctx.shell.transcript.blocks()) {
		const stack = [block.node];
		while (stack.length > 0) {
			const node = stack.pop()!;
			const props = node.props() as { role?: unknown };
			if (props.role === "omp.fold-group") {
				const term = termOf<FoldGroupTerm>(node) as FoldGroupTerm;
				const text = term.detail !== undefined ? `${foldGroupLabel(term)} · ${term.detail}` : foldGroupLabel(term);
				if (!text.includes(head)) {
					stack.push(...node.children());
					continue;
				}
				node.handlers.onToggle?.(collapsed, { type: "toggle", key: "", collapsed });
				return;
			}
			stack.push(...node.children());
		}
	}
	throw new Error(`no fold row ${head}`);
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
		renew: () => {},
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
		const folded = rows(ctx, "Waited for");
		expect(folded).toHaveLength(1);
		expect(folded[0]).toContain("Waited for 19m 00s · 3 calls");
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
		const folded = rows(ctx, "Sent ");
		expect(folded).toHaveLength(1);
		expect(folded[0]).toContain("Sent 3 messages · Main, Reviewer");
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
		expect(rows(ctx, "Sent ")).toHaveLength(0);

		const running = poll(ctx, "a", 0, false);
		const next = poll(ctx, "b", 1);
		expect(drawn(ctx, running)).toBe(true);
		expect(drawn(ctx, next)).toBe(true);
		expect(rows(ctx, "Waited for")).toHaveLength(0);
	});

	it("leaves a wait loop next to IRC sends as two runs", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		send(ctx, "s1", "Main");
		send(ctx, "s2", "Main");
		poll(ctx, "a", 0);
		poll(ctx, "b", 2);

		expect(rows(ctx, "Sent 2 messages · Main")).toHaveLength(1);
		expect(rows(ctx, "Waited for 2m 00s · 2 calls")).toHaveLength(1);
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
		expect(rows(ctx, "Waited for")).toHaveLength(0);
		const span = rows(ctx, "Worked for");
		expect(span).toHaveLength(1);
		expect(span[0]).toContain(" · 3 steps");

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
		expect(shown).toContain("Waited for 7m 00s · 3 calls");
	});
});

describe("tool run boundaries", () => {
	it("folds nothing when the send after one that landed fails, a broadcast's failed receipt included", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("relay"));
		const landed = send(ctx, "s1", "Main");
		const failed = call(ctx, { name: "write", args: { path: "agent://all", content: "note" }, id: "s2", at: 2_000 });
		failed.updateResult(
			{
				content: [{ type: "text", text: "1 delivered, 1 failed" }],
				details: {
					message: {
						to: "all",
						receipts: [
							{ to: "Main", outcome: "delivered" },
							{ to: "Reviewer", outcome: "failed" },
						],
					},
				},
			},
			false,
			"s2",
		);

		expect(drawn(ctx, landed)).toBe(true);
		expect(drawn(ctx, failed)).toBe(true);
		expect(rows(ctx, "Sent ")).toHaveLength(0);
	});

	it("names a recipient by the session title its send's result resolves", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("relay"));
		send(ctx, "s1", "Main");
		const remote = call(ctx, { name: "write", args: { path: "agent://4242", content: "note" }, id: "s2", at: 2_000 });
		remote.updateResult(
			{
				content: [{ type: "text", text: "delivered" }],
				details: { message: { to: "4242", toLabel: "Reviewer", receipts: [{ to: "4242", outcome: "delivered" }] } },
			},
			false,
			"s2",
		);

		expect(rows(ctx, "Sent 2 messages · Main, Reviewer")).toHaveLength(1);
		expect(rows(ctx, "4242")).toHaveLength(0);
	});

	it("lets a row go when the poll it counted as newest fails, the polls before it folding on their own", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		const first = poll(ctx, "a", 0);
		const second = poll(ctx, "b", 1);
		const failing = poll(ctx, "c", 2, false);
		expect(rows(ctx, " · 3 calls")).toHaveLength(1);

		failing.updateResult(
			{ content: [{ type: "text", text: "no such job" }], details: {}, isError: true },
			false,
			"c",
		);
		expect(rows(ctx, " · 3 calls")).toHaveLength(0);
		expect(rows(ctx, "Waited for 1m 00s · 2 calls")).toHaveLength(1);
		expect(drawn(ctx, first)).toBe(false);
		expect(drawn(ctx, second)).toBe(true);
		expect(drawn(ctx, failing)).toBe(true);
	});
});

describe("tool runs and their span", () => {
	/** Two sends folded into a run, then their turn folded into a span by the collapse-older key. */
	function nestedRun(ctx: InteractiveModeContext): PendingTool {
		ctx.presentMessage(prompt("relay"));
		const first = send(ctx, "s1", "Main");
		send(ctx, "s2", "Main");
		expect(rows(ctx, "Sent 2 messages · Main")).toHaveLength(1);
		ctx.presentMessage(prompt("next"));
		ctx.collapseOlderToolActivity();
		expect(rows(ctx, "Worked for")).toHaveLength(1);
		expect(rows(ctx, "Sent ")).toHaveLength(0);
		return first;
	}

	it("a clear drops the run's calls with the span, and Ctrl+O brings none of them back", () => {
		const ctx = createInteractiveModeContext();
		const first = nestedRun(ctx);
		ctx.shell.transcript.clear();
		expect(first.block.node.disposed).toBe(true);
		ctx.toolOutputExpanded = true;
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
	});

	it("a rebuild drops the run's calls with the span, and Ctrl+O brings none of them back", () => {
		const ctx = createInteractiveModeContext();
		const first = nestedRun(ctx);
		ctx.shell.transcript.stage();
		ctx.shell.transcript.commit();
		expect(first.block.node.disposed).toBe(true);
		ctx.toolOutputExpanded = true;
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
	});

	it("closing the span stows the calls of a run opened inside it", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("go"));
		const first = poll(ctx, "a", 0);
		const second = poll(ctx, "b", 1);
		const latest = poll(ctx, "c", 2);
		ctx.presentMessage(prompt("next"));
		ctx.collapseOlderToolActivity();

		toggleRow(ctx, "Worked for", false);
		toggleRow(ctx, " · 3 calls", false);
		expect(drawn(ctx, first)).toBe(true);
		toggleRow(ctx, "Worked for", true);
		expect(drawn(ctx, first)).toBe(false);
		expect(drawn(ctx, second)).toBe(false);
		expect(drawn(ctx, latest)).toBe(false);

		// Opened again, the span shows the run folded under its own row.
		toggleRow(ctx, "Worked for", false);
		expect(rows(ctx, " · 3 calls")).toHaveLength(1);
		expect(drawn(ctx, first)).toBe(false);
		expect(drawn(ctx, latest)).toBe(true);
	});

	it("the collapse-older key folds an older run the user opened but leaves one under the latest prompt open", () => {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage(prompt("first"));
		const older = poll(ctx, "a", 0);
		poll(ctx, "b", 1);
		poll(ctx, "c", 2);
		toggleRow(ctx, " · 3 calls", false);
		ctx.presentMessage(prompt("second"));
		const current = poll(ctx, "d", 3);
		poll(ctx, "e", 4);
		toggleRow(ctx, " · 2 calls", false);
		expect(drawn(ctx, older)).toBe(true);
		expect(drawn(ctx, current)).toBe(true);

		ctx.collapseOlderToolActivity();
		expect(drawn(ctx, older)).toBe(false);
		expect(drawn(ctx, current)).toBe(true);
	});
});

describe("tool runs with tool activity hidden", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterAll(() => {
		resetSettingsForTest();
	});

	it("draws no run row while hidden, and the row once activity shows", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "hidden";
		ctx.presentMessage(prompt("go"));
		poll(ctx, "a", 0);
		poll(ctx, "b", 5);
		send(ctx, "s1", "Main");
		send(ctx, "s2", "Reviewer");

		expect(rows(ctx, "Waited")).toHaveLength(0);
		expect(rows(ctx, "Sent ")).toHaveLength(0);
		expect(rows(ctx, "Reviewer")).toHaveLength(0);
		ctx.toolActivity = "detailed";
		expect(rows(ctx, "Waited for 5m 00s · 2 calls")).toHaveLength(1);
		expect(rows(ctx, "Sent 2 messages · Main, Reviewer")).toHaveLength(1);
	});

	it("draws no run row in a transcript rebuilt while hidden", () => {
		const ctx = createInteractiveModeContext();
		ctx.toolActivity = "hidden";
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const T = Date.now() - 86_400_000;
		const polls = ["a", "b", "c"].flatMap((id, i): AgentMessage[] => [
			{
				...reply(""),
				content: [{ type: "toolCall", id, name: "wait", arguments: { jobs: [id] } }],
				timestamp: T + i * 60_000,
			} as AssistantMessage,
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "wait",
				content: [{ type: "text", text: `job ${id} finished` }],
				details: { jobs: [{ id: `job-${id}`, status: "completed", label: `label-${id}` }] },
				isError: false,
				timestamp: T + i * 60_000 + 1_000,
			} as AgentMessage,
		]);
		helpers.renderSessionContext({
			messages: [{ ...prompt("go"), timestamp: T } as AgentMessage, ...polls],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		} as unknown as SessionContext);

		expect(rows(ctx, "Waited")).toHaveLength(0);
		ctx.toolActivity = "detailed";
		expect(rows(ctx, "Waited for 2m 00s · 3 calls")).toHaveLength(1);
	});
});

describe("tool runs over Tern", () => {
	it("get no run row natively: each call stays raw, read by what it waited for or whom it told", async () => {
		const ctx = createInteractiveModeContext();
		await using ui = await nativeShell(ctx.shell);
		ctx.presentMessage(prompt("go"));
		poll(ctx, "a", 0);
		poll(ctx, "b", 5);
		poll(ctx, "c", 19);
		send(ctx, "s1", "Main");
		send(ctx, "s2", "Reviewer");
		ui.surface();
		const nodes = [...ui.tern.doc(ui.sf).nodes.values()];
		expect(nodes.filter(node => node.p.role === "omp.fold-group")).toEqual([]);
		const tools = nodes.filter(node => node.k === "tool");
		expect(tools.map(node => node.p.key).sort()).toEqual(["a", "b", "c", "s1", "s2"]);
		expect(tools.find(node => node.p.key === "a")!.p.intent).toBe("label-a");
		expect(tools.find(node => node.p.key === "s2")!.p.intent).toBe("Reviewer");
	});
});
