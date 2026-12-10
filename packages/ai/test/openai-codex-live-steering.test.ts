import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { planSteeredRequest } from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import {
	type OpenAICodexResponsesOptions,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { stream as rootedStream } from "@oh-my-pi/pi-ai/stream";
import type {
	FetchImpl,
	LiveSteerClaim,
	LiveSteering,
	Message,
	Model,
	ProviderSessionState,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { createCodexModel } from "./helpers";
import { refusalRows, refusingAdmission } from "./helpers/refusing-admission";
import {
	CHATGPT_BACKEND,
	captureFetch,
	createCodexTestToken,
	DEFAULT_USAGE,
	installCodexTestHooks,
	installScriptedWebSocket,
	type MockWebSocket,
	sseResponse,
	toSse,
} from "./helpers/tai5";

installCodexTestHooks();
/** Fresh per test: a refused lane is remembered process-wide, keyed by account. */
let accountId: string;
beforeEach(() => {
	accountId = crypto.randomUUID();
});

type Frame = Record<string, unknown>;
type State = Map<string, ProviderSessionState>;

const SYSTEM = ["You are a helpful assistant."];
const MODEL = createCodexModel("gpt-6-sol", { baseUrl: CHATGPT_BACKEND, preferWebsockets: true });
const CALL = { type: "function_call", id: "fc_1", call_id: "call_1", name: "status", arguments: "{}" };
const ACCEPTED = { type: "response.steer.accepted", steer: { id: "steer_1", previous_response_id: "resp_1" } };
const CALL_ADDED = { type: "response.output_item.added", output_index: 0, item: { ...CALL, arguments: "" } };
const CALL_DONE = { type: "response.output_item.done", output_index: 0, item: { ...CALL, status: "completed" } };
const STEER_PENDING = {
	type: "response.steer.pending",
	steer: ACCEPTED.steer,
	reason: "waiting_for_required_input",
	required_input: [{ type: "function_call_output", call_id: "call_1", name: "status" }],
};
const DESIGN_DONE = [
	expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: "design done" }),
];
const noSse: FetchImpl = async () => {
	throw new Error("SSE fallback should not run");
};

let sent: Frame[] = [];
let sockets: MockWebSocket[] = [];
const creates = () => sent.filter(frame => frame.type === "response.create");
const steers = () => sent.filter(frame => frame.type === "response.steer");

/** Scripted Responses WebSocket: `onFrame` answers each client frame. */
function installSocket(onFrame: (frame: Frame, socket: MockWebSocket) => void): void {
	({ requests: sent, sockets } = installScriptedWebSocket((socket, frame) => onFrame(frame, socket)));
}

/** Deliver server frames asynchronously, in order. */
function emit(socket: MockWebSocket, ...frames: Frame[]): void {
	queueMicrotask(() => {
		for (const frame of frames) socket.sendJson(frame);
	});
}

const user = (content: string): UserMessage => ({ role: "user", content, timestamp: Date.now() });
const steerInput = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const created = (id: string): Frame => ({ type: "response.created", response: { id } });
const completed = (id: string): Frame => ({
	type: "response.completed",
	response: { id, status: "completed", usage: DEFAULT_USAGE },
});

function messageFrames(itemId: string, text: string): Frame[] {
	const item = { type: "message", id: itemId, role: "assistant", content: [{ type: "output_text", text }] };
	return [
		{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: itemId, delta: text },
		{ type: "response.output_item.done", item: { ...item, status: "completed" } },
	];
}

const answer = (id: string, text: string) => [created(id), ...messageFrames(`msg_${id}`, text), completed(id)];
/** Answers the current create with `resp_<n>`; `open` leaves the response without its terminal event. */
function answerNext(socket: MockWebSocket, text: string, open = false): void {
	const id = `resp_${creates().length}`;
	emit(socket, ...(open ? [created(id), ...messageFrames(`msg_${id}`, text)] : answer(id, text)));
}

/** A source holding one steering message; records how the provider settled it. */
function oneShotSteering(text: string): { source: LiveSteering; settled: () => "accepted" | "rejected" | undefined } {
	let claimed = false;
	let outcome: "accepted" | "rejected" | undefined;
	const settle = (value: "accepted" | "rejected") => () => {
		outcome = value;
	};
	const idle = (signal: AbortSignal) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
		return promise;
	};
	const source: LiveSteering = {
		wait: async signal => (claimed ? idle(signal) : undefined),
		claim: async (): Promise<LiveSteerClaim | undefined> => {
			if (claimed) return undefined;
			claimed = true;
			return { messages: [user(text)], accept: settle("accepted"), reject: settle("rejected") };
		},
	};
	return { source, settled: () => outcome };
}

