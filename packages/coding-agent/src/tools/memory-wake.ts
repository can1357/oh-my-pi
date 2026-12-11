import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import memoryWakeDescription from "../prompts/tools/memory-wake.md" with { type: "text" };
import type { ToolSession } from ".";
import { wake } from "../optmem/store";
import { hasOptmemBackend, optmemConfig } from "./memory-tool-support";

const memoryWakeSchema = type({
	"part?": type("number").describe("part to print, from 1"),
	"snapshot?": type("number").describe("log size to render as of; defaults to the current size"),
});

export type MemoryWakeParams = typeof memoryWakeSchema.infer;

export class MemoryWakeTool implements AgentTool<typeof memoryWakeSchema> {
	readonly name = "memory_wake";
	readonly approval = "read" as const;
	readonly label = "Memory Wake";
	get description(): string {
		return prompt.render(memoryWakeDescription);
	}
	readonly parameters = memoryWakeSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Read the OptMem memory tree";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryWakeTool | null {
		return hasOptmemBackend(session) ? new MemoryWakeTool(session) : null;
	}

	async execute(_id: string, params: MemoryWakeParams): Promise<AgentToolResult> {
		const part = params.part === undefined ? 1 : Math.max(1, Math.floor(params.part));
		const snapshot = params.snapshot === undefined ? undefined : Math.max(1, Math.floor(params.snapshot));
		const result = wake(optmemConfig(this.session), part, snapshot);
		return { content: [{ type: "text", text: result.text }], details: result };
	}
}
