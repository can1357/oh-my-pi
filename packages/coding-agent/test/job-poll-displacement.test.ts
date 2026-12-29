import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayUsageItems } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { displaceableBy } from "@oh-my-pi/pi-coding-agent/modes/utils/displaceable";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	type AsyncNotifyDetails,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { isSettled, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

type JobStatus = "running" | "completed" | "failed" | "cancelled";

function pollResult(statuses: JobStatus[], extra: { cancelled?: boolean; isError?: boolean } = {}) {
	return {
		content: [{ type: "text" as const, text: "" }],
		isError: extra.isError,
		details: {
			op: "wait" as const,
			jobs: statuses.map((status, i) => ({
				id: `j${i}`,
				type: "task" as const,
				status,
				label: `job ${i}`,
				durationMs: 1_000,
			})),
			...(extra.cancelled ? { cancelled: [{ id: "j0", status: "cancelled" as const }] } : {}),
		},
	};
}

/** A one-phase todo snapshot; `completed` tasks are done by this update (its card strikes them through). */
function todoResult(items = ["investigate", "fix"], completed: readonly string[] = []) {
	return {
		content: [{ type: "text" as const, text: "" }],
		details: {
			phases: [
				{
					name: "Workflow",
					tasks: items.map((content, index) => ({
						content,
						status: completed.includes(content)
							? ("completed" as const)
							: index === 0
								? ("in_progress" as const)
								: ("pending" as const),
					})),
				},
			],
			storage: "memory" as const,
			...(completed.length > 0
				? { completedTasks: completed.map(content => ({ phase: "Workflow", content })) }
				: {}),
		},
	};
}

const usage = (input: number) => ({
	input,
	output: 7,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + 7,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

interface Fixture {
	readonly ctx: InteractiveModeContext;
	readonly controller: EventController;
	readonly created: PendingTool[];
}

/** Start a tool through the controller and return its card. */
async function start(fixture: Fixture, toolCallId: string, toolName: string, args: unknown): Promise<PendingTool> {
	await fixture.controller.handleEvent({
		type: "tool_execution_start",
		toolCallId,
		toolName,
		args,
	});
	const tool = fixture.ctx.pendingTools.get(toolCallId)!;
	fixture.created.push(tool);
	return tool;
}

async function end(
	fixture: Fixture,
	toolCallId: string,
	toolName: string,
	result: {
		content: { type: "text"; text: string }[];
		details?: unknown;
		isError?: boolean;
	},
): Promise<void> {
	await fixture.controller.handleEvent({
		type: "tool_execution_end",
		toolCallId,
		toolName,
		result,
		isError: result.isError === true,
	});
}

async function run(
	fixture: Fixture,
	toolCallId: string,
	toolName: string,
	args: unknown,
	result: Parameters<typeof end>[3],
) {
	const tool = await start(fixture, toolCallId, toolName, args);
	await end(fixture, toolCallId, toolName, result);
	return tool;
}

const shown = (fixture: Fixture, tool: PendingTool) => fixture.ctx.shell.transcript.blocks().includes(tool.block);

/** The plain theme with struck text marked `~text~` (the plain one draws it unstyled). */
const STRIKE_THEME: Theme = {
	...PLAIN_THEME,
	style: (tokens, text) => (tokens?.split(" ").includes("strike") ? `~${text}~` : PLAIN_THEME.style(tokens, text)),
};

/** A 12-row terminal drawing the fixture's transcript; `replays` counts scrollback rewrites. */
function attachTerminal(fixture: Pick<Fixture, "ctx">) {
	const transcript = fixture.ctx.shell.transcript;
	const term = createTestTerminal(() => ({ main: transcript.nodes }), {
		columns: 80,
		rows: 12,
		theme: STRIKE_THEME,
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

/** Run `count` bash calls printing `out-<i>`: more than the 12-row terminal holds. */
async function runOutputs(fixture: Fixture, count: number): Promise<void> {
	for (let i = 0; i < count; i++) {
		await run(
			fixture,
			`bash-${i}`,
			"bash",
			{ command: `echo ${i}` },
			{ content: [{ type: "text", text: `out-${i}` }] },
		);
	}
}

describe("wait and todo displacement", () => {
	let fixture: Fixture;

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const ctx = createInteractiveModeContext();
		fixture = { ctx, controller: new EventController(ctx), created: [] };
	});

	afterEach(() => {
		// Seal everything so displaceable cards' spinners never leak into later files.
		for (const tool of fixture.created.splice(0)) tool.seal();
		vi.useRealTimers();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	// The card's call is made outside its block's scope: removing the block (compaction, a session
	// switch, a fork) must retire what the call's presenter built, or every tool call of the process
	// stays subscribed to the theme.
	it("retires a card's presenter-built nodes when its block leaves the transcript", async () => {
		const card = await run(fixture, "gone", "mystery_tool", {}, { content: [{ type: "text", text: "output" }] });
		renderTranscript(fixture.ctx);
		const body = [card.call?.view()?.body].flat().filter(isUiNode);
		expect(body.length).toBeGreaterThan(0);
		expect(body.some(node => node.disposed)).toBe(false);

		fixture.ctx.shell.transcript.remove(card.block);
		expect(body.every(node => node.disposed)).toBe(true);
	});

	it("keeps an all-running poll displaceable until sealed", async () => {
		const poll = await run(fixture, "t1", "wait", {}, pollResult(["running", "running"]));
		expect(displaceableBy(poll)).toBe("wait");

		poll.seal();
		expect(displaceableBy(poll)).toBeUndefined();
		expect(isSettled(poll.block.node)).toBe(true);
		expect(renderTranscript(fixture.ctx).join("\n")).toContain("waiting on 2 jobs");
	});

	it.each([{ cancelled: true }, { isError: true }])("wait outcome %p is never displaceable", extra =>
		run(fixture, "t1", "wait", {}, pollResult(["running"], extra)).then(tool =>
			expect(displaceableBy(tool)).toBeUndefined(),
		),
	);

	it("keeps a successful todo snapshot displaceable until sealed", async () => {
		const todo = await run(fixture, "todo-1", "todo", { op: "view" }, todoResult());
		expect(displaceableBy(todo)).toBe("todo");

		todo.seal();
		expect(displaceableBy(todo)).toBeUndefined();
	});

	it("never makes ordinary tools displaceable", async () => {
		const bash = await run(fixture, "b1", "bash", { command: "ls" }, pollResult(["running"]));
		expect(displaceableBy(bash)).toBeUndefined();
	});

	it("removes the previous waiting poll when the next wait call starts", async () => {
		const first = await run(fixture, "t1", "wait", {}, pollResult(["running", "running"]));
		expect(shown(fixture, first)).toBe(true);

		const second = await run(fixture, "t2", "wait", {}, pollResult(["running", "running"]));

		// The stale "waiting" frame is gone; only the fresh poll remains, and the displaced one is sealed.
		expect(shown(fixture, first)).toBe(false);
		expect(shown(fixture, second)).toBe(true);
		expect(displaceableBy(first)).toBeUndefined();
		expect(second.call?.run?.waits).toBe(2);
		expect(renderTranscript(fixture.ctx).join("\n").split("waiting on 2 jobs")).toHaveLength(2);
	});

	it("keeps a waiting poll beside the usage row that landed below it when the next wait starts", async () => {
		cfgDisplayUsageItems.set(settings, [...USAGE_ITEMS]);
		const first = await run(fixture, "t1", "wait", {}, pollResult(["running", "running"]));
		const message = assistantCalls([], 4242);
		await fixture.controller.handleEvent({ type: "message_start", message });
		await fixture.controller.handleEvent({ type: "message_end", message });
		await run(fixture, "t2", "wait", {}, pollResult(["running", "running"]));

		expect(shown(fixture, first)).toBe(true);
		const rows = renderTranscript(fixture.ctx);
		const poll = rows.findIndex(row => row.includes("waiting on"));
		expect(poll).toBeGreaterThanOrEqual(0);
		expect(rows.findIndex(row => row.includes("4.2K"))).toBeGreaterThan(poll);
	});

	it("seals the waiting poll in place when a different tool runs next", async () => {
		const poll = await run(fixture, "t1", "wait", {}, pollResult(["running"]));
		expect(displaceableBy(poll)).toBe("wait");

		await start(fixture, "t2", "bash", { command: "ls" });

		// The poll frame stays as final history, no longer displaceable.
		expect(shown(fixture, poll)).toBe(true);
		expect(displaceableBy(poll)).toBeUndefined();
		expect(isSettled(poll.block.node)).toBe(true);
	});

	it.each([true, false])("displaces the prior snapshot only if the streamed follow-up succeeds: %p", async success => {
		const first = await start(fixture, "todo-1", "todo", { op: "view" });
		// The second call's card already streamed in before the first one finished.
		const second = fixture.ctx.presentToolCall({
			name: "todo",
			args: { op: "view" },
			tool: undefined,
			id: "todo-2",
			cwd: process.cwd(),
		});
		fixture.ctx.pendingTools.set("todo-2", second);
		fixture.created.push(second);

		await end(fixture, "todo-1", "todo", todoResult(["plan", "read"]));
		expect(displaceableBy(first)).toBe("todo");

		const bash = await start(fixture, "bash-1", "bash", { command: "true" });
		await fixture.controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: "todo-2",
			toolName: "todo",
			args: { op: "view" },
		});

		// Start alone is not enough: a failed follow-up must not strand the user without a todo panel.
		expect(shown(fixture, first)).toBe(true);
		expect(displaceableBy(first)).toBe("todo");

		await end(
			fixture,
			"todo-2",
			"todo",
			success
				? todoResult(["fix", "test"])
				: {
						content: [{ type: "text", text: "Phase missing" }],
						isError: true,
					},
		);

		expect(shown(fixture, first)).toBe(!success);
		expect(displaceableBy(first)).toBe(success ? undefined : "todo");
		expect(shown(fixture, second)).toBe(true);
		expect(shown(fixture, bash)).toBe(true);
	});

	it("keeps a todo snapshot already in scrollback when a later todo update lands", async () => {
		using attached = attachTerminal(fixture);
		const { term, replays } = attached;
		const first = await run(fixture, "todo-1", "todo", { op: "view" }, todoResult(["plan", "read"]));
		await runOutputs(fixture, 8);
		term.render();
		const second = await run(fixture, "todo-2", "todo", { op: "view" }, todoResult(["fix", "test"]));
		term.render();

		// Removing it would rewrite all of scrollback; it stays as history instead.
		expect(shown(fixture, first)).toBe(true);
		expect(shown(fixture, second)).toBe(true);
		expect(replays()).toBe(0);
		expect(term.history().map(stripEscapes).join("\n")).toContain("plan");
		const rows = [...term.history().map(stripEscapes), ...term.screen()].join("\n");
		for (let i = 0; i < 8; i++) expect(rows).toContain(`out-${i}`);
	});

	it.each([true, false])("retains the completed strike in scrollback, with live paint=%p", async painted => {
		vi.useFakeTimers();
		using attached = attachTerminal(fixture);
		const { term } = attached;
		const todo = await run(fixture, "todo-1", "todo", { op: "done" }, todoResult(["plan", "read"], ["plan"]));
		if (painted) {
			term.render();
			expect(term.screen().find(line => line.includes("plan"))).not.toContain("~");
			term.tick(2_000);
			expect(term.screen().find(line => line.includes("plan"))).toContain("~plan~");
			expect(isSettled(todo.block.node)).toBe(false);
		}
		await runOutputs(fixture, 8);
		if (painted) {
			term.render();
			expect(term.backend.retired(todo.block.node)).toBe(false);
		}
		vi.advanceTimersByTime(2_000);
		await Promise.resolve(); // The card settles a microtask after its strike ends.
		term.render();
		expect(term.history().join("\n")).toContain("~plan~");
	});

	it("lets replies after a todo card hidden with tool activity reach scrollback at once", async () => {
		vi.useFakeTimers();
		fixture.ctx.toolActivity = "hidden";
		using attached = attachTerminal(fixture);
		const { term } = attached;
		await run(fixture, "todo-1", "todo", { op: "done" }, todoResult(["plan", "read"], ["plan"]));
		// The hidden card draws no strike: holding it live would keep every reply off scrollback.
		for (let i = 0; i < 12; i++) {
			const message = { ...assistantCalls([]), content: [{ type: "text", text: `reply-${i}` }] } as AgentMessage;
			await fixture.controller.handleEvent({ type: "message_start", message });
			await fixture.controller.handleEvent({ type: "message_end", message });
		}
		term.render();
		expect(term.history().join("\n")).toContain("reply-0");
	});

	it("keeps a todo snapshot a later update left in scrollback across a transcript rebuild", async () => {
		using attached = attachTerminal(fixture);
		const { term } = attached;
		const helpers = new UiHelpers(fixture.ctx);
		fixture.ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
		fixture.ctx.eventController = fixture.controller;
		// Displaced while still on screen: gone live, and gone after the rebuild.
		await run(fixture, "todo-0", "todo", { op: "view" }, todoResult(["draft"]));
		// Streamed before its id (the provider fills it in later): the card keeps the placeholder
		// id it was created with, while the call completes, and persists, as `todo-1`.
		const streamed = (id: string) => assistantCalls([todoCall(id)]);
		await fixture.controller.handleEvent({ type: "message_start", message: assistantCalls([]) });
		await fixture.controller.handleEvent({
			type: "message_update",
			message: streamed(""),
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: streamed("") },
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		await fixture.controller.handleEvent({
			type: "message_update",
			message: streamed("todo-1"),
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 0,
				delta: "{}",
				partial: streamed("todo-1"),
			},
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		await run(fixture, "todo-1", "todo", { op: "view" }, todoResult(["plan", "read"]));
		await runOutputs(fixture, 8);
		term.render();
		// In scrollback when the next update lands: it stays there.
		await run(fixture, "todo-2", "todo", { op: "view" }, todoResult(["fix", "test"]));

		// An in-place rebuild (`/shake`, a display setting) replays the session's messages.
		fixture.ctx.shell.transcript.retain(new Set());
		helpers.renderSessionContext({
			messages: [
				assistantCalls([todoCall("todo-0")]),
				toolResult("todo-0", "todo", todoResult(["draft"])),
				assistantCalls([todoCall("todo-1")]),
				toolResult("todo-1", "todo", todoResult(["plan", "read"])),
				assistantCalls([todoCall("todo-2")]),
				toolResult("todo-2", "todo", todoResult(["fix", "test"])),
			],
		} as SessionContext);

		const rows = renderTranscript(fixture.ctx).join("\n");
		expect(rows).not.toContain("draft");
		expect(rows).toContain("plan");
		expect(rows).toContain("fix");
	});

	it("does not displace a poll that observed completions", async () => {
		const settled = await run(fixture, "t1", "wait", {}, pollResult(["completed", "running"]));
		const next = await run(fixture, "t2", "wait", {}, pollResult(["running", "running"]));

		// A poll that carried real results is kept as history.
		expect(shown(fixture, settled)).toBe(true);
		expect(shown(fixture, next)).toBe(true);
	});
});

/** A wait the job output below it cut short. */
const interrupted = {
	content: [{ type: "text" as const, text: "Wait interrupted by message." }],
	details: { op: "wait" as const, jobs: [], interrupted: true },
};

/** The `async-notify` notice of job `ssh-xeon-7` reporting `lines`. */
const notify = (lines: string[]): CustomMessage<AsyncNotifyDetails> => ({
	role: "custom",
	customType: ASYNC_NOTIFY_MESSAGE_TYPE,
	content: lines.join("\n"),
	display: true,
	attribution: "agent",
	details: {
		reports: [{ id: "ssh-xeon-7", type: "bash", pattern: "KNOB", lines, omitted: 0, running: true, stopped: false }],
	},
	timestamp: Date.now(),
});

/** A reply wait that ran out with nothing to show. */
const expired = {
	content: [{ type: "text" as const, text: "No reply within 5.0s." }],
	details: { op: "wait" as const, jobs: [], expired: true },
};

/** The transcript's rows holding `text`. */
const rowsWith = (rows: readonly string[], text: string) => rows.filter(row => row.includes(text)).length;

/** The `tool` node `tool`'s block shows. */
function toolNode(tool: PendingTool): UiNode<"tool"> {
	const find = (node: UiNode): UiNode | undefined =>
		node.kind === "tool"
			? node
			: node.children().reduce<UiNode | undefined>((hit, child) => hit ?? find(child), undefined);
	const node = find(tool.block.node);
	if (!node) throw new Error("no tool node");
	return node as UiNode<"tool">;
}

describe("wait runs", () => {
	let fixture: Fixture;

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const { ctx } = replayContext();
		fixture = { ctx, controller: new EventController(ctx), created: [] };
	});

	afterEach(() => {
		for (const tool of fixture.created.splice(0)) tool.seal();
		setSystemTime();
		resetSettingsForTest();
	});

	async function report(lines: string[]): Promise<void> {
		const message = notify(lines);
		await fixture.controller.handleEvent({ type: "message_start", message });
		await fixture.controller.handleEvent({ type: "message_end", message });
	}

	it("folds waits the job output woke into one card holding that output and their time", async () => {
		setSystemTime(0);
		const first = await start(fixture, "w1", "wait", {});
		setSystemTime(13_000);
		await end(fixture, "w1", "wait", interrupted);
		await report(["KNOB debug=line-split-unpacked"]);
		setSystemTime(15_000);
		const second = await start(fixture, "w2", "wait", {});
		setSystemTime(16_700);
		await end(fixture, "w2", "wait", interrupted);
		await report(["KNOB deps-opt0"]);

		expect(shown(fixture, first)).toBe(false);
		// 13.0s and 1.7s waited, not the 2s between them.
		expect(second.call?.state().elapsedMs).toBe(14_700);
		const rows = renderTranscript(fixture.ctx);
		expect(rowsWith(rows, "Background job output")).toBe(1);
		const lines = ["line-split-unpacked", "deps-opt0"].map(line => rows.findIndex(row => row.includes(line)));
		expect(lines[0]).toBeGreaterThan(-1);
		expect(lines[1]).toBeGreaterThan(lines[0]!);
	});

	it("lets output after parallel waits interrupted together reach scrollback, the last wait still open", async () => {
		using attached = attachTerminal(fixture);
		const ids = ["w1", "w2", "w3", "w4"];
		const waits: PendingTool[] = [];
		for (const id of ids) waits.push(await start(fixture, id, "wait", {}));
		for (const id of ids) await end(fixture, id, "wait", interrupted);
		// Only the last card can still take in the output that woke the waits.
		expect(waits.map(displaceableBy)).toEqual([undefined, undefined, undefined, "wait"]);
		await report(["KNOB deps-opt0"]);
		await runOutputs(fixture, 8);
		attached.term.render();

		expect(waits.every(wait => shown(fixture, wait))).toBe(true);
		const history = attached.term.history();
		expect(rowsWith(history, "interrupted by message")).toBe(3);
		expect(rowsWith(history, "KNOB deps-opt0")).toBe(1);
		expect(rowsWith(history, "out-0")).toBe(1);
	});

	it("lets output after a wait whose result came before its card reach scrollback", async () => {
		using attached = attachTerminal(fixture);
		await end(fixture, "w1", "wait", interrupted);
		await fixture.controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: "w1",
			toolName: "wait",
			args: {},
		});
		await runOutputs(fixture, 8);
		attached.term.render();

		const history = attached.term.history();
		expect(rowsWith(history, "interrupted by message")).toBe(1);
		expect(rowsWith(history, "out-0")).toBe(1);
	});

	it("keeps a wait an IRC message landed below as history with its own output", async () => {
		const first = await run(fixture, "w1", "wait", {}, interrupted);
		await report(["KNOB debug=2-split-off"]);
		await fixture.controller.handleEvent({
			type: "irc_message",
			message: {
				role: "custom",
				customType: "irc:incoming",
				content: "Ready",
				display: true,
				details: { from: "0-Main", message: "Ready" },
				timestamp: Date.now(),
			},
		});
		const second = await run(fixture, "w2", "wait", {}, interrupted);

		expect(shown(fixture, first)).toBe(true);
		expect(isSettled(first.block.node)).toBe(true);
		expect(second.call?.run).toBeUndefined();
		expect(rowsWith(renderTranscript(fixture.ctx), "debug=2-split-off")).toBe(1);
	});

	it("re-arms an expired wait: the next wait takes its card, counting the waits and carrying their time", async () => {
		setSystemTime(0);
		const first = await start(fixture, "w1", "wait", { i: "Await reply" });
		setSystemTime(5_000);
		await end(fixture, "w1", "wait", expired);
		expect(toolNode(first).props()).toMatchObject({ expired: true, collapsible: false, took: 5_000 });
		setSystemTime(6_000);
		const second = await start(fixture, "w2", "wait", { i: "Await reply" });
		setSystemTime(9_000);
		await end(fixture, "w2", "wait", expired);

		expect(shown(fixture, first)).toBe(false);
		expect(second.call?.run).toEqual({ waits: 2, earlierMs: 5_000, reports: [] });
		// 5s and 3s waited, not the 1s between them.
		expect(second.call?.state().elapsedMs).toBe(8_000);
		const props = toolNode(second).props();
		expect(props).toMatchObject({ expired: true, collapsible: false, took: 8_000 });
		expect(props.preview).toBeUndefined();
		expect(rowsWith(renderTranscript(fixture.ctx), "2 waits")).toBe(1);
	});

	it("re-arms a wait cut short by a message that showed nothing", async () => {
		const first = await run(fixture, "w1", "wait", {}, interrupted);
		const second = await run(fixture, "w2", "wait", {}, expired);

		expect(shown(fixture, first)).toBe(false);
		expect(second.call?.run?.waits).toBe(2);
		expect(rowsWith(renderTranscript(fixture.ctx), "interrupted by message")).toBe(0);
	});

	it.each([
		{
			between: "a peer message",
			land: (f: Fixture) =>
				f.controller.handleEvent({
					type: "irc_message",
					message: {
						role: "custom",
						customType: "irc:incoming",
						content: "Ready",
						display: true,
						details: { from: "0-Main", message: "Ready" },
						timestamp: Date.now(),
					},
				}),
		},
		// Job output after a wait gave up woke nothing: it is its own block, not the expired card's.
		{ between: "job output", land: () => report(["KNOB late-line"]) },
	])("keeps an expired wait apart from the next when $between lands between them", async ({ land }) => {
		const first = await run(fixture, "w1", "wait", {}, expired);
		await land(fixture);
		const second = await run(fixture, "w2", "wait", {}, expired);

		expect(shown(fixture, first)).toBe(true);
		expect(isSettled(first.block.node)).toBe(true);
		expect(first.call?.run).toBeUndefined();
		expect(second.call?.run).toBeUndefined();
	});

	it("keeps a failed wait as its own card", async () => {
		const first = await run(fixture, "w1", "wait", {}, { content: [{ type: "text", text: "boom" }], isError: true });
		const second = await run(fixture, "w2", "wait", {}, expired);

		expect(shown(fixture, first)).toBe(true);
		expect(second.call?.run).toBeUndefined();
	});
});

function replayContext(overrides: Parameters<typeof createInteractiveModeContext>[0] = {}) {
	const ctx = createInteractiveModeContext(overrides);
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	return { ctx, helpers };
}

const assistantCalls = (calls: { id: string; name: string; arguments: unknown }[], input = 1): AgentMessage =>
	({
		role: "assistant",
		content: calls.map(call => ({ type: "toolCall", ...call })),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: usage(input),
		timestamp: Date.now(),
	}) as AgentMessage;

const todoCall = (id: string) => ({ id, name: "todo", arguments: { op: "view" } });

const toolResult = (toolCallId: string, toolName: string, result: { content: unknown[]; details?: unknown }) =>
	({
		role: "toolResult",
		toolCallId,
		toolName,
		...result,
		isError: false,
		timestamp: Date.now(),
	}) as AgentMessage;

describe("#12248 completed wait turn replay", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => resetSettingsForTest());

	it("retains each wait with its original metrics", () => {
		const messages = [
			assistantCalls([{ id: "w1", name: "wait", arguments: {} }], 4242),
			toolResult("w1", "wait", pollResult(["running"])),
			assistantCalls([{ id: "w2", name: "wait", arguments: {} }], 2121),
			toolResult("w2", "wait", pollResult(["running"])),
		];
		const { ctx, helpers } = replayContext({
			settings: Settings.isolated({ "display.usage.items": [...USAGE_ITEMS] }),
		});
		helpers.renderSessionContext({ messages } as SessionContext);

		const rows = renderTranscript(ctx);
		const polls = rows.flatMap((row, index) => (row.includes("waiting on") ? [index] : []));
		expect(polls).toHaveLength(2);
		// The turn footer also counts tokens; only the request rows carry the metrics.
		const requestRows = rows.map(row => (row.includes("this turn") ? "" : row));
		for (const [i, label] of ["4.2K", "2.1K"].entries()) {
			const metrics = requestRows.findIndex(row => row.includes(label));
			expect(metrics).toBeGreaterThan(polls[i]!);
			if (i === 0) expect(metrics).toBeLessThan(polls[1]!);
			expect(requestRows.filter(row => row.includes(label))).toHaveLength(1);
		}
	});
});

