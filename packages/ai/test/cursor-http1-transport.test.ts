import { expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AgentClientMessageSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import {
	cursorConnectFrame,
	cursorTextFrame,
	cursorTurnEndedFrame,
	startCursorRunSse,
	userMessage,
} from "./helpers/uai7";

async function drain(response: AssistantMessageEventStream, onEvent?: (type: string) => void) {
	const terminalEvents: string[] = [];
	for await (const event of response) {
		onEvent?.(event.type);
		if (event.type === "done" || event.type === "error") terminalEvents.push(event.type);
	}
	return { result: await response.result(), terminalEvents };
}

it("streams through RunSSE and sends a unary AgentClientMessage through BidiAppend", async () => {
	const opens: Array<{ id: string; streaming: string | null }> = [];
	const appends: Array<{
		id: string | undefined;
		seq: bigint;
		message: string | undefined;
		streaming: string | null;
	}> = [];
	const runSse = startCursorRunSse({
		onOpen(request, id) {
			opens.push({ id, streaming: request.headers.get("x-cursor-streaming") });
		},
		onAppend(request, append) {
			appends.push({
				id: append.requestId?.requestId,
				seq: append.appendSeqno,
				message: fromBinary(AgentClientMessageSchema, append.dataBinary).message.case,
				streaming: request.headers.get("x-cursor-streaming"),
			});
		},
	});
	try {
		const { result, terminalEvents } = await drain(runSse.turn({ transport: "http1" }));
		expect(terminalEvents).toEqual(["done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "http1 ok" })]);
		expect(opens).toEqual([{ id: expect.any(String), streaming: "true" }]);
		expect(appends).toEqual([{ id: opens[0]?.id, seq: 0n, message: "runRequest", streaming: "true" }]);
	} finally {
		runSse.stop();
	}
});

it("settles a turn with the error an end-stream frame carries", async () => {
	const runSse = startCursorRunSse({
		onRun(controller) {
			controller.enqueue(cursorTextFrame("partial"));
			controller.enqueue(cursorConnectFrame(Buffer.from('{"error":{"code":"resource_exhausted"}}'), 0x02));
			controller.close();
		},
	});
	try {
		const { result, terminalEvents } = await drain(runSse.turn({ transport: "http1" }));
		expect(terminalEvents).toEqual(["error"]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("resource_exhausted");
	} finally {
		runSse.stop();
	}
}, 2_000);

it("settles a caller abort on a live RunSSE stream as aborted", async () => {
	const abort = new AbortController();
	const runSse = startCursorRunSse({
		onRun(controller) {
			// turnEnded without a transport close must not turn the subsequent abort into a success.
			controller.enqueue(Buffer.concat([cursorTextFrame("partial"), cursorTurnEndedFrame()]));
		},
	});
	try {
		const { result, terminalEvents } = await drain(
			runSse.turn({ transport: "http1", signal: abort.signal }),
			type => {
				if (type === "text_delta") abort.abort();
			},
		);
		expect(terminalEvents).toEqual(["error"]);
		expect(result.stopReason).toBe("aborted");
	} finally {
		runSse.stop();
	}
}, 2_000);

it("forwards SimpleStreamOptions.cursorTransport through streamSimple", async () => {
	const runSse = startCursorRunSse();
	try {
		const { result, terminalEvents } = await drain(
			streamSimple(
				runSse.model,
				{ messages: [userMessage("via streamSimple", 1)] },
				{ apiKey: "test-token", cursorTransport: "http1" },
			),
		);
		expect(terminalEvents).toEqual(["done"]);
		expect(result.stopReason).toBe("stop");
		expect(runSse.runSseOpens).toBe(1);
	} finally {
		runSse.stop();
	}
}, 2_000);
