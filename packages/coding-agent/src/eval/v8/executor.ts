import { formatTimeoutNotice } from "../../tools/details/bash";
import {
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkHeadBytes,
} from "../../tools/output-meta";
import { DEFAULT_MAX_BYTES, OutputSink } from "../../tools/streaming-output";
import type { ExecutorBackendExecOptions, ExecutorBackendResult } from "../backend";
import { toExecutorBackendResult } from "../backend-helpers";
import { isEvalTimeoutControlEvent } from "../bridge-timeout";
import { DisplayOutputCollector } from "../executor-base";
import { formatCellError } from "../js/error-text";
import { diagnoseCellSyntaxError, wrapV8CellCode } from "../js/shared/rewrite-imports";
import { isTimeoutReason } from "../kernel-base";
import { executeInV8Isolate, hasLiveV8Isolate } from "./context-manager";

const MAX_V8_DISPLAY_FRAMES = 256;
const MAX_V8_DISPLAY_BYTES = 8 * 1024 * 1024;

function formatV8TimeoutAnnotation(timeoutMs: number | undefined, sessionKey: string): string {
	const prefix = formatTimeoutNotice(timeoutMs);
	return hasLiveV8Isolate(sessionKey) ? `${prefix}; V8 state kept` : `${prefix}; V8 isolate killed, state gone`;
}
export async function executeV8(
	code: string,
	options: ExecutorBackendExecOptions,
	identity: { sessionKey: string; ownerId: string | undefined },
): Promise<ExecutorBackendResult> {
	const display = new DisplayOutputCollector();
	const outputSink = new OutputSink({
		spillThreshold: DEFAULT_MAX_BYTES,
		headBytes: resolveOutputSinkHeadBytes(options.session.settings),
		artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(options.session.settings),
		maxColumns: resolveOutputMaxColumns(options.session.settings),
		onChunk: chunk => options.onChunk(chunk),
	});

	const filename = options.filename ?? `v8-cell-${crypto.randomUUID()}.js`;
	let runtimeEntered = false;
	let displayFrames = 0;
	let displayBytes = 0;
	let displayCapped = false;

	try {
		options.signal?.throwIfAborted();
		const wrapped = await wrapV8CellCode(code);
		runtimeEntered = true;
		await executeInV8Isolate({
			sessionKey: identity.sessionKey,
			sessionId: options.session.getEvalSessionId?.() ?? identity.sessionKey,
			ownerId: identity.ownerId,
			session: options.session,
			reset: options.reset,
			code: wrapped.source,
			filename,
			suppressFinalExpr: wrapped.finalExpressionSuppressed,
			emitCompletionValue: Boolean(wrapped.asyncWrapped || wrapped.finalExpressionReturned === null),
			timeoutMs: options.idleTimeoutMs,
			runState: {
				signal: options.signal,
				onReply: options.onReply,
				parentToolCallId: options.parentToolCallId,
				onText: chunk => outputSink.push(chunk),
				onDisplay: output => {
					if (output.type === "status" && isEvalTimeoutControlEvent(output.event)) {
						options.onStatus?.(output.event);
						return;
					}
					if (displayCapped) return;
					let frameBytes: number;
					if (output.type === "image") {
						frameBytes = output.data.length + output.mimeType.length + 32;
					} else {
						try {
							frameBytes = Buffer.byteLength(JSON.stringify(output), "utf8");
						} catch {
							return;
						}
					}
					if (displayFrames >= MAX_V8_DISPLAY_FRAMES || displayBytes + frameBytes > MAX_V8_DISPLAY_BYTES) {
						displayCapped = true;
						return;
					}
					displayFrames++;
					displayBytes += frameBytes;
					if (output.type === "status") options.onStatus?.(output.event);
					display.push(output);
				},
			},
		});

		return toExecutorBackendResult({
			...(await outputSink.dump()),
			displayOutputs: display.outputs,
			exitCode: 0,
			cancelled: false,
		});
	} catch (error) {
		if (options.signal?.aborted) {
			if (isTimeoutReason(options.signal.reason)) {
				const annotation = runtimeEntered
					? formatV8TimeoutAnnotation(options.idleTimeoutMs, identity.sessionKey)
					: "timed out before V8 ran; V8 state kept";
				outputSink.push(`[${annotation}]`);
			}
			return toExecutorBackendResult({
				...(await outputSink.dump()),
				displayOutputs: display.outputs,
				exitCode: undefined,
				cancelled: true,
			});
		}

		let effectiveError = error;
		if (error instanceof Error && error.name === "SyntaxError") {
			const diagnosed = await diagnoseCellSyntaxError(code);
			if (diagnosed) effectiveError = diagnosed;
		}
		const message =
			effectiveError instanceof Error
				? formatCellError(effectiveError.stack ?? effectiveError.message, {
						filename,
						cwd: options.cwd,
						header: Error.prototype.toString.call(effectiveError),
					})
				: String(effectiveError);
		outputSink.push(message);
		return toExecutorBackendResult({
			...(await outputSink.dump()),
			displayOutputs: display.outputs,
			exitCode: 1,
			cancelled: false,
		});
	} finally {
		await outputSink.dispose();
	}
}
