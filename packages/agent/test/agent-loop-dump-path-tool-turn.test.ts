import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent, AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import type { AssistantMessage, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { crc32 } from "@oh-my-pi/pi-ai/providers/aws-eventstream";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createUserMessage } from "./helpers";

// omp names a rejected request's dump file in the error it shows. The path is
// local text: a HOME or logs directory can hold the phrase the transient
// tool-turn recovery keys on. Each test drives the loop against a local Bedrock
// server that streams one complete tool call, starts a second, then rejects the
// request in-stream; omp's request dumps are written under a path that holds
// the phrase, and the loop must decide as it does for a plain path.

const encoder = new TextEncoder();

/** One AWS eventstream frame with string headers. */
function frame(headers: Record<string, string>, payload: string): Uint8Array {
	const headerBytes = Object.entries(headers).flatMap(([name, value]) => {
		const nameBytes = encoder.encode(name);
		const valueBytes = encoder.encode(value);
		return [nameBytes.length, ...nameBytes, 7, valueBytes.length >> 8, valueBytes.length & 0xff, ...valueBytes];
	});
	const body = encoder.encode(payload);
	const totalLength = 12 + headerBytes.length + body.length + 4;
	const bytes = new Uint8Array(totalLength);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, totalLength);
	view.setUint32(4, headerBytes.length);
	view.setUint32(8, crc32(bytes.subarray(0, 8)));
	bytes.set(headerBytes, 12);
	bytes.set(body, 12 + headerBytes.length);
	view.setUint32(totalLength - 4, crc32(bytes.subarray(0, totalLength - 4)));
	return bytes;
}

const event = (eventType: string, payload: unknown) =>
	frame({ ":message-type": "event", ":event-type": eventType }, JSON.stringify(payload));

function eventStream(frames: Uint8Array[]): Response {
	return new Response(Buffer.concat(frames), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
}

/** A completed `echo` call, a truncated second one, then Bedrock's in-stream `validationException` (HTTP 400). */
function interruptedToolTurn(): Response {
	return eventStream([
		event("messageStart", { role: "assistant" }),
		event("contentBlockStart", {
			contentBlockIndex: 0,
			start: { toolUse: { toolUseId: "tool-complete", name: "echo" } },
		}),
		event("contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: '{"value":"complete"}' } } }),
		event("contentBlockStop", { contentBlockIndex: 0 }),
		event("contentBlockStart", {
			contentBlockIndex: 1,
			start: { toolUse: { toolUseId: "tool-incomplete", name: "echo" } },
		}),
		event("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '{"value":"incom' } } }),
		frame(
			{ ":message-type": "exception", ":exception-type": "validationException" },
			JSON.stringify({ message: "Malformed input request, please reformat your input and try again." }),
		),
	]);
}

function finalAnswer(): Response {
	return eventStream([
		event("messageStart", { role: "assistant" }),
		event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "done" } }),
		event("contentBlockStop", { contentBlockIndex: 0 }),
		event("messageStop", { stopReason: "end_turn" }),
		event("metadata", { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
	]);
}

const echoParameters = type({ value: "string" });

/** What the loop decided about the interrupted tool turn. */
interface Outcome {
	requests: number;
	executed: string[];
	stopReasons: AssistantMessage["stopReason"][];
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
});

/** One loop over the interrupted tool turn, with omp's request dumps written under a path holding `localText`. */
async function runWithDumpsUnder(localText: string): Promise<Outcome> {
	let requests = 0;
	const server = Bun.serve({
		port: 0,
		fetch: async request => {
			await request.text();
			requests++;
			return requests === 1 ? interruptedToolTurn() : finalAnswer();
		},
	});
	const root = TempDir.createSync("@pi-dump-path-tool-turn-");
	cleanups.push(() => {
		server.stop(true);
		root.removeSync();
	});
	const logsDir = path.join(root.path(), `home-${localText}`, ".omp", "logs");
	// Dumps are off under the test runner; turn them on for this loop only.
	vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
	vi.spyOn(piUtils, "getLogsDir").mockReturnValue(logsDir);

	const executed: string[] = [];
	const echo: AgentTool<typeof echoParameters, { value: string }> = {
		name: "echo",
		label: "echo",
		description: "echo",
		parameters: echoParameters,
		async execute(_toolCallId, { value }) {
			executed.push(value);
			return { content: [{ type: "text", text: `ok:${value}` }], details: { value } };
		},
	};
	const model = buildModel({
		id: "anthropic.claude-3-5-sonnet-20241022-v2:0",
		name: "Local Bedrock",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: server.url.toString().replace(/\/$/, ""),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	} satisfies ModelSpec<"bedrock-converse-stream">);
	// The provider's own result for each request, before the loop's recovery rewrites it.
	const providerTurns: AssistantMessage[] = [];
	const streamFn: StreamFn = (requestModel, llmContext, options) => {
		const response = streamSimple(requestModel, llmContext, options);
		void response.result().then(message => providerTurns.push(structuredClone(message)));
		return response;
	};
	const context: AgentContext = { systemPrompt: ["Test"], messages: [], tools: [echo] };
	const stream = agentLoop(
		[createUserMessage("run the tool")],
		context,
		{
			model,
			apiKey: "local-test-key",
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
		},
		undefined,
		streamFn,
	);
	const events: AgentEvent[] = [];
	for await (const loopEvent of stream) events.push(loopEvent);
	const messages = await stream.result();
	vi.restoreAllMocks();

	// The instrument: omp dumped the rejected request under the path and named it in the error it shows.
	expect((await fs.readdir(path.join(logsDir, "http-400-requests"))).length).toBeGreaterThan(0);
	expect(providerTurns[0]?.stopReason).toBe("error");
	expect(providerTurns[0]?.errorMessage).toContain(`home-${localText}`);

	return {
		requests,
		executed,
		stopReasons: messages.flatMap(message => (message.role === "assistant" ? [message.stopReason] : [])),
	};
}

describe("local text in omp's request-dump path", () => {
	it("keeps an in-stream rejection of a tool turn failed as the plain path does when the logs path carries a stream-read marker", async () => {
		const plain = await runWithDumpsUnder("plain");
		expect(plain).toEqual({ requests: 1, executed: [], stopReasons: ["error"] });

		expect(await runWithDumpsUnder("stream_read_error")).toEqual(plain);
	}, 30_000);
});
