import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import type { TodoPhase, TodoStatus } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { getLatestTodoPhasesFromEntries, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { buildSessionContext } from "../src/session/session-context";
import type { SessionEntry } from "../src/session/session-entries";
import { toolText } from "./helpers/tool-text";

const TIMESTAMP = "2026-07-25T00:00:00.000Z";
const AUTH_PENDING: TodoPhase[] = [{ name: "Auth", tasks: [{ content: "oauth", status: "pending" }] }];

function newHarness(initial: TodoPhase[] = []) {
	const entries: SessionEntry[] = [];
	const events: AgentEvent[] = [];
	let phases = initial;
	const handlers = new CursorExecHandlers({
		cwd: "/tmp",
		tools: new Map(),
		getTodoPhases: () => phases,
		commitTodoPhases: next => {
			phases = next;
			entries.push({
				type: "custom",
				customType: USER_TODO_EDIT_CUSTOM_TYPE,
				data: { phases: next },
			} as SessionEntry);
		},
		emitEvent: event => {
			events.push(event);
		},
	});
	return {
		entries,
		events,
		current: () => phases,
		sync: (todos: Array<{ content: string; status: TodoStatus }>, mode?: "read") =>
			handlers.todoSync({ merged: false, todos }, "call-1", null, mode),
		settle: (error?: string) => handlers.todoSync(null, "call-1", error),
		// Mirrors `AgentSession.#syncTodoPhasesFromBranch`, the reload path.
		reload: () => getLatestTodoPhasesFromEntries(entries),
		/** Replays `event-controller.ts`'s todo refresh over the emitted events. */
		uiTodos: () => {
			let todos: TodoPhase[] | null = null;
			for (const event of events) {
				if (event.type !== "tool_execution_end" || event.toolName !== "todo" || event.isError) continue;
				const details = event.result.details as { phases?: TodoPhase[] } | undefined;
				if (details?.phases) todos = details.phases;
			}
			return todos;
		},
	};
}

it("reads todo snapshots saved with the retired blocked status back as pending", () => {
	const saved = [{ name: "Work", tasks: [{ content: "wait", status: "blocked", blocker: "approval" }] }];
	const userEdit = { type: "custom", customType: USER_TODO_EDIT_CUSTOM_TYPE, data: { phases: saved } };
	const toolResult = {
		type: "message",
		message: { role: "toolResult", toolName: "todo", details: { op: "append", phases: saved } },
	};
	const expected: TodoPhase[] = [{ name: "Work", tasks: [{ content: "wait", status: "pending" }] }];
	expect(getLatestTodoPhasesFromEntries([userEdit as SessionEntry])).toEqual(expected);
	expect(getLatestTodoPhasesFromEntries([toolResult as SessionEntry])).toEqual(expected);
});

describe("cursor todo persistence", () => {
	// The replay test drives the real todo card, which reads settings.
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	it("persists the newest snapshot so reload and the todo panel agree with session state", () => {
		// Cursor resolves `update_todos` server-side and emits no local `todo` toolResult, so
		// without a committed entry reload drops the list, and without a synthesized
		// tool_execution_end the visible panel stays stale.
		const h = newHarness();
		h.sync([{ content: "step one", status: "in_progress" }]);
		h.sync([
			{ content: "step one", status: "completed" },
			{ content: "step two", status: "in_progress" },
		]);

		const expected: TodoPhase[] = [
			{
				name: "Tasks",
				tasks: [
					{ content: "step one", status: "completed" },
					{ content: "step two", status: "in_progress" },
				],
			},
		];
		expect(h.current()).toEqual(expected);
		expect(h.reload()).toEqual(expected);
		expect(h.uiTodos()).toEqual(expected);
	});

	it("keeps existing phase grouping for tasks the session already knows", () => {
		const h = newHarness([
			{ name: "Foundation", tasks: [{ content: "scaffold", status: "pending" }] },
			...AUTH_PENDING,
		]);
		h.sync([
			{ content: "scaffold", status: "completed" },
			{ content: "oauth", status: "in_progress" },
			{ content: "unknown", status: "pending" },
		]);

		expect(h.reload()).toEqual([
			{ name: "Foundation", tasks: [{ content: "scaffold", status: "completed" }] },
			{ name: "Auth", tasks: [{ content: "oauth", status: "in_progress" }] },
			{ name: "Tasks", tasks: [{ content: "unknown", status: "pending" }] },
		]);
	});

	it("never invents an active task for an all-pending remote snapshot", () => {
		const h = newHarness();
		h.sync([
			{ content: "a", status: "pending" },
			{ content: "b", status: "pending" },
		]);
		expect(h.reload()[0].tasks.every(task => task.status === "pending")).toBe(true);
	});

	it("keeps an unchanged read snapshot from replacing dismissed HUD state", () => {
		const h = newHarness([{ name: "Auth", tasks: [{ content: "oauth", status: "completed" }] }]);
		const before = h.current();
		const result = h.sync([{ content: "oauth", status: "completed" }], "read");

		expect(h.current()).toBe(before);
		expect(h.entries).toEqual([]);
		expect(h.uiTodos()).toBeNull();
		expect(result.details).toBeUndefined();
	});

	it("still replaces and persists a changed read snapshot", () => {
		const h = newHarness(AUTH_PENDING);
		const result = h.sync([{ content: "oauth", status: "completed" }], "read");

		expect(h.current()).not.toBe(AUTH_PENDING);
		expect(h.entries).toHaveLength(1);
		expect(h.reload()).toEqual(h.current());
		expect(h.uiTodos()).toEqual(h.current());
		expect(result.details).toEqual({ phases: h.current(), storage: "session" });
	});

	it("settles the call without phases when the session exposes no todo state", () => {
		// The visible block is rendered from the stream, so it still needs a completion to stop animating.
		const events: AgentEvent[] = [];
		const handlers = new CursorExecHandlers({ cwd: "/tmp", tools: new Map(), emitEvent: e => void events.push(e) });
		handlers.todoSync({ merged: false, todos: [{ content: "a", status: "pending" }] }, "call-1");

		expect(events).toHaveLength(1);
		const settled = events[0];
		if (settled?.type !== "tool_execution_end") throw new Error("expected a completion event");
		expect(settled).toMatchObject({ toolCallId: "call-1", toolName: "todo", isError: false });
		expect(settled.result.details).toBeUndefined();
	});

	// `event-controller` feeds `details.phases` straight into `setTodos`, so a refused
	// `read_todos` echoing the list back would overwrite live UI state.
	it.each([
		["a refusal as success", undefined, { isError: false }],
		["a server error as failure", "boom", { isError: true, content: [{ type: "text", text: "boom" }] }],
	])("settles %s without touching local state", (_label, error, expected) => {
		const h = newHarness(AUTH_PENDING);
		const result = h.settle(error);

		expect(h.current()).toBe(AUTH_PENDING);
		expect(h.entries).toEqual([]);
		expect(h.uiTodos()).toBeNull();
		expect(result).toMatchObject({ toolCallId: "call-1", details: undefined, ...expected });
		expect(h.events).toHaveLength(1);
		expect(h.events[0]).toMatchObject({
			type: "tool_execution_end",
			toolCallId: "call-1",
			isError: expected.isError,
		});
	});

	it("returns a result that survives buildSessionContext and rebuilds the list", () => {
		// No result strips the block as dangling; a summary-only result (no `details.phases`)
		// replays as `Todo 0 tasks` since the card rebuilds rows only from `details.phases`.
		const h = newHarness(AUTH_PENDING);
		const result = h.sync([{ content: "oauth", status: "completed" }]);

		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "todo", arguments: {} }],
			api: "cursor-agent",
			provider: "cursor",
			model: "cursor-composer-2.5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		};
		const messages = [
			{ role: "user", content: [{ type: "text", text: "track it" }], timestamp: 1 },
			assistant,
			result,
		];
		const entries = messages.map((message, i) => ({
			type: "message",
			id: `m${i}`,
			parentId: i ? `m${i - 1}` : null,
			timestamp: TIMESTAMP,
			message,
		})) as SessionEntry[];

		const context = buildSessionContext(entries, undefined, undefined, { transcript: true });
		const rebuilt = context.messages.find(message => message.role === "assistant");
		expect(rebuilt?.content.some(block => block.type === "toolCall" && block.id === "call-1")).toBe(true);

		const replayed = context.messages.find(
			(message): message is typeof result => message.role === "toolResult" && message.toolCallId === "call-1",
		);
		if (!replayed) throw new Error("expected the paired result to survive the rebuild");
		const rendered = toolText({
			name: "todo",
			args: {},
			result: { content: replayed.content, details: replayed.details, isError: replayed.isError },
			expanded: true,
		});
		expect(rendered).toContain("oauth");
		expect(rendered).not.toContain("0 tasks");
	});
});
