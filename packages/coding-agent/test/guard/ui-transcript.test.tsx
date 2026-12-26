/** @jsxImportSource @oh-my-pi/pi-tui */
/** Guard in the transcript: a reviewed call's card, live and resumed, the notices reviews raise, and a call the user allowed. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { GUARD_APPROVAL_MESSAGE_TYPE, type GuardVerdict } from "../../src/guard/types";
import { EventController } from "../../src/modes/controllers/event-controller";
import { entrySearchText } from "../../src/modes/view-model/overlays/tree-entry-labels";
import { printRows } from "../../src/ui/print-rows";
import "../../src/ui/styles";
import { initTheme, setTerminalSymbolPreset } from "../../src/ui/theme/service";
import "../../src/ui/tools";
import { type GuardState, guardVerdicts } from "../../src/ui/transcript/guard";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { createInteractiveModeContext, renderTranscript } from "../helpers/interactive-mode-context";
import { nativeShell } from "../helpers/native-shell";
import { feed } from "../helpers/tcodingagen17";
import { renderTreeSelector } from "../helpers/tree-selector";
import { treeNode } from "../helpers/ucodingagen12";

const NOW = 1_700_000_000_000;
const PUSH = "git push --force origin main";
const REVIEW = { source: "model", model: "haiku", durationMs: 1900, risk: "high", authorization: "unknown" } as const;
const ALLOW: GuardVerdict = { ...REVIEW, outcome: "allow", rationale: "Pushing to your own branch is routine." };
const DENY: GuardVerdict = { ...REVIEW, outcome: "deny", rationale: "You asked for a commit, not a force push." };

// Other tests leave their icon set behind.
beforeEach(async () => {
	await setTerminalSymbolPreset(undefined);
	initTheme({ symbolPreset: "unicode" });
});

const bash = () => new ToolCall({ id: "call", name: "bash", label: "Bash", args: { command: PUSH }, now: () => NOW });

/** What the agent is told of a blocked call; the card gives the user the reason alone. */
const BLOCKED = `Blocked by reviewer: ${DENY.rationale}\nDo not retry this.`;

/** Ends `call`: it runs, or fails with `error`. */
function finish(call: ToolCall, error?: string): ToolCall {
	const content = [{ type: "text", text: error ?? "Up to date." }];
	call.updateResult({ content, isError: error !== undefined }, false, NOW);
	return call;
}

/** A running bash call's card once guard has been in each of `states`. A verdict ends the call. */
function card(...states: (GuardState | undefined)[]): ToolCall {
	const call = bash();
	call.setExecutionStarted(NOW);
	for (const state of states) call.setGuardState(state);
	const last = states.at(-1);
	if (last === undefined || last === "reviewing") return call;
	return finish(call, last.outcome === "deny" ? BLOCKED : undefined);
}

const paint = (call: ToolCall, width = 100) => printRows(() => <ToolBlock call={call} />, width, { now: NOW });
/** Kitty draws `✓` as `✔`. */
const text = (call: ToolCall, width?: number) => stripEscapes(paint(call, width).join("\n")).replaceAll("✔", "✓");