describe("UiHelpers.renderSessionContext folds wait runs", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => resetSettingsForTest());

	const reply = (text: string, call: { id: string; name: string; arguments: unknown }): AgentMessage =>
		({
			...assistantCalls([call]),
			content: [
				{ type: "text", text },
				{ type: "toolCall", ...call },
			],
		}) as AgentMessage;

	it.each([
		{ between: undefined, cards: 1 },
		{ between: "Two knobs in, two to go.", cards: 2 },
	])(
		"replays waits the job output woke as $cards card(s) with a reply of $between between them",
		({ between, cards }) => {
			const second = { id: "w2", name: "wait", arguments: {} };
			const { ctx, helpers } = replayContext();
			helpers.renderSessionContext({
				messages: [
					assistantCalls([{ id: "w1", name: "wait", arguments: {} }]),
					toolResult("w1", "wait", interrupted),
					notify(["KNOB debug=2-split-unpacked"]),
					between === undefined ? assistantCalls([second]) : reply(between, second),
					toolResult("w2", "wait", interrupted),
					notify(["KNOB deps-opt0"]),
				],
			} as SessionContext);

			const rows = renderTranscript(ctx);
			expect(rowsWith(rows, "Background job output")).toBe(cards);
			expect(rowsWith(rows, "interrupted by message")).toBe(0);
			const knobs = ["2-split-unpacked", "deps-opt0"].map(line => rows.findIndex(row => row.includes(line)));
			expect(knobs[1]).toBeGreaterThan(knobs[0]!);
			if (between !== undefined) {
				const text = rows.findIndex(row => row.includes(between));
				expect(text).toBeGreaterThan(knobs[0]!);
				expect(text).toBeLessThan(knobs[1]!);
			}
		},
	);
});

