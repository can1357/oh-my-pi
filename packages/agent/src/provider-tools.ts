import type {
	AssistantMessage,
	AssistantMessageEvent,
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
	hostId: string;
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
	// The adapter keeps its response-local ids. Live cards, hooks and history use
	// the run's ids, reserved before the first frame can reach a subscriber.
	#calls?: Map<string, Report>;
	#remapped?: Map<string, Report>;
	#closed = false;
	readonly #claimId: (id: string) => string;
	readonly #transforms: AgentToolCallingOptions;
	readonly #emit: (event: AgentEvent) => void;
	readonly #record: (result: ToolResultMessage, call: ToolCall) => Promise<void>;

	constructor(
		transforms: AgentToolCallingOptions,
		claimId: (id: string) => string,
		emit: (event: AgentEvent) => void,
		record: (result: ToolResultMessage, call: ToolCall) => Promise<void>,
	) {
		this.#transforms = transforms;
		this.#claimId = claimId;
		this.#emit = emit;
		this.#record = record;
	}

	get hasReports(): boolean {
		return this.#calls !== undefined;
	}

	start(call: ToolCall): void {
		markProviderExecuted(call);
		if (this.#closed) return;
		this.#calls ??= new Map();
		if (!call.id || this.#calls.has(call.id)) throw new Error("Provider tool calls require unique, nonempty ids");
		const hostId = this.#claimId(call.id);
		const report: Report = { call, hostId, settled: false, early: [] };
		this.#calls.set(call.id, report);
		if (hostId !== call.id) {
			this.#remapped ??= new Map();
			this.#remapped.set(hostId, report);
		}
	}

	#byHostId(id: string): Report | undefined {
		return this.#remapped?.get(id) ?? this.#calls?.get(id);
	}

	#projectCall(call: ToolCall): ToolCall {
		const report = this.#calls?.get(call.id);
		if (!report || report.hostId === call.id) return call;
		const projected = { ...call, id: report.hostId };
		markProviderExecuted(projected);
		return projected;
	}

	/** Translate once at stream ingress. Never rewrite the provider's mutable block. */
	projectMessage(message: AssistantMessage): AssistantMessage {
		if (!this.#remapped) return message;
		let content: AssistantMessage["content"] | undefined;
		for (const [index, block] of message.content.entries()) {
			if (block.type !== "toolCall") continue;
			const projected = this.#projectCall(block);
			if (projected === block) continue;
			content ??= message.content.slice();
			content[index] = projected;
		}
		return content ? { ...message, content } : message;
	}

	projectEvent(event: AssistantMessageEvent): AssistantMessageEvent {
		if (!this.#remapped || !("partial" in event)) return event;
		const partial = this.projectMessage(event.partial);
		if (event.type === "toolcall_end") return { ...event, partial, toolCall: this.#projectCall(event.toolCall) };
		return partial === event.partial ? event : { ...event, partial };
	}

	/** A projector can rebuild blocks by id. Restore ownership before preflight, not just at commit. */
	markReportedCalls(message: AssistantMessage): void {
		if (!this.#calls) return;
		for (const block of message.content) {
			if (block.type === "toolCall" && this.#byHostId(block.id)) markProviderExecuted(block);
		}
	}

	// Providers both replace arguments and fill nested fields in place. Never retain a
	// reference to those objects in a live frame or pass the mutable block to a hook.
	#snapshot({ call, hostId }: Report): ToolCall {
		const args = this.#transforms.transformToolCallArguments?.(call.arguments, call.name) ?? call.arguments;
		const intent = call.intent && (this.#transforms.sanitizeToolText?.(call.intent) ?? call.intent);
		const snapshot: ToolCall = {
			type: "toolCall",
			id: hostId,
			name: call.name,
			arguments: cloneJsonTree(args),
			intent,
		};
		markProviderExecuted(snapshot);
		return snapshot;
	}

	/** Publish the card before its activity, including when all frames arrive in one chunk. */
	reveal(id: string): void {
		const report = this.#byHostId(id);
		if (!report?.early) return;
		const call = this.#snapshot(report);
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
		const early = this.#byHostId(event.toolCallId)?.early;
		if (early) early.push(event);
		else this.#emit(event);
	}

	update(toolCallId: string, partial: ProviderToolProgress): void {
		const report = this.#calls?.get(toolCallId);
		if (!report || report.settled) return;
		const call = this.#snapshot(report);
		this.publish({
			type: "tool_execution_update",
			toolCallId: report.hostId,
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
		const projected = result.toolCallId === report.hostId ? result : { ...result, toolCallId: report.hostId };
		await this.#record(projected, this.#snapshot(report));
	}

	/** The result sink reserves each entry synchronously; the stream drain awaits the transforms. */
	close(): void {
		this.#closed = true;
		if (!this.#calls) return;
		for (const { call, hostId, settled } of this.#calls.values()) {
			this.reveal(hostId);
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
		this.#calls.clear();
		this.#remapped = undefined;
	}
}
