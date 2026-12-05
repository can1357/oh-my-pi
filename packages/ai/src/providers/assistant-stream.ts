/**
 * Lifecycle of a streamed `AssistantMessage` shared by the streaming providers:
 * the empty message they accumulate into, the timing stamps, and the terminal
 * `done` / `error` events that close the stream.
 */
import { errorClassificationText } from "../error/error-text";
import { ProviderResponseError, type ProviderResponseErrorKind } from "../error/provider";
import type { FinalizeResult } from "../error/finalize";
import type { Api, AssistantMessage, StopReason } from "../types";
import type { AssistantMessageEventStream } from "../utils/event-stream";

/** Initial empty `AssistantMessage` that streaming providers accumulate into. */
export function createInitialAssistantMessage(api: Api, provider: string, modelId: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api,
		provider,
		model: modelId,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Stamps `duration` since `startTime` and, once a token arrived, `ttft` (all `performance.now()` times). */
export function stampStreamTiming(
	output: AssistantMessage,
	startTime: number,
	firstTokenTime: number | undefined,
): void {
	output.duration = performance.now() - startTime;
	if (firstTokenTime !== undefined) output.ttft = firstTokenTime - startTime;
}

/** Copies a finalized provider error onto the message's stop reason and error fields. */
export function applyFinalizeResult(output: AssistantMessage, result: FinalizeResult): void {
	output.stopReason = result.stopReason;
	output.errorStatus = result.status;
	output.errorId = result.id;
	output.errorMessage = result.message;
	if (result.classificationMessage === undefined) delete output.errorClassificationMessage;
	else output.errorClassificationMessage = result.classificationMessage;
	if (result.modelScoped) output.errorModelScoped = true;
}

/**
 * Throws a `ProviderResponseError` carrying the message's error text when the
 * stream settled on `error` or `aborted`; otherwise narrows it to a successful stop.
 */
export function assertStreamSucceeded(
	output: AssistantMessage,
	provider: string,
	kind: ProviderResponseErrorKind,
): asserts output is AssistantMessage & { stopReason: Extract<StopReason, "stop" | "length" | "toolUse"> } {
	if (output.stopReason === "aborted" || output.stopReason === "error") {
		throw new ProviderResponseError(errorClassificationText(output) ?? "An unknown error occurred", {
			provider,
			kind,
		});
	}
}

/** Closes a successful stream: stamps timing, pushes `done` with `reason`, and ends it. */
export function finishStream(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	reason: Extract<StopReason, "stop" | "length" | "toolUse">,
	startTime: number,
	firstTokenTime: number | undefined,
): void {
	stampStreamTiming(output, startTime, firstTokenTime);
	stream.push({ type: "done", reason, message: output });
	stream.end();
}

/** Closes a failed stream: applies the finalized error, stamps timing, pushes `error`, and ends it. */
export function failStream(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	result: FinalizeResult,
	startTime: number,
	firstTokenTime: number | undefined,
): void {
	applyFinalizeResult(output, result);
	stampStreamTiming(output, startTime, firstTokenTime);
	stream.push({ type: "error", reason: result.stopReason, error: output });
	stream.end();
}