describe("UiHelpers.renderSessionContext replays parallel waits", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => resetSettingsForTest());

	it("lets replies after waits interrupted together reach scrollback", async () => {
		const { ctx, helpers } = replayContext();
		using attached = attachTerminal({ ctx });
		const ids = ["w1", "w2", "w3", "w4"];
		const replies = Array.from(
			{ length: 12 },
			(_, i) => ({ ...assistantCalls([]), content: [{ type: "text", text: `reply-${i}.` }] }) as AgentMessage,
		);
		helpers.renderSessionContext({
			messages: [
				assistantCalls(ids.map(id => ({ id, name: "wait", arguments: {} }))),
				...ids.map(id => toolResult(id, "wait", interrupted)),
				...replies,
			],
		} as SessionContext);
		// Presented blocks settle on a microtask.
		await Promise.resolve();
		attached.term.render();

		const rows = [...attached.term.history(), ...attached.term.screen()];
		expect(rowsWith(rows, "interrupted by message")).toBe(4);
		expect(replies.map((_, i) => rowsWith(rows, `reply-${i}.`))).toEqual(replies.map(() => 1));
	});
});

describe("UiHelpers.renderSessionContext collapses repeated todo snapshots", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("removes the earlier todo snapshot when an assistant message replays two todo calls", async () => {
		const { ctx, helpers } = replayContext();
		helpers.renderSessionContext({
			messages: [
				assistantCalls([todoCall("todo-1"), todoCall("todo-2")]),
				toolResult("todo-1", "todo", todoResult(["plan", "read"])),
				toolResult("todo-2", "todo", todoResult(["fix", "test"])),
			],
		} as SessionContext);

		const out = renderTranscript(ctx).join("\n");
		expect(out).not.toContain("plan");
		expect(out).toContain("fix");
		// The trailing snapshot is sealed as final history by the end-of-rebuild flush.
		await Promise.resolve();
		expect(ctx.shell.transcript.blocks().every(block => isSettled(block.node))).toBe(true);
	});

	it("hands the trailing todo snapshot to the controller during mid-turn rebuild", () => {
		const { ctx, helpers } = replayContext({ session: { isStreaming: true } });
		const eventController = new EventController(ctx);
		ctx.eventController = eventController;
		const inherit = vi.spyOn(eventController, "inheritDisplaceableTodo");

		helpers.renderSessionContext({
			messages: [assistantCalls([todoCall("todo-1")]), toolResult("todo-1", "todo", todoResult(["plan", "read"]))],
		} as SessionContext);

		// Mid-turn rebuild hands the live tail back so a follow-up `todo` event
		// replaces it instead of stacking another panel.
		expect(inherit).toHaveBeenCalledTimes(1);
		const snapshot = inherit.mock.calls[0]![0]!;
		expect(displaceableBy(snapshot)).toBe("todo");
		snapshot.seal();
	});
});
