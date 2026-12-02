import { describe, expect, it } from "bun:test";
import { type BlockState, handleServerMessage } from "@oh-my-pi/pi-ai/providers/cursor";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	type AgentClientMessage,
	AgentClientMessageSchema,
	AgentServerMessageSchema,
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

type ProtoUnknownField = { no: number; wireType: number; data: Uint8Array };
type ProtoUnknownBag = { $unknown?: ProtoUnknownField[] };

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

async function dispatchQuery(query: InteractionQuery): Promise<Buffer[]> {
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
		assistantMessage([], { api: "cursor-agent", provider: "cursor", model: "cursor-composer-2.5", timestamp: 1 }),
		new AssistantMessageEventStream(),
		emptyBlockState(),
		new Map(),
		h2Request,
		undefined,
		undefined,
		{ sawTokenDelta: false },
		[],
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