function stream(state: State, messages: Message[], extra?: OpenAICodexResponsesOptions, model = MODEL) {
	return streamOpenAICodexResponses(
		model,
		{ systemPrompt: SYSTEM, messages },
		{
			apiKey: createCodexTestToken(accountId),
			sessionId: "ws-steer-session",
			providerSessionState: state,
			fetch: noSse,
			...extra,
		},
	);
}

const turn = (state: State, messages: Message[], extra?: OpenAICodexResponsesOptions) =>
	stream(state, messages, extra).result();

function expectCreate(index: number, previous: string | undefined, input: unknown[]): void {
	expect(creates()[index]?.previous_response_id).toBe(previous);
	expect(creates()[index]?.input).toEqual(input);
}

/** The native turn lane refuses a stateful frame: it drops the response and closes the socket. */
function refuseOnNativeLane(socket: MockWebSocket): void {
	emit(socket, {
		type: "error",
		error: {
			type: "invalid_request_error",
			code: "unsupported_native_inflight_message",
			message: "The experimental native turn lane cannot accept stateful WebSocket messages.",
		},
	});
	queueMicrotask(() => {
		socket.readyState = 3;
		socket.onclose?.(new CloseEvent("close", { code: 1000 }));
	});
}

/** Streams one turn; scripted responses stay open until their text reaches the consumer, so a pending steer goes out first. */
async function heldTurn(state: State, messages: Message[], extra?: OpenAICodexResponsesOptions, model = MODEL) {
	const events = stream(state, messages, extra, model);
	for await (const event of events) {
		if (event.type === "text_delta") emit(sockets.at(-1)!, completed(`resp_${creates().length}`));
	}
	return events.result();
}

/** The server-side turn lane a session runs on. */
type Lane = { model: Model<"openai-codex-responses">; apiKey: string; responsesLite?: boolean };

const lane = (): Lane => ({ model: MODEL, apiKey: createCodexTestToken(accountId) });

/** Runs one turn in a new provider session on `lane` with a steer pending; reports how the steer settled. */
async function steerNewSession({ model, apiKey, responsesLite }: Lane) {
	const steering = oneShotSteering("follow-up");
	const extra = { liveSteering: steering.source, apiKey, responsesLite, sessionId: crypto.randomUUID() };
	const message = await heldTurn(new Map(), [user("Hello")], extra, model);
	return { message, steer: steering.settled() };
}

/** A lane whose native turn lane refuses every steer; responses stream "Hi" and stay open. */
function installRefusingLane(): void {
	installSocket((frame, socket) => {
		if (frame.type === "response.steer") refuseOnNativeLane(socket);
		else if (frame.type === "response.create") answerNext(socket, "Hi", true);
	});
}

/** The first create streams `first`; steers go to `onSteer`; later creates go to `rest`. */
function installScript(
	first: Frame[],
	onSteer: (socket: MockWebSocket, frame: Frame) => void,
	rest: (socket: MockWebSocket) => void = () => {},
): void {
	installSocket((frame, socket) => {
		if (frame.type === "response.steer") onSteer(socket, frame);
		else if (creates().length === 1) emit(socket, ...first);
		else rest(socket);
	});
}

/** Runs a first turn on a fresh session with `steerText` pending. */
async function steeredTurn(prompt: string, steerText: string) {
	const state: State = new Map();
	const steering = oneShotSteering(steerText);
	const hello = user(prompt);
	const first = await turn(state, [hello], { liveSteering: steering.source });
	return { state, hello, first, settled: steering.settled() };
}

