import type {
	AssistantMessage,
	ProviderToolProgress,
	ProviderTools,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { cloneJsonTree } from "@oh-my-pi/pi-utils";
import { markProviderExecuted } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { AgentEvent, AgentToolCallingOptions } from "./types";

interface Report {
	call: ToolCall;
	settled: boolean;
	/** Synchronous providers can finish a tool before the agent consumes its streamed block. */
	early?: AgentEvent[];
}

/** A disconnect can drop the last block, even after the provider reported a result.
 * Keep the detached call alongside its result in both the loop and the host's error path. */
export function pairProviderCalls(message: AssistantMessage, reports: readonly { providerCall?: ToolCall }[]): void {
	for (const { providerCall } of reports) {
		if (!providerCall) continue;
		const index = message.content.findIndex(block => block.type === "toolCall" && block.id === providerCall.id);
		if (index < 0) message.content.push(providerCall);
		else message.content[index] = { ...message.content[index], ...providerCall };
	}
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
		this.#calls.set(call.id, { call, settled: false, early: [] });
	}

	/** A projector can rebuild blocks by id. Restore ownership before preflight, not just at commit. */
	markReportedCalls(message: AssistantMessage): void {
		if (!this.#calls) return;
		for (const block of message.content) {
			if (block.type === "toolCall" && this.#calls.has(block.id)) markProviderExecuted(block);
		}
	}

	// Providers both replace arguments and fill nested fields in place. Never retain a
	// reference to those objects in a live frame or pass the mutable block to a hook.
	#snapshot(call: ToolCall): ToolCall {
		const args = this.#transforms.transformToolCallArguments?.(call.arguments, call.name) ?? call.arguments;
		const intent = call.intent && (this.#transforms.sanitizeToolText?.(call.intent) ?? call.intent);
		const snapshot: ToolCall = {
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: cloneJsonTree(args),
			intent,
		};
		markProviderExecuted(snapshot);
		return snapshot;
	}

	/** Publish the card before its activity, including when all frames arrive in one chunk. */
	reveal(id: string): void {
		const report = this.#calls?.get(id);
		if (!report?.early) return;
		const call = this.#snapshot(report.call);
		this.#emit({
			type: "tool_execution_start",
			toolCallId: id,
			toolName: call.name,
			args: call.arguments,
			intent: call.intent,
		});
		for (const event of report.early) {
			// Buffered progress predates the completed preview. Do not roll its arguments back.
			if (event.type === "tool_execution_update") event.args = call.arguments;
			this.#emit(event);
		}
		report.early = undefined;
	}

	publish(event: Extract<AgentEvent, { type: "tool_execution_update" | "tool_execution_end" }>): void {
		const early = this.#calls?.get(event.toolCallId)?.early;
		if (early) early.push(event);
		else this.#emit(event);
	}

	update(toolCallId: string, partial: ProviderToolProgress): void {
		const report = this.#calls?.get(toolCallId);
		if (!report || report.settled) return;
		const call = this.#snapshot(report.call);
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
		await this.#record(result, this.#snapshot(report.call));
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
