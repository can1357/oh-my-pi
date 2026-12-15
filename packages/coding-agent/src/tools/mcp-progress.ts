/** MCP progress, apart from `./details/mcp` so daemon-side transports skip the TUI stack. */
import { isRecord } from "@oh-my-pi/pi-utils";

/** Server-reported progress of an in-flight MCP request. */
export interface MCPProgress {
	progress: number;
	total?: number;
	message?: string;
}

/** Read MCP progress from an untrusted record: finite `progress` required; finite `total`, string `message` kept. */
export function parseMCPProgress(value: unknown): MCPProgress | undefined {
	if (!isRecord(value) || typeof value.progress !== "number" || !Number.isFinite(value.progress)) return undefined;
	const progress: MCPProgress = { progress: value.progress };
	if (typeof value.total === "number" && Number.isFinite(value.total)) progress.total = value.total;
	if (typeof value.message === "string") progress.message = value.message;
	return progress;
}
