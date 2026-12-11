import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import memoryZoomDescription from "../prompts/tools/memory-zoom.md" with { type: "text" };
import type { ToolSession } from ".";
import { zoom } from "../optmem/store";
import { hasOptmemBackend, optmemConfig } from "./memory-tool-support";

const memoryZoomSchema = type({
	block: type("string").describe("block id printed by memory_wake, like 16-31"),
});

export type MemoryZoomParams = typeof memoryZoomSchema.infer;

export class MemoryZoomTool implements AgentTool<typeof memoryZoomSchema> {
	readonly name = "memory_zoom";
	readonly approval = "read" as const;
	readonly label = "Memory Zoom";
	get description(): string {
		return prompt.render(memoryZoomDescription);
	}
	readonly parameters = memoryZoomSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Open an OptMem summary node";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryZoomTool | null {
		return hasOptmemBackend(session) ? new MemoryZoomTool(session) : null;
	}

	async execute(_id: string, params: MemoryZoomParams): Promise<AgentToolResult> {
		return {
			content: [{ type: "text", text: zoom(optmemConfig(this.session), params.block) }],
			details: {},
		};
	}
}
