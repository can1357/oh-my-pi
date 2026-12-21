import { describe, expect, it } from "bun:test";
import {
	type BlockState,
	processInteractionUpdate,
	type ToolCallState,
	type UsageState,
} from "@oh-my-pi/pi-ai/providers/cursor";
import type { AssistantMessage, CursorTodoSnapshot, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	AgentServerMessageSchema,
	InteractionUpdateSchema,
	McpArgsSchema,
	McpToolCallSchema,
	ReadTodosArgsSchema,
	ReadTodosResultSchema,
	ReadTodosSuccessSchema,
	ReadTodosToolCallSchema,
	type TodoItem,
	TodoItemSchema,
	type ToolCall,
	ToolCallCompletedUpdateSchema,
	ToolCallSchema,
	ToolCallStartedUpdateSchema,
	UpdateTodosArgsSchema,
	UpdateTodosErrorSchema,
	UpdateTodosResultSchema,
	UpdateTodosSuccessSchema,
	UpdateTodosToolCallSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

interface SyncCall {
	snapshot: CursorTodoSnapshot | null;
	toolCallId: string;
	error: string | null;
}

function newHarness() {
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	const syncCalls: SyncCall[] = [];
	const toolResults: ToolResultMessage[] = [];
	let textBlock: BlockState["currentTextBlock"] = null;
	let thinkingBlock: BlockState["currentThinkingBlock"] = null;
	let toolCall: ToolCallState | null = null;
	const state: BlockState = {
		get currentTextBlock() {
			return textBlock;
		},
		get currentThinkingBlock() {
			return thinkingBlock;
		},
		get currentToolCall() {
			return toolCall;
		},
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: b => {
			textBlock = b;
		},
		setThinkingBlock: b => {
			thinkingBlock = b;
		},
		setToolCall: t => {
			toolCall = t;
		},
		setFirstTokenTime: () => {},
		onTodoSnapshot: (snapshot, toolCallId, error) => {
			syncCalls.push({ snapshot, toolCallId, error });
			// Stands in for the host's phase-grouped result: the provider must
			// persist it verbatim rather than synthesizing its own.
			return {
				role: "toolResult",
				toolCallId,
				toolName: "todo",
				content: [{ type: "text", text: error ?? "host result" }],
				isError: error !== null,
				timestamp: 0,
			};
		},
		onToolResult: result => {
			toolResults.push(result);
			return result;
		},
	};
	return {
		output,
		stream,
		state,
		usageState: { sawTokenDelta: false } satisfies UsageState,
		syncCalls,
		toolResults,
	};
}

type Harness = {
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	state: BlockState;
	usageState: UsageState;
	syncCalls: SyncCall[];
	toolResults: ToolResultMessage[];
};

function applyUpdate(h: Harness, update: unknown) {
	processInteractionUpdate(update as never, h.output, h.stream, h.state, h.usageState);
}

function todoBlocks(h: Harness): ToolCallState[] {
	return h.output.content.filter((c): c is ToolCallState => c.type === "toolCall" && c.name === "todo");
}

describe("cursor native todo bridge (wire-encoded protobuf)", () => {
	function wireUpdate(kind: "toolCallStarted" | "toolCallCompleted", toolCall?: ToolCall): unknown {
		// `toolCall` is optional on the wire: omitting it exercises a completion
		// frame that carries no result at all.
		const value =
			kind === "toolCallStarted"
				? create(ToolCallStartedUpdateSchema, { callId: "call-1", toolCall })
				: create(ToolCallCompletedUpdateSchema, { callId: "call-1", toolCall });
		const server = create(AgentServerMessageSchema, {
			message: {
				case: "interactionUpdate",
				value: create(InteractionUpdateSchema, { message: { case: kind, value } } as never),
			},
		});
		// handleServerMessage forwards `message.value` to processInteractionUpdate.
		return fromBinary(AgentServerMessageSchema, toBinary(AgentServerMessageSchema, server)).message.value;
	}

	function items(rows: Array<[string, string, number, string[]?]>) {
		return rows.map(([id, content, status, dependencies]) =>
			create(TodoItemSchema, { id, content, status, dependencies }),
		);
	}

	function successResult(todos: TodoItem[], totalCount: number, wasMerge = false) {
		return create(UpdateTodosResultSchema, {
			result: {
				case: "success",
				value: create(UpdateTodosSuccessSchema, { todos, totalCount, wasMerge }),
			},
		});
	}

	// `read_todos` settles on its own result message: no `was_merge`, and a
	// `total_count` that reports the full size even when rows are withheld.
	function readSuccessResult(todos: TodoItem[], totalCount: number) {
		return create(ReadTodosResultSchema, {
			result: { case: "success", value: create(ReadTodosSuccessSchema, { todos, totalCount }) },
		});
	}

	function updateCall(todos: TodoItem[], totalCount = todos.length, wasMerge = false): ToolCall {
		return create(ToolCallSchema, {
			tool: {
				case: "updateTodosToolCall",
				value: create(UpdateTodosToolCallSchema, {
					args: create(UpdateTodosArgsSchema, {
						todos: items([["requested", "not the server snapshot", 1]]),
						merge: wasMerge,
					}),
					result: successResult(todos, totalCount, wasMerge),
				}),
			},
		});
	}

	function readCall(
		todos: TodoItem[],
		totalCount = todos.length,
		args: { statusFilter?: number[]; idFilter?: string[] } = {},
	): ToolCall {
		return create(ToolCallSchema, {
			tool: {
				case: "readTodosToolCall",
				value: create(ReadTodosToolCallSchema, {
					args: create(ReadTodosArgsSchema, args),
					result: readSuccessResult(todos, totalCount),
				}),
			},
		});
	}

	/** A completed `update_todos` the server rejected outright. */
	function errorCall(error: string): ToolCall {
		return create(ToolCallSchema, {
			tool: {
				case: "updateTodosToolCall",
				value: create(UpdateTodosToolCallSchema, {
					args: create(UpdateTodosArgsSchema, { todos: [], merge: false }),
					result: create(UpdateTodosResultSchema, {
						result: { case: "error", value: create(UpdateTodosErrorSchema, { error }) },
					}),
				}),
			},
		});
	}

	function drive(toolCall: ToolCall, options: { host?: "missing" | "broken"; omitCompletion?: boolean } = {}) {
		const h = newHarness();
		if (options.host === "missing") h.state.onTodoSnapshot = undefined;
		if (options.host === "broken")
			h.state.onTodoSnapshot = () => {
				throw new Error("session persistence failed");
			};
		applyUpdate(h, wireUpdate("toolCallStarted", toolCall));
		const blocks = todoBlocks(h);
		expect(blocks).toHaveLength(1);
		// Cursor owns execution; the shared tool loop must never rerun this call.
		expect(blocks[0][kCursorExecResolved]).toBe(true);
		applyUpdate(h, wireUpdate("toolCallCompleted", options.omitCompletion ? undefined : toolCall));
		return { ...h, block: blocks[0] };
	}

	function expectPaired(h: Harness, toolCallId: string, text: string, isError = false) {
		expect(h.state.currentToolCall).toBeNull();
		expect(h.toolResults).toMatchObject([
			{
				role: "toolResult",
				toolCallId,
				toolName: "todo",
				isError,
				content: [{ type: "text", text }],
			},
		]);
	}

	const row = items([["1", "one task", 2]]);
	const finished = updateCall(items([["1", "only task", 3]]));
	const collided = updateCall(
		items([
			["1", "same task", 1],
			["2", "same task", 3],
		]),
	);
	const dependencies = (status: number) =>
		items([
			["1", "blocker task", status],
			["2", "dependent task", 1, ["1"]],
		]);

	it.each([
		[
			"merged update",
			updateCall(
				items([
					["1", "done task", 3],
					["2", "active task", 2],
					["3", "dropped", 4],
				]),
				3,
				true,
			),
			{
				todos: [
					{ content: "done task", status: "completed" },
					{ content: "active task", status: "in_progress" },
					{ content: "dropped", status: "abandoned" },
				],
				merged: true,
			},
		],
		["complete read", readCall(row), { todos: [{ content: "one task", status: "in_progress" }], merged: false }],
		["authoritative clear", updateCall([]), { todos: [], merged: false }],
		[
			"completed dependencies",
			updateCall(dependencies(3)),
			{
				todos: [
					{ content: "blocker task", status: "completed" },
					{ content: "dependent task", status: "pending" },
				],
				merged: false,
			},
		],
	] as const)("mirrors and pairs a wire %s", (_, call, snapshot) => {
		const h = drive(call);
		expect(h.syncCalls).toEqual([
			{ snapshot: { ...snapshot, todos: [...snapshot.todos] }, toolCallId: h.block.id, error: null },
		]);
		expect(h.block.arguments).toEqual(snapshot);
		expectPaired(h, h.block.id, "host result");
	});

	it.each([
		["partial read", readCall(row, 5), false],
		["partial update", updateCall(row, 5), false],
		["partial update with no rows", updateCall([], 3), false],
		["ambiguous empty read", readCall([]), false],
		["status filter", readCall(row, 1, { statusFilter: [2] }), false],
		["id filter", readCall(row, 1, { idFilter: ["1"] }), false],
		[
			"empty row content",
			updateCall(
				items([
					["1", "real task", 1],
					["2", "", 1],
				]),
			),
			false,
		],
		["colliding row content", collided, false],
		["unresolved dependency", updateCall(dependencies(1)), false],
		["absent toolCall on completion", finished, true],
	] as const)("settles %s without mirroring or wiping local tasks", (_, call, omitCompletion) => {
		const h = drive(call, { omitCompletion });
		expect(h.syncCalls).toEqual([{ snapshot: null, toolCallId: h.block.id, error: null }]);
		expectPaired(h, h.block.id, "host result");
	});

	it("persists a server error instead of clearing or falsely succeeding", () => {
		const h = drive(errorCall("boom"));
		expect(h.syncCalls).toEqual([{ snapshot: null, toolCallId: h.block.id, error: "boom" }]);
		expectPaired(h, h.block.id, "boom", true);
	});

	it.each([
		["server snapshot", finished, "1/1 tasks completed", false],
		["refused snapshot", collided, "Todo snapshot not mirrored", false],
		["server failure", errorCall("boom"), "boom", true],
	] as const)("persists a paired %s even without a host handler", (_, call, text, isError) => {
		const h = drive(call, { host: "missing" });
		expect(h.syncCalls).toEqual([]);
		expectPaired(h, h.block.id, text, isError);
	});

	it("settles a host sync exception as a paired failure", () => {
		const h = drive(finished, { host: "broken" });
		expectPaired(h, h.block.id, "session persistence failed", true);
	});

	it("recognizes an MCP call through the wire-encoded oneof, start and completion", () => {
		const h = newHarness();
		const mcpCall = (args: Record<string, Uint8Array>) =>
			create(ToolCallSchema, {
				tool: {
					case: "mcpToolCall",
					value: create(McpToolCallSchema, {
						args: create(McpArgsSchema, {
							// `name` and `toolName` differ on purpose: the block must be
							// named the same way `decodeMcpCall` names the paired result,
							// which prefers `toolName`.
							name: "fixture_report",
							toolName: "mcp__fixture_report",
							toolCallId: "call-mcp-wire",
							providerIdentifier: "pi-agent",
							args,
						}),
					}),
				},
			});
		applyUpdate(h, wireUpdate("toolCallStarted", mcpCall({})));
		applyUpdate(h, wireUpdate("toolCallCompleted", mcpCall({ query: new TextEncoder().encode('"weather"') })));

		const blocks = h.output.content.filter((block): block is ToolCallState => block.type === "toolCall");
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({ id: "call-mcp-wire", name: "mcp__fixture_report" });
		// The completion read is what merges the decoded args onto the block.
		expect(blocks[0].arguments).toMatchObject({ query: "weather" });
	});
});

it("settles flat update errors and absent results without replacing the requested arguments", () => {
	for (const error of ["quota exceeded", undefined]) {
		const h = newHarness();
		const args = { todos: [{ content: "requested", status: 1 }] };
		const update = (kind: string, toolCall: object) =>
			applyUpdate(h, { message: { case: kind, value: { callId: "flat-1", toolCall } } });
		update("toolCallStarted", { updateTodosToolCall: { args } });
		const before = todoBlocks(h)[0].arguments;
		const result = error ? { result: { case: "error", value: { error } } } : undefined;
		update("toolCallCompleted", { updateTodosToolCall: { args, result } });
		expect(h.syncCalls).toEqual([{ snapshot: null, toolCallId: todoBlocks(h)[0].id, error: error ?? null }]);
		expect(todoBlocks(h)[0].arguments).toEqual(before);
	}
});
