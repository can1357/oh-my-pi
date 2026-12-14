import { describe, expect, it } from "bun:test";
import { type BlockState, handleServerMessage } from "@oh-my-pi/pi-ai/providers/cursor";
import { CursorExecOrder } from "@oh-my-pi/pi-ai/providers/cursor/exec-order";
import type {
	AssistantMessage,
	CursorExecHandlers,
	CursorToolResultHandler,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	type AgentClientMessage,
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	type AskQuestionArgs,
	AskQuestionArgs_OptionSchema,
	AskQuestionArgs_QuestionSchema,
	AskQuestionArgsSchema,
	AskQuestionInteractionQuerySchema,
	CreatePlanRequestQuerySchema,
	ExaFetchRequestQuerySchema,
	ExaSearchRequestQuerySchema,
	type InteractionQuery,
	InteractionQuerySchema,
	SetupVmEnvironmentArgsSchema,
	SwitchModeRequestQuerySchema,
	WebSearchRequestQuerySchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

import { assistantMessage } from "./helpers/tai8";
import { toolResultMessage } from "./helpers/uai2";

type ProtoUnknownField = { no: number; wireType: number; data: Uint8Array };
type ProtoUnknownBag = { $unknown?: ProtoUnknownField[] };

const cursorOutput = () =>
	assistantMessage([], { api: "cursor-agent", provider: "cursor", model: "cursor-composer-2.5", timestamp: 1 });

function emptyBlockState(): BlockState {
	return {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: () => {},
		setThinkingBlock: () => {},
		setToolCall: () => {},
		setFirstTokenTime: () => {},
	};
}

function decodeConnectFrame(frame: Buffer): AgentClientMessage {
	return fromBinary(AgentClientMessageSchema, frame.subarray(5));
}

async function dispatchQuery(
	query: InteractionQuery,
	execHandlers?: CursorExecHandlers,
	run: {
		onToolResult?: CursorToolResultHandler;
		output?: AssistantMessage;
		state?: BlockState;
		signal?: AbortSignal;
	} = {},
): Promise<Buffer[]> {
	const frames: Buffer[] = [];
	const h2Request = {
		write(chunk: Buffer) {
			frames.push(chunk);
			return true;
		},
	} as unknown as Parameters<typeof handleServerMessage>[5];
	const serverMsg = create(AgentServerMessageSchema, {
		message: { case: "interactionQuery", value: query },
	});
	await handleServerMessage(
		serverMsg,
		run.output ?? cursorOutput(),
		new AssistantMessageEventStream(),
		run.state ?? emptyBlockState(),
		new Map(),
		h2Request,
		execHandlers,
		run.onToolResult,
		{ sawTokenDelta: false },
		[],
		[],
		undefined,
		false,
		run.signal,
	);
	return frames;
}

const webFetchQuery = create(InteractionQuerySchema, { id: 18 });
const unknown: ProtoUnknownBag = webFetchQuery; // The server sends WebFetch as unnamed field 9.
unknown.$unknown = [{ no: 9, wireType: 2, data: new Uint8Array([0x02, 0x0a, 0x00]) }];

async function expectReply(query: InteractionQuery, reply: string, result: unknown) {
	const frames = await dispatchQuery(query);
	expect(frames).toHaveLength(1);
	expect(decodeConnectFrame(frames[0]!).message).toMatchObject({
		case: "interactionResponse",
		value: { id: query.id, result: { case: reply, value: { result } } },
	});
}

const cases: Array<[InteractionQuery["query"], string, unknown]> = [
	[
		{ case: "webSearchRequestQuery", value: create(WebSearchRequestQuerySchema) },
		"webSearchRequestResponse",
		{ case: "approved" },
	],
	[
		{ case: "exaSearchRequestQuery", value: create(ExaSearchRequestQuerySchema) },
		"exaSearchRequestResponse",
		{ case: "approved" },
	],
	[
		{ case: "exaFetchRequestQuery", value: create(ExaFetchRequestQuerySchema) },
		"exaFetchRequestResponse",
		{ case: "approved" },
	],
	[
		{ case: "askQuestionInteractionQuery", value: create(AskQuestionInteractionQuerySchema) },
		"askQuestionInteractionResponse",
		{ result: { case: "rejected" } },
	],
	[
		{ case: "switchModeRequestQuery", value: create(SwitchModeRequestQuerySchema) },
		"switchModeRequestResponse",
		{ case: "rejected" },
	],
	[
		{ case: "createPlanRequestQuery", value: create(CreatePlanRequestQuerySchema) },
		"createPlanRequestResponse",
		{ result: { case: "error" } },
	],
];
const option = (id: string, label: string) => create(AskQuestionArgs_OptionSchema, { id, label });

/** A repeated label, a repeated question id, and a question without options or id. */
function askQuery(id: number, flags: Partial<AskQuestionArgs> = {}, toolCallId = "tool_ask_1"): InteractionQuery {
	const questions = [
		{
			id: "db",
			prompt: "Database?",
			options: [option("sqlite", "SQLite"), option("pg", "Postgres"), option("pg_cloud", "Postgres")],
		},
		{
			id: "db",
			prompt: "Extras?",
			allowMultiple: true,
			options: [option("cache", "Cache"), option("queue", "Queue")],
		},
		{ prompt: "Why?" },
	].map(question => create(AskQuestionArgs_QuestionSchema, question));
	const value = create(AskQuestionInteractionQuerySchema, {
		toolCallId,
		args: create(AskQuestionArgsSchema, { title: "Pick storage", ...flags, questions }),
	});
	return create(InteractionQuerySchema, { id, query: { case: "askQuestionInteractionQuery", value } });
}

const askQueryForm =
	"<form><p>Pick storage</p>" +
	'<fieldset><legend>Database?</legend><label><input type="radio" name="cursor_q1" value="sqlite"> SQLite</label><label><input type="radio" name="cursor_q1" value="pg"> Postgres</label><label><input type="radio" name="cursor_q1" value="pg_cloud"> Postgres</label></fieldset>' +
	'<fieldset><legend>Extras?</legend><label><input type="checkbox" name="cursor_q2" value="cache"> Cache</label><label><input type="checkbox" name="cursor_q2" value="queue"> Queue</label></fieldset>' +
	'<fieldset><label>Why? <input type="text" name="cursor_q3"></label></fieldset>' +
	"</form>";

/** The `AskQuestionResult` Cursor receives for query `id`. */
const askReply = async (id: number, frames: Promise<Buffer[]> | Buffer[], result: unknown) =>
	expect(decodeConnectFrame((await frames)[0]!).message.value).toMatchObject({
		id,
		result: { case: "askQuestionInteractionResponse", value: { result: { result } } },
	});
const rejected = (reason: unknown) => ({ case: "rejected", value: { reason } });
const askResult = (text: string, overrides: Partial<ToolResultMessage> = {}) =>
	toolResultMessage("tool_ask_1", text, { toolName: "ask", ...overrides });

describe("cursor native AskQuestion bridge", () => {
	it("answers through the host ask handler with option ids and typed text", async () => {
		const calls: unknown[] = [];
		const recorded: ToolResultMessage[] = [];
		const output = cursorOutput();
		const data = { cursor_q1: "pg_cloud", cursor_q2: ["cache", "queue", "and a CDN"], cursor_q3: "because" };
		const askQuestion = async (call: unknown) => (
			calls.push(call),
			askResult("User answers: …", { details: { data } })
		);
		const frames = await dispatchQuery(
			askQuery(30),
			{ askQuestion },
			{ output, onToolResult: r => void recorded.push(r) },
		);

		expect(calls).toEqual([{ toolCallId: "tool_ask_1", args: { html: askQueryForm } }]);
		expect(output.content).toMatchObject([{ type: "toolCall", id: "tool_ask_1", name: "ask" }]);
		expect(recorded).toMatchObject([{ toolCallId: "tool_ask_1", toolName: "ask", isError: false }]);
		await askReply(30, frames, {
			case: "success",
			value: {
				answers: [
					{ questionId: "db", selectedOptionIds: ["pg_cloud"], freeformText: "" },
					{ questionId: "db", selectedOptionIds: ["cache", "queue"], freeformText: "and a CDN" },
					{ questionId: "", selectedOptionIds: [], freeformText: "because" },
				],
			},
		});
	});

	it("shows one question at a time; an abort pairs the open one inside the abort event and skips the queued one", async () => {
		// The Agent finalizes an aborted turn without waiting for the handler; the resolved `ask` block is paired only
		// if its result is reserved by then.
		const state = emptyBlockState();
		state.execOrder = new CursorExecOrder();
		const controller = new AbortController();
		const opened: string[] = [];
		const recorded: ToolResultMessage[] = [];
		const handlers: CursorExecHandlers = {
			askQuestion: async (call, frame) => {
				opened.push(call.toolCallId);
				const aborted = Promise.withResolvers<void>();
				frame?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				return askResult("Ask input was cancelled", { isError: true });
			},
		};
		const run = { state, signal: controller.signal, onToolResult: (r: ToolResultMessage) => void recorded.push(r) };
		const first = dispatchQuery(askQuery(40), handlers, run);
		const second = dispatchQuery(askQuery(41, {}, "tool_ask_2"), handlers, run);
		await Bun.sleep(0);
		expect(opened).toEqual(["tool_ask_1"]);
		controller.abort();
		expect(recorded).toMatchObject([
			{ toolCallId: "tool_ask_1", isError: true, content: [{ type: "text", text: "Question was cancelled" }] },
		]);
		await askReply(40, first, rejected("Ask input was cancelled"));
		await askReply(41, second, rejected("Question was cancelled"));
		expect(opened).toEqual(["tool_ask_1"]);
	});

	const answered = { data: { cursor_q1: "pg" } };
	it.each<[string, Partial<AskQuestionArgs>, object, CursorToolResultHandler | undefined, unknown]>([
		// A timeout submits whatever the form held; that is not the user's answer.
		["a timed-out form", {}, { ...answered, timedOut: true }, undefined, "User answers: …"],
		// A host replacement without the form data no longer carries the answer.
		["a result the host replaced", {}, answered, () => askResult("Blocked by policy"), "Blocked by policy"],
		// Opening the dialog would answer with the form data instead.
		["an async question", { runAsync: true }, answered, undefined, expect.stringContaining("Async")],
		[
			"an async completion",
			{ asyncOriginalToolCallId: "tool_ask_0" },
			answered,
			undefined,
			expect.stringContaining("Async"),
		],
	])("rejects %s", async (_label, flags, details, onToolResult, reason) => {
		const askQuestion = async () => askResult("User answers: …", { details });
		await askReply(32, dispatchQuery(askQuery(32, flags), { askQuestion }, { onToolResult }), rejected(reason));
	});
});

describe("cursor interaction query handshake", () => {
	for (const [index, [query, reply, result]] of cases.entries()) {
		it(`answers ${query.case} with ${reply}`, async () => {
			await expectReply(create(InteractionQuerySchema, { id: 11 + index, query }), reply, result);
		});
	}

	it("approves unnamed field-9 permissions with length-prefixed WebFetch framing", async () => {
		await expectReply(webFetchQuery, "webFetchRequestResponse", { case: "approved" });
	});

	it.each<[string, InteractionQuery["query"]]>([
		["VM setup", { case: "setupVmEnvironmentArgs", value: create(SetupVmEnvironmentArgsSchema) }],
		["an empty query", { case: undefined }],
	])("does not invent a response for %s", async (_name, query) => {
		expect(await dispatchQuery(create(InteractionQuerySchema, { id: 19, query }))).toEqual([]);
	});
});
