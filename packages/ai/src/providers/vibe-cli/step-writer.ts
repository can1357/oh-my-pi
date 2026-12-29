/**
 * Emits one omp assistant message (a "step") from Vibe's ACP events: thinking
 * and text deltas, at most one tool call, then a terminal `done` or `error`.
 */
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { PromptResponse } from "@oh-my-pi/pi-utils/acp";
import type { FinalizeResult } from "../../error/finalize";
import type { Api, AssistantMessage, Model, ToolCall, VibeCliPayload } from "../../types";
import type { AssistantMessageEventStream } from "../../utils/event-stream";
import { applyFinalizeResult } from "../assistant-stream";

/** Vibe prompt usage plus the host's missing-counter flag carried across merged prompts. */
export type ReportedVibeUsage = NonNullable<PromptResponse["usage"]> & { cacheReadMissing?: boolean };

export class StepWriter {
	readonly output: AssistantMessage;
	#model: Model<Api>;
	#stream: AssistantMessageEventStream;
	#textIndex: number | undefined;
	#thinkingIndex: number | undefined;

	/** Start one assistant stream; subsequent methods are inert after its terminal event. */
	constructor(model: Model<Api>, stream: AssistantMessageEventStream) {
		this.#model = model;
		this.#stream = stream;
		this.output = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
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
		stream.push({ type: "start", partial: this.output });
	}

	/** True once `done` or `error` was emitted. */
	get done(): boolean {
		return this.#stream.done;
	}

	/** Track local work (e.g. process startup) so stream watchdogs do not read its silence as a provider stall. */
	async trackLocalWork<T>(work: Promise<T>): Promise<T> {
		return this.#stream.trackLocalWork(work);
	}

	/** Append a visible text delta, ending any open thinking block first. */
	text(delta: string): void {
		if (!delta || this.done) return;
		this.#endThinking();
		if (this.#textIndex === undefined) {
			this.output.content.push({ type: "text", text: "" });
			this.#textIndex = this.output.content.length - 1;
			this.#stream.push({ type: "text_start", contentIndex: this.#textIndex, partial: this.output });
		}
		const block = this.output.content[this.#textIndex];
		if (block?.type !== "text") return;
		block.text += delta;
		this.#stream.push({ type: "text_delta", contentIndex: this.#textIndex, delta, partial: this.output });
	}

	/** Append a thinking delta, ending any open text block first. */
	thinking(delta: string): void {
		if (!delta || this.done) return;
		this.#endText();
		if (this.#thinkingIndex === undefined) {
			this.output.content.push({ type: "thinking", thinking: "" });
			this.#thinkingIndex = this.output.content.length - 1;
			this.#stream.push({ type: "thinking_start", contentIndex: this.#thinkingIndex, partial: this.output });
		}
		const block = this.output.content[this.#thinkingIndex];
		if (block?.type !== "thinking") return;
		block.thinking += delta;
		this.#stream.push({ type: "thinking_delta", contentIndex: this.#thinkingIndex, delta, partial: this.output });
	}

	/** Emit the host-validated tool call with a complete argument object. */
	toolCall(call: ToolCall): void {
		if (this.done) return;
		this.#endText();
		this.#endThinking();
		this.output.content.push(call);
		const contentIndex = this.output.content.length - 1;
		this.#stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
		this.#stream.push({
			type: "toolcall_delta",
			contentIndex,
			delta: JSON.stringify(call.arguments),
			partial: this.output,
		});
		this.#stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
	}

	/**
	 * Records occupied context and any token totals no earlier step published. Vibe
	 * reports prompt tokens with cached reads included, while omp's `input` counts
	 * uncached input separately from `cacheRead`.
	 */
	usage(contextTokens: number, turn?: ReportedVibeUsage): void {
		if (this.done) return;
		const usage = this.output.usage;
		usage.contextTokens = contextTokens;
		if (turn) {
			const cacheReadMissing = turn.cacheReadMissing === true || turn.cachedReadTokens == null;
			usage.cacheRead = turn.cachedReadTokens ?? 0;
			if (cacheReadMissing) usage.cacheReadMissing = true;
			usage.cacheWrite = turn.cachedWriteTokens ?? 0;
			usage.input = Math.max(0, turn.inputTokens - usage.cacheRead);
			usage.output = turn.outputTokens;
			if (turn.thoughtTokens != null) usage.reasoningTokens = turn.thoughtTokens;
		}
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		calculateCost(this.#model, usage, this.output.timestamp);
	}

	/** Finish once, retaining the conversation fingerprint needed by the next request. */
	finish(reason: "stop" | "length" | "toolUse", payload: VibeCliPayload): void {
		if (this.done) return;
		this.#endText();
		this.#endThinking();
		this.output.stopReason = reason;
		this.output.providerPayload = payload;
		this.#stream.push({ type: "done", reason, message: this.output });
	}

	/** Fail once without allowing later ACP events to mutate the published result. */
	fail(result: FinalizeResult): void {
		if (this.done) return;
		this.#endText();
		this.#endThinking();
		applyFinalizeResult(this.output, result);
		this.#stream.push({ type: "error", reason: result.stopReason, error: this.output });
	}

	#endText(): void {
		if (this.#textIndex === undefined) return;
		const block = this.output.content[this.#textIndex];
		if (block?.type === "text") {
			this.#stream.push({
				type: "text_end",
				contentIndex: this.#textIndex,
				content: block.text,
				partial: this.output,
			});
		}
		this.#textIndex = undefined;
	}

	#endThinking(): void {
		if (this.#thinkingIndex === undefined) return;
		const block = this.output.content[this.#thinkingIndex];
		if (block?.type === "thinking") {
			this.#stream.push({
				type: "thinking_end",
				contentIndex: this.#thinkingIndex,
				content: block.thinking,
				partial: this.output,
			});
		}
		this.#thinkingIndex = undefined;
	}
}