describe("the card of a reviewed call", () => {
	test("gains one line while the review runs, gone once the call is escalated or aborted", () => {
		const reviewing = card("reviewing");
		expect(text(reviewing)).toContain("guard: reviewing");
		expect(text(reviewing).replace(/\n.*guard: reviewing/, "")).toBe(text(card()));
		expect(text(card("reviewing", undefined))).toBe(text(card()));
		reviewing.seal();
		expect(text(reviewing)).not.toContain("reviewing");
	});

	test.each<[string, ToolCall, boolean, string[], string[]]>([
		["allowed", card(ALLOW), false, ["guard ✓"], ["Pushing"]],
		["allowed, expanded", card(ALLOW), true, [`guard ✓ ${ALLOW.rationale}`], []],
		["blocked", card(DENY), false, ["Blocked by guard", PUSH, DENY.rationale], ["risk high", "by reviewer", "retry"]],
		["blocked, expanded", card(DENY), true, ["│ risk high · authorization unknown · haiku · 1.9s"], []],
		["failed by itself", finish(card(), "No upstream."), false, ["No upstream."], ["Blocked by guard"]],
	])("%s", (_name, call, expanded, shown, hidden) => {
		call.setExpanded(expanded);
		// Each part shows exactly once.
		for (const part of shown) expect(text(call).split(part)).toHaveLength(2);
		for (const part of hidden) expect(text(call)).not.toContain(part);
	});

	test("hidden tool activity still shows a blocked call, and nothing of an allowed one", () => {
		const [allowed, blocked] = [card(ALLOW), card(DENY)];
		for (const call of [allowed, blocked]) call.setActivityVisible(false);
		expect(paint(allowed)).toEqual([]);
		expect(text(blocked)).toContain("Blocked by guard");
	});

	test.each<[string, GuardVerdict, boolean]>([
		["allowed, expanded", ALLOW, true],
		["blocked", DENY, false],
		["blocked, expanded", DENY, true],
	])("%s: reviewer text adds no escapes or rows, and wraps whole on a narrow card", (_name, verdict, expanded) => {
		const call = card({ ...verdict, rationale: "bad\x1b[31m idea\nsecond line\x07 that goes on for several rows" });
		call.setExpanded(expanded);
		const whole = "bad idea second line that goes on for several rows";
		expect(text(call)).toContain(whole);
		expect(paint(call).join()).not.toMatch(/\x07|\x1b\[31m idea/);
		// Wrapped rows continue under the reason's first word, or inside the blocked card's frame.
		expect(text(call, 22).replace(/\n {10}| *│\n│ /g, " ")).toContain(whole);
		for (const row of paint(call, 22)) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(22);
	});

	test.each<[string, GuardState, object]>([
		["reviewing", "reviewing", { status: "running", badges: [{ text: "guard: reviewing", tone: "accent" }] }],
		["allowed", ALLOW, { status: "done", badges: [{ text: "guard ✓", tone: "muted", title: ALLOW.rationale }] }],
		["blocked", DENY, { status: "error", tone: "warning", title: "Blocked by guard", target: `Bash: ${PUSH}` }],
	])("reaches a native client %s", async (_name, state, props) => {
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => <ToolBlock call={card(state)} />);
		expect(ui.node("tool").p).toMatchObject({ name: "bash", title: "Bash", ...props });
	});

	test("gives a native client the reason for a block, and how it was reached once expanded", async () => {
		const call = card(DENY);
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => <ToolBlock call={call} />);
		const sent = () => JSON.stringify(ui.tree(ui.node("tool").id));
		expect(ui.node("tool").p.badges).toBeUndefined();
		expect(sent()).toContain(DENY.rationale);
		expect(sent()).not.toMatch(/risk high|by reviewer|retry/);
		call.setExpanded(true);
		expect(sent()).toContain("risk high · authorization unknown");
	});
});

describe("a resumed session", () => {
	const ALLOWED = { decision: "allow", reason: ALLOW.rationale, via: "model" };
	const record = (toolCallId: string, by: string, approved: boolean, review?: object) => ({
		type: "custom",
		customType: "tool_approval_resolved",
		data: { toolCallId, by, approved, review },
	});

	test.each([ALLOW, DENY])("redraws the live $outcome card from its record, without the model", verdict => {
		const review = { ...ALLOWED, decision: verdict.outcome, reason: verdict.rationale };
		const call = bash();
		call.setGuardState(guardVerdicts([record("call", "reviewer", verdict === ALLOW, review)]).get("call"));
		call.setArgsComplete();
		call.setExecutionStarted(NOW);
		expect(text(finish(call, verdict === DENY ? BLOCKED : undefined))).toBe(text(card(verdict)));
		call.setExpanded(true);
		expect(text(call)).toContain(verdict.rationale);
		expect(text(call)).not.toContain(REVIEW.model);
	});

	test("marks only the calls guard itself decided", () => {
		const verdicts = guardVerdicts([
			record("reviewer allowed", "reviewer", true, ALLOWED),
			record("user allowed once", "reviewer", true, { ...ALLOWED, via: "allow-once" }),
			record("user answered", "local", true, { ...ALLOWED, decision: "ask" }),
			record("extension answered", "extension", true, ALLOWED),
			record("no reason", "reviewer", false, { decision: "deny" }),
			record("contradicts its review", "reviewer", false, ALLOWED),
			{ ...record("not an approval", "reviewer", true, ALLOWED), customType: "job_result" },
		]);
		expect([...verdicts.keys()]).toEqual(["reviewer allowed", "user allowed once"]);
		expect(verdicts.get("reviewer allowed")).toEqual({ outcome: "allow", rationale: ALLOW.rationale });
	});
});

