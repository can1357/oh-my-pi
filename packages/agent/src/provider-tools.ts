import type { ProviderTools, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { markProviderExecuted } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { AgentEvent, AgentToolCallingOptions } from "./types";

interface Report {
	call: ToolCall;
	settled: boolean;
	/** Synchronous providers can finish a tool before the agent consumes its streamed block. */
	early?: AgentEvent[];
}

/** One response owns its calls. Never leave a runnable call behind on a failed or late report. */
export class ProviderToolReporter implements ProviderTools {
	#calls?: Map<string, Report>;
	#closed = false;
	readonly #transforms: AgentToolCallingOptions;
	readonly #emit: (event: AgentEvent) => void;
	readonly #record: (result: ToolResultMessage, call: ToolCall) => Promise<void>;

	constructor(
		transforms: AgentToolCallingOptions,
		emit: (event: AgentEvent) => void,
		record: (result: ToolResultMessage, call: ToolCall) => Promise<void>,
	) {
		this.#transforms = transforms;
		this.#emit = emit;
		this.#record = record;
	}

	start(call: ToolCall): void {
		markProviderExecuted(call);
		if (this.#closed) return;
		this.#calls ??= new Map();
		if (!call.id || this.#calls.has(call.id)) throw new Error("Provider tool calls require unique, nonempty ids");
		const args = this.#transforms.transformToolCallArguments?.(call.arguments, call.name) ?? call.arguments;
		const intent = call.intent && (this.#transforms.sanitizeToolText?.(call.intent) ?? call.intent);
		call.arguments = args;
		call.intent = intent;
		this.#calls.set(call.id, {
			call,
			settled: false,
			early: [{ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args, intent }],
		});
	}

	/** Publish the card before its activity, including when all frames arrive in one chunk. */
	reveal(id: string): void {
		const report = this.#calls?.get(id);
		if (!report?.early) return;
		for (const event of report.early) this.#emit(event);
		report.early = undefined;
	}

	publish(event: Extract<AgentEvent, { type: "tool_execution_update" | "tool_execution_end" }>): void {
		const early = this.#calls?.get(event.toolCallId)?.early;
		if (early) early.push(event);
		else this.#emit(event);
	}

	update(toolCallId: string, partial: Parameters<ProviderTools["update"]>[1]): void {
		const report = this.#calls?.get(toolCallId);
		if (!report || report.settled) return;
		const { call } = report;
		this.publish({
			type: "tool_execution_update",
			toolCallId,
			toolName: call.name,
			args: call.arguments,
			partialResult: this.#transforms.transformToolResult?.(partial, call.name) ?? partial,
		});
	}

	async settle(result: ToolResultMessage): Promise<void> {
		const report = this.#calls?.get(result.toolCallId);
		if (!report || report.settled) return;
		if (result.toolName !== report.call.name) throw new Error(`Mismatched provider tool name for ${report.call.id}`);
		report.settled = true;
		await this.#record(result, report.call);
	}

	/** The result sink reserves each entry synchronously; the stream drain awaits the transforms. */
	close(): void {
		this.#closed = true;
		if (!this.#calls) return;
		for (const [id, { call, settled }] of this.#calls) {
			this.reveal(id);
			if (settled) continue;
			void this.settle({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "Provider stream ended without reporting the tool's outcome." }],
				isError: true,
				timestamp: Date.now(),
			});
		}
		this.#calls = undefined;
	}
}
