import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import memoryForgetDescription from "../prompts/tools/memory-forget.md" with { type: "text" };
import type { ToolSession } from ".";
import { forget } from "../optmem/store";
import { hasOptmemBackend, optmemConfig } from "./memory-tool-support";

const memoryForgetSchema = type({
	block: type("string").describe("block id of the summary to drop, like 16-31"),
});

export type MemoryForgetParams = typeof memoryForgetSchema.infer;

export class MemoryForgetTool implements AgentTool<typeof memoryForgetSchema> {
	readonly name = "memory_forget";
	readonly approval = "read" as const;
	readonly label = "Memory Forget";
	get description(): string {
		return prompt.render(memoryForgetDescription);
	}
	readonly parameters = memoryForgetSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Drop a bad OptMem summary";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryForgetTool | null {
		return hasOptmemBackend(session) ? new MemoryForgetTool(session) : null;
	}

	async execute(_id: string, params: MemoryForgetParams): Promise<AgentToolResult> {
		const result = forget(optmemConfig(this.session), params.block);
		return {
			content: [{ type: "text", text: result.message }],
			...(result.ok ? {} : { isError: true }),
			details: result,
		};
	}
}