describe("codex live steering", () => {
	it("steers the streaming response and reads the server's automatic continuation without sending a request", async () => {
		// Stream part of an answer, then wait for the steer.
		installScript([created("resp_1"), ...messageFrames("msg_1", "Plan")], socket =>
			emit(
				socket,
				ACCEPTED,
				{
					type: "response.incomplete",
					response: {
						id: "resp_1",
						status: "incomplete",
						incomplete_details: { reason: "steered" },
						usage: DEFAULT_USAGE,
					},
				},
				// The successor the server creates on its own from the queued input.
				...answer("resp_2", "Tabs it is"),
			),
		);
		const { state, hello, first, settled } = await steeredTurn("Draft a plan", "use tabs");
		expect(settled).toBe("accepted");
		expect(first.stopReason).toBe("stop");
		expect(steers()).toEqual([
			{ type: "response.steer", previous_response_id: "resp_1", input: [steerInput("use tabs")] },
		]);

		const second = await turn(state, [hello, first, user("use tabs")]);
		expect(second.responseId).toBe("resp_2");
		expect(second.content).toEqual([expect.objectContaining({ type: "text", text: "Tabs it is" })]);
		expect(creates()).toHaveLength(1);
		expect(sockets).toHaveLength(1);
	});

	it("returns pending tool output to the request that wins the socket; an overlapping one falls back to SSE", async () => {
		const winnerSent = Promise.withResolvers<void>();
		let finishWinner = () => {};
		// The first turn opens a tool call; the steer is accepted but waits for that tool's output.
		installScript(
			[created("resp_1"), CALL_ADDED],
			socket => emit(socket, ACCEPTED, CALL_DONE, completed("resp_1"), STEER_PENDING),
			socket => {
				// Hold the terminal event so the winner still owns the socket when the stalled request tries to send.
				emit(socket, created("resp_2"), ...messageFrames("msg_2", "Scoped down"));
				finishWinner = () => emit(socket, completed("resp_2"));
				winnerSent.resolve();
			},
		);
		const { state, hello, first, settled } = await steeredTurn("Plan the project", "keep it small");
		expect(settled).toBe("accepted");
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find(block => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("expected a tool call");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "design done" }],
			isError: false,
			timestamp: Date.now(),
		};
		const messages = [hello, first, result, user("keep it small")];

		// The first request stalls in an async `onPayload` after it has looked at the
		// steering; the second one claims the socket in the meantime.
		const payloadReached = Promise.withResolvers<void>();
		const releasePayload = Promise.withResolvers<void>();
		let held = false;
		const sse = captureFetch(() => sseResponse(toSse(answer("resp_sse", "Over SSE"))));
		const loser = turn(state, messages, {
			fetch: sse,
			onPayload: async () => {
				if (held) return undefined;
				held = true;
				payloadReached.resolve();
				await releasePayload.promise;
				return undefined;
			},
		});
		await payloadReached.promise;
		const winner = turn(state, messages);
		await winnerSent.promise;
		releasePayload.resolve();
		const loserResult = await loser;
		finishWinner();
		const winnerResult = await winner;

		// The socket owner sends only the tool output the server is waiting for, not the queued steer.
		expect(winnerResult.content).toEqual([expect.objectContaining({ type: "text", text: "Scoped down" })]);
		expect(creates()).toHaveLength(2);
		expectCreate(1, "resp_1", DESIGN_DONE);
		// The request that lost the socket went over SSE instead.
		expect(loserResult.content).toEqual([expect.objectContaining({ type: "text", text: "Over SSE" })]);
		expect(sse.requests).toHaveLength(1);
		expect(sockets).toHaveLength(1);
	});

	it("hands rejected steering back and sends it as ordinary input next time", async () => {
		installScript(
			[created("resp_1"), ...messageFrames("msg_1", "Hi")],
			(socket, frame) =>
				emit(
					socket,
					{
						type: "response.steer.failed",
						steer: { previous_response_id: "resp_1", input: frame.input },
						error: { type: "invalid_request_error", code: "response_already_completed", message: "done" },
					},
					completed("resp_1"),
				),
			socket => emit(socket, ...answer("resp_2", "Sure")),
		);
		const { state, hello, first, settled } = await steeredTurn("Hello", "one more thing");
		expect(settled).toBe("rejected");
		await turn(state, [hello, first, user("one more thing")]);
		expectCreate(1, "resp_1", [steerInput("one more thing")]);
	});

	it("replays without steering when the native turn lane rejects it", async () => {
		installScript([created("resp_1")], refuseOnNativeLane, socket => answerNext(socket, "Hi"));
		const { state, hello, first, settled } = await steeredTurn("Hello", "one more thing");
		expect(first.stopReason).toBe("stop");
		expect(first.content).toEqual([expect.objectContaining({ type: "text", text: "Hi" })]);
		expect(settled).toBe("rejected");

		// The session stops steering: a later response is not steered again.
		const next = oneShotSteering("and another");
		await turn(state, [hello, first, user("one more thing")], { liveSteering: next.source });
		expect(next.settled()).toBeUndefined();
		expect(steers()).toHaveLength(1);
		expect(creates()).toHaveLength(3);
	});

	it.each<[string, () => Lane, (refused: Lane) => Lane]>([
		["same lane: queues the steer", lane, l => l],
		["endpoint", lane, l => ({ ...l, model: { ...l.model, baseUrl: "https://other.example/backend-api" } })],
		["wire model", lane, l => ({ ...l, model: { ...l.model, requestModelId: "gpt-6.1-sol" } })],
		["account", lane, l => ({ ...l, apiKey: createCodexTestToken(crypto.randomUUID()) })],
		[
			"credential without an account id",
			() => ({ ...lane(), apiKey: crypto.randomUUID() }),
			l => ({ ...l, apiKey: crypto.randomUUID() }),
		],
		["Responses Lite", lane, l => ({ ...l, responsesLite: true })],
		[
			"expired refusal",
			lane,
			l => {
				vi.spyOn(performance, "now").mockReturnValue(performance.now() + 4 * 60 * 60 * 1000 + 1);
				return l;
			},
		],
	])("steers a new session after a lane refusal unless the refusal applies (%s)", async (label, first, next) => {
		installRefusingLane();
		const refused = first();
		expect((await steerNewSession(refused)).steer).toBe("rejected");
		const second = await steerNewSession(next(refused));
		const queued = label.startsWith("same lane");
		expect(second.steer).toBe(queued ? undefined : "rejected");
		if (queued) expect(second.message.stopReason).toBe("stop");
		expect(steers()).toHaveLength(queued ? 1 : 2);
	});

	it("keeps steering new sessions when the native lane refused a chained create, not a steer", async () => {
		installSocket((frame, socket) => {
			if (frame.type === "response.steer") {
				return emit(socket, {
					type: "response.steer.accepted",
					steer: { id: "steer_1", previous_response_id: `resp_${creates().length}` },
				});
			}
			if (frame.type !== "response.create") return;
			if (frame.previous_response_id) return refuseOnNativeLane(socket);
			answerNext(socket, "Hi", true);
		});
		const state: State = new Map();
		const hello = user("Hello");
		const first = await heldTurn(state, [hello]);
		await heldTurn(state, [hello, first, user("Continue")]);
		expect(creates().map(create => create.previous_response_id)).toEqual([undefined, "resp_1", undefined]);

		expect((await steerNewSession(lane())).steer).toBe("accepted");
	});

	it("leaves a native-lane rejection after streamed reasoning to the agent retry, which no longer steers", async () => {
		// Reasoning streams before the steer goes out.
		const reasoning = { item_id: "rs_1", summary_index: 0 };
		installScript(
			[
				created("resp_1"),
				{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_1", summary: [] } },
				{ type: "response.reasoning_summary_part.added", ...reasoning, part: { type: "summary_text", text: "" } },
				{ type: "response.reasoning_summary_text.delta", ...reasoning, delta: "Planning" },
			],
			refuseOnNativeLane,
			socket => answerNext(socket, "Done"),
		);
		const { state, hello, first, settled } = await steeredTurn("Hello", "one more thing");
		// Replaying here would re-emit the streamed reasoning, so the provider
		// surfaces a retryable rejection for the agent's same-model retry.
		expect(first.stopReason).toBe("error");
		expect(first.content).toEqual([expect.objectContaining({ type: "thinking", thinking: "Planning" })]);
		expect(AIError.isCodexSteerRejection(first)).toBe(true);
		expect(AIError.retriable(AIError.classifyMessage(first))).toBe(true);
		expect(settled).toBe("rejected");
		expect(creates()).toHaveLength(1);

		// That retry drops the failed turn and carries the handed-back steer as
		// ordinary input on a fresh chain; the session no longer steers.
		const next = oneShotSteering("and another");
		const retry = await turn(state, [hello, user("one more thing")], { liveSteering: next.source });
		expect(retry.stopReason).toBe("stop");
		expect(next.settled()).toBeUndefined();
		expect(steers()).toHaveLength(1);
		expectCreate(1, undefined, [
			expect.objectContaining({
				role: "developer",
				internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
			}),
			steerInput("Hello"),
			steerInput("one more thing"),
		]);
	});
});