describe("live reviews", () => {
	/** A live session: `start` shows a new call under review, and `end` gives the verdicts on the calls in turn. */
	function live() {
		const ctx = createInteractiveModeContext({ session: { sessionId: "first" } });
		const controller = new EventController(ctx);
		const review = (nth: number, phase: string, verdict?: GuardVerdict) => {
			return { type: "guard_review", toolName: "bash", toolCallId: `call-${nth}`, phase, verdict };
		};
		let [started, ended] = [0, 0];
		return {
			ctx,
			start(command: string) {
				const call = { id: `call-${started}`, name: "bash", args: { command }, tool: undefined, cwd: "/work" };
				ctx.pendingTools.set(call.id, ctx.presentToolCall(call));
				return feed(controller, review(started++, "start"));
			},
			end: (...verdicts: GuardVerdict[]) =>
				feed(controller, ...verdicts.map(verdict => review(ended++, "end", verdict))),
			[Symbol.dispose]: () => controller.dispose(),
		};
	}

	test("a verdict reaches its own call's card while another call is still under review", async () => {
		using session = live();
		await session.start(PUSH);
		await session.start("bun test");
		await session.end(DENY);
		const [pushCard, testCard] = renderTranscript(session.ctx).join("\n").split("bun test");
		expect(pushCard).toContain(DENY.rationale);
		expect(pushCard).not.toContain("guard: reviewing");
		expect(testCard).toContain("guard: reviewing");
	});

	test("the first blocked call of each session says how to allow it", async () => {
		using session = live();
		await session.end(ALLOW);
		expect(session.ctx.showStatus).toHaveBeenCalledTimes(0);
		await session.end(DENY, DENY);
		expect(session.ctx.showStatus).toHaveBeenCalledTimes(1);
		Object.assign(session.ctx.session, { sessionId: "second" });
		await session.end(DENY, DENY);
		expect(session.ctx.showStatus).toHaveBeenCalledTimes(2);
	});

	test("the denial limit is announced once while it holds, and again when it takes over anew", async () => {
		const limit: GuardVerdict = { outcome: "ask", source: "breaker", rationale: "Limit reached.", durationMs: 0 };
		using session = live();
		await session.end(DENY);
		expect(session.ctx.showWarning).toHaveBeenCalledTimes(0);
		// Neither a cached answer nor a failed review shows that the limit was lifted; only the model's verdict does.
		await session.end(limit, limit, { ...ALLOW, source: "cache" }, { ...limit, source: "failure" }, limit);
		expect(session.ctx.showWarning).toHaveBeenCalledTimes(1);
		await session.end(ALLOW, limit);
		expect(session.ctx.showWarning).toHaveBeenCalledTimes(2);
	});
});

describe("a blocked call the user allowed", () => {
	const SUMMARY = `bash: ${PUSH}`;
	const content = "The user approved a blocked call. Repeat that exact call once.";
	const details = { summary: SUMMARY, toolName: "bash", toolCallId: "call" };
	const message = { customType: GUARD_APPROVAL_MESSAGE_TYPE, content, details, display: true };

	function transcript(changes: object = {}) {
		const ctx = createInteractiveModeContext();
		ctx.presentMessage({ role: "custom", timestamp: 1, ...message, ...changes } as AgentMessage);
		return ctx;
	}

	test.each([
		["names the call", {}, new RegExp(`^\\W+Allowed once \\W+${SUMMARY}$`)],
		["needs no details", { details: undefined }, /^\W+Allowed once$/],
	])("leaves one transcript line, without the note to the agent: %s", (_name, changes, line) => {
		const rows = renderTranscript(transcript(changes)).filter(row => row.trim() !== "");
		expect(rows).toEqual([expect.stringMatching(line)]);
	});

	test("is a notice to a native client, without the note to the agent", async () => {
		await using ui = await nativeShell(transcript().shell);
		const sent = JSON.stringify(ui.surface()?.main.map(node => ui.tree(node.id)));
		expect(sent).toMatch(new RegExp(`Allowed once.*${SUMMARY}`));
		expect(sent).not.toMatch(/Repeat that exact call|guard-approval|"k":"card"/);
	});

	test("is a /tree row naming the call, found by searching for it", () => {
		const root = treeNode({ type: "custom_message", ...message });
		const picker = renderTreeSelector({ roots: [root], currentLeafId: root.entry.id });
		expect(picker).toContain(`guard: allowed once: ${SUMMARY}`);
		expect(picker).not.toMatch(/Repeat that exact call|guard-approval/);
		const search = entrySearchText(root.entry, undefined);
		expect(search).toContain(SUMMARY);
		expect(search).not.toContain("Repeat that exact call");
	});
});
