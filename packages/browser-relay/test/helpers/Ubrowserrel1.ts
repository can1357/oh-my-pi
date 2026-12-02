import type { AssistantMessage, MessageEntry } from "@oh-my-pi/pi-wire";

export function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
		content,
		stopReason,
		timestamp: 0,
	};
}

export function entry(id: string, message: MessageEntry["message"], parentId: string | null = null): MessageEntry {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message };
}

export function preserveChrome(): () => void {
	const original = Object.getOwnPropertyDescriptor(globalThis, "chrome");
	return () => {
		if (original) Object.defineProperty(globalThis, "chrome", original);
		else Reflect.deleteProperty(globalThis, "chrome");
	};
}
