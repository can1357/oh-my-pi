import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type AsideBoundary, type AsideMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTodoMidRunNudges } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	createTestSession,
	createTodoSession,
	disposeTestSessions,
	emitTextStop,
	emitToolRoundTrip,
} from "./helpers/t-agent-session-7";

/**
 * Regression coverage for issue #3651: the mid-run todo nudge is a MODEL-ONLY hint (hidden custom
 * message, no `todo_reminder` event), separate from the user-visible stop-time ladder. Only
 * successful mutating tool results tick it; a `todo` state write re-arms it; `todo.midRunNudges`
 * shapes the budget (`off`, `capped` after two unanswered nudges, `backoff` doubling 12→192).
 *
 * Drives the aside provider directly: the agent loop polls it between tool-use turns, so polling it
 * after synthesized `message_end` events mirrors that injection point without a real model.
 */
type AsideProvider = (boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>;
const kAside = Symbol("test.asideProvider");
type TaggedAgent = Agent & { [kAside]?: AsideProvider };

const THRESHOLD = 12; // MID_RUN_NUDGE_MUTATION_THRESHOLD
const CEILING = THRESHOLD * 2 ** 4; // after MID_RUN_NUDGE_BACKOFF_DOUBLINGS
const NUDGE_TYPE = "mid-run-todo-nudge";

describe("AgentSession mid-run todo reconciliation nudge", () => {
	let session: AgentSession;
	let settings: Settings;
	let reminders: number[];
	let asideProvider: AsideProvider | undefined;

	beforeEach(() => {
		// Capture the aside provider AgentSession installs, tagged on this session's agent only.
		const original = Agent.prototype.setAsideMessageProvider;
		vi.spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementation(function (this: TaggedAgent, fn) {
			if (fn) this[kAside] ??= fn;
			original.call(this, fn);
		});
		({ session, settings, reminders } = createTodoSession(["Sweep call sites", "Update tests", "Polish docs"]));
		asideProvider = (session.agent as TaggedAgent)[kAside];
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	function emit(toolName: string, count: number, result?: { isError?: boolean; details?: unknown }): void {
		for (let i = 0; i < count; i++) emitToolRoundTrip(session, toolName, result);
	}

	/** Polls the aside provider in the same task as the emits: the counter must update synchronously (PR #3652). */
	function drainNudges(): CustomMessage[] {
		if (!asideProvider) throw new Error("aside provider was never captured");
		const result = asideProvider("work");
		if (result instanceof Promise) throw new Error("aside provider unexpectedly returned a Promise");
		return result
			.map(entry => (typeof entry === "function" ? entry() : entry))
			.filter((m): m is CustomMessage => m?.role === "custom" && m.customType === NUDGE_TYPE);
	}

	/** Fires one ignored nudge per runway; returns how many fired. */
	function ignoreNudges(runways: number[]): number {
		let fired = 0;
		for (const runway of runways) {
			emit("edit", runway);
			fired += drainNudges().length;
		}
		return fired;
	}

	it.each([
		[
			"read-only exploration",
			[
				["grep", THRESHOLD],
				["read", THRESHOLD * 2],
			],
		],
		["mutations below the threshold", [["edit", THRESHOLD - 1]]],
		[
			"a `todo` call resetting the counter mid-window",
			[
				["write", THRESHOLD - 1],
				["todo", 1],
				["write", THRESHOLD - 1],
			],
		],
	] as const)("stays silent for %s", (_label, steps) => {
		for (const [tool, count] of steps) emit(tool, count);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([]);
	});

	it("errored mutating results do not tick the counter", () => {
		emit("bash", THRESHOLD, { isError: true });
		expect(drainNudges()).toEqual([]);
	});

	it("injects a hidden custom nudge at the threshold — no event, no render", () => {
		emit("edit", THRESHOLD);
		const nudges = drainNudges();
		expect(nudges.length).toBe(1);
		expect(nudges[0].display).toBe(false);
		const text = typeof nudges[0].content === "string" ? nudges[0].content : "";
		expect(text).toContain("<system-reminder>");
		expect(text).toContain("3 todo items");
		// Gentle hint, not the stop-time ladder: no per-task enumeration, no attempt counter.
		expect(text).not.toContain("Sweep call sites");
		expect(text).not.toMatch(/reminder \d\/\d/i);
		expect(reminders).toEqual([]);
		// The counter reset: an immediate re-poll does not re-inject.
		expect(drainNudges()).toEqual([]);
	});

	it("capped (default) stops after two unanswered nudges per prompt cycle", () => {
		expect(cfgTodoMidRunNudges.get(settings)).toBe("capped");
		expect(ignoreNudges(Array(4).fill(THRESHOLD))).toBe(2);
		emit("edit", CEILING);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([]);
	});

	it("backoff doubles the runway after each ignored nudge, then settles at the ceiling", () => {
		cfgTodoMidRunNudges.set(settings, "backoff");
		for (const runway of [THRESHOLD, THRESHOLD * 2, THRESHOLD * 4, THRESHOLD * 8, CEILING]) {
			emit("edit", runway - 1);
			expect(drainNudges()).toEqual([]);
			emit("edit", 1);
			expect(drainNudges().map(nudge => nudge.display)).toEqual([false]);
			expect(drainNudges()).toEqual([]);
		}
		for (let cycle = 0; cycle < 2; cycle++) {
			emit("edit", CEILING);
			expect(drainNudges().length).toBe(1);
		}
		expect(reminders).toEqual([]);
	});

	it.each([
		["capped", [THRESHOLD, THRESHOLD]],
		["backoff", [THRESHOLD, THRESHOLD * 2]],
	] as const)("%s: only a todo state write re-arms the nudge budget", (mode, runways) => {
		cfgTodoMidRunNudges.set(settings, mode);
		expect(ignoreNudges([...runways])).toBe(2);
		// Neither a view, a failed attempt, nor a details-less (Cursor read snapshot) result wrote
		// state; for backoff each check stays below the next runway (48).
		for (const result of [
			{ details: { op: "view", phases: [] } },
			{ isError: true, details: { op: "done", phases: [] } },
			{},
		]) {
			emit("todo", 1, result);
			emit("edit", THRESHOLD);
			expect(drainNudges()).toEqual([]);
		}
		// The agent acted on a nudge and wrote todo state — the path native, Cursor, and bridged calls share.
		session.setTodoPhases([{ name: "Refactor pass", tasks: [{ content: "Sweep call sites", status: "pending" }] }]);
		emit("edit", THRESHOLD);
		expect(drainNudges().length).toBe(1);
		expect(reminders).toEqual([]);
	});

	it("off never nudges, and a mode change applies on the next nudge decision", () => {
		cfgTodoMidRunNudges.set(settings, "off");
		expect(ignoreNudges(Array(4).fill(CEILING))).toBe(0);
		expect(reminders).toEqual([]);
		cfgTodoMidRunNudges.set(settings, "capped");
		expect(drainNudges().length).toBe(1);
	});

	it("stays silent when `todo` is not in the active-tool list, even if `todo.enabled` is still on", async () => {
		// Asking the model to call a tool missing from its schema would produce fabricated tool calls.
		await session.setActiveToolsByName([]);
		emit("edit", THRESHOLD);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([]);
	});

	it("does not spend the pre-stop mutation count immediately after a stop-time reminder", async () => {
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		emit("edit", THRESHOLD - 1);
		emitTextStop(session, "paused for instruction");
		await session.waitForIdle();
		// The stop-time path is the user-visible ladder: it emits the event and resets the counter.
		expect(reminders).toEqual([1]);
		emit("edit", 1);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([1]);
	});
});

describe("AgentSession mid-run todo nudge through the agent loop", () => {
	afterEach(disposeTestSessions);

	const writeTool: AgentTool = {
		name: "write",
		label: "write",
		description: "write",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "written" }] }),
	};
	const todoTool: AgentTool = { ...writeTool, name: "todo", label: "todo", description: "todo" };

	async function runEdits(edits: number) {
		const { session, mock } = createTestSession({
			tools: [todoTool, writeTool],
			settings: { "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 0 },
			responses: [
				{
					content: Array.from({ length: edits }, (_, i) => ({
						type: "toolCall" as const,
						id: `w${i}`,
						name: "write",
						arguments: {},
					})),
				},
			],
			mock: { handler: () => ({ content: ["done"] }) },
			// The session's own converter, as production wires it: the Agent's default drops custom messages.
			agent: { convertToLlm },
		});
		session.setTodoPhases([{ name: "Work", tasks: [{ content: "task", status: "pending" }] }]);
		await session.prompt("Make the edits.");
		// The nudge is the run's only custom message, which reaches the provider as developer context.
		return mock.calls.map(call => ({
			toolResults: call.context.messages.filter(m => m.role === "toolResult").length,
			nudge: call.context.messages.some(m => m.role === "developer"),
		}));
	}

	// Failure mode: the loop polls its work-boundary asides before the session has counted the turn's tool results,
	// so the nudge misses the request right after the edits and arrives once the work is done, starting a model call
	// on a turn that had already finished.
	it("puts the nudge in the request right after the edits that reach the threshold, and starts no later call", async () => {
		expect(await runEdits(THRESHOLD)).toEqual([
			{ toolResults: 0, nudge: false },
			{ toolResults: THRESHOLD, nudge: true },
		]);
	});

	it("puts no nudge in any request below the threshold", async () => {
		expect(await runEdits(THRESHOLD - 1)).toEqual([
			{ toolResults: 0, nudge: false },
			{ toolResults: THRESHOLD - 1, nudge: false },
		]);
	});
});
