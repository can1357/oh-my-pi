import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import memoryCompressDescription from "../prompts/tools/memory-compress.md" with { type: "text" };
import type { ToolSession } from ".";
import { compress } from "../optmem/store";
import { hasOptmemBackend, optmemConfig } from "./memory-tool-support";

const memoryCompressSchema = type({
	block: type("string").describe("the pending block id the prompt printed, like 0-1"),
	summary: type("string").describe("one durable line for the block; invent nothing"),
});

export type MemoryCompressParams = typeof memoryCompressSchema.infer;

export class MemoryCompressTool implements AgentTool<typeof memoryCompressSchema> {
	readonly name = "memory_compress";
	readonly approval = "read" as const;
	readonly label = "Memory Compress";
	get description(): string {
		return prompt.render(memoryCompressDescription);
	}
	readonly parameters = memoryCompressSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Settle the pending OptMem compression";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryCompressTool | null {
		return hasOptmemBackend(session) ? new MemoryCompressTool(session) : null;
	}

	async execute(_id: string, params: MemoryCompressParams): Promise<AgentToolResult> {
		const result = compress(optmemConfig(this.session), params.block, params.summary);
		const text = result.next ? `${result.message}\n\n${result.next}` : result.message;
		return {
			content: [{ type: "text", text }],
			...(result.ok ? {} : { isError: true }),
			details: result,
		};
	}
}
