import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export interface NativeSubagentSpec {
	typeName: string;
	role: string;
	prompt: string;
	conversationId: string;
}

export interface SubagentOwner {
	startAgent?: ExtensionContext["startAgent"];
	models?: ExtensionContext["models"];
	model: string;
}

// A credential session can have concurrent requests. Never route jobs by account or pin.
export const requestScope = new AsyncLocalStorage<{ owner?: SubagentOwner }>();