describe("codex live steering under the request's admission", () => {
	/** One turn through pi-ai's `stream`, which owns the request's admission, on `state`'s provider session. */
	function admittedTurn(state: State, messages: Message[], extra: OpenAICodexResponsesOptions) {
		return rootedStream(
			MODEL,
			{ systemPrompt: SYSTEM, messages },
			{
				apiKey: createCodexTestToken(accountId),
				sessionId: "ws-steer-session",
				providerSessionState: state,
				fetch: noSse,
				...extra,
			},
		).result();
	}

	/** The first response streams part of an answer and waits for a steer; later creates are answered. */
	const installWaitingResponse = () =>
		installScript(
			[created("resp_1"), ...messageFrames("msg_1", "Plan")],
			socket => emit(socket, ACCEPTED, completed("resp_1")),
			socket => answerNext(socket, "Tabs it is"),
		);

	// Failure mode: a steer frame leaves without the request's admission, so the request goes on with input the
	// admission would have refused.
	it.each(refusalRows().slice(0, 2))(
		"ends the request whose steer its admission refused with %s, sending no steer and keeping the input",
		async (_, refusal) => {
			installWaitingResponse();
			const state: State = new Map();
			const steering = oneShotSteering("use tabs");
			const hello = user("Draft a plan");
			// The create is admitted; the steer, the request's next send, is refused.
			const admission = refusingAdmission(refusal, 2);
			const beforeDispatch = admission.beforeDispatch;
			let rejected: { error: unknown } | undefined;
			await admittedTurn(state, [hello], { liveSteering: steering.source, beforeDispatch }).catch(
				(error: unknown) => {
					rejected = { error };
				},
			);
			expect(steers()).toEqual([]);
			expect(admission.calls()).toBe(2);
			expect(creates()).toHaveLength(1);
			expect(rejected).toBeDefined();
			expect(rejected?.error).toBe(refusal);
			expect(steering.settled()).toBe("rejected");
			// A later explicit request is a new request: it sends the unsent steering as ordinary input.
			const next = await admittedTurn(state, [hello, user("use tabs")], { beforeDispatch });
			expect(next.stopReason).toBe("stop");
			expect(JSON.stringify(creates().at(-1)?.input)).toContain("use tabs");
		},
	);

	// Failure mode: a steer admission that throws once the caller cancelled is read as a refusal of the request.
	it("ends a request cancelled before its steer's admission throws as cancelled, telling no refusal", async () => {
		installWaitingResponse();
		const controller = new AbortController();
		const steering = oneShotSteering("use tabs");
		const told: unknown[] = [];
		let admissions = 0;
		const outcome = await admittedTurn(new Map(), [user("Draft a plan")], {
			signal: controller.signal,
			liveSteering: steering.source,
			onDispatchRefusal: error => told.push(error),
			beforeDispatch: () => {
				if (++admissions !== 2) return;
				controller.abort(new Error("caller cancelled"));
				throw new RangeError("publication withdrawn");
			},
		}).then(
			message => ({ stopReason: message.stopReason }),
			(error: unknown) => ({ error }),
		);
		expect(outcome).toEqual({ stopReason: "aborted" });
		expect(told).toEqual([]);
		expect(steers()).toEqual([]);
	});

	it("still replays without steering when the native lane rejects an admitted steer", async () => {
		installScript([created("resp_1")], refuseOnNativeLane, socket => answerNext(socket, "Hi"));
		const steering = oneShotSteering("one more thing");
		let admissions = 0;
		const first = await admittedTurn(new Map(), [user("Hello")], {
			liveSteering: steering.source,
			beforeDispatch: () => {
				admissions++;
			},
		});
		expect(first.stopReason).toBe("stop");
		expect(steering.settled()).toBe("rejected");
		expect(steers()).toHaveLength(1);
		// The create, its steer and the replayed create were each admitted.
		expect(admissions).toBe(3);
	});
});

describe("planSteeredRequest", () => {
	const steer = steerInput("use tabs");
	const output = { type: "function_call_output", call_id: "call_1", output: "ok" };

	it("attaches when the request is exactly the accepted steering", () => {
		// Responses Lite strips the image `detail` hint from request bodies only.
		const imageSteer = { role: "user", content: [{ type: "input_image", image_url: "u", detail: "auto" }] };
		expect(
			planSteeredRequest([{ role: "user", content: [{ type: "input_image", image_url: "u" }] }], [imageSteer]),
		).toEqual({ kind: "attach" });
	});

	it("discards when the request cannot line up with the server queue", () => {
		// Extra input would run alongside the automatic successor.
		expect(planSteeredRequest([steer, steerInput("also lint")], [steer])).toEqual({ kind: "discard" });
		// The accepted steering is missing from the transcript.
		expect(planSteeredRequest([output], [steer])).toEqual({ kind: "discard" });
		// The chain broke, so the server's continuation point is unusable.
		expect(planSteeredRequest(undefined, [steer])).toEqual({ kind: "discard" });
	});
});
