import type { AssistantMessage, SessionEntry, WireMessage } from "@oh-my-pi/pi-wire";
import { GuestClient } from "../../src/lib/client";
import { encodeBase64Url } from "../../src/lib/link";

export function guestClient(): GuestClient {
	return new GuestClient(`roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`, "tester");
}

export function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		model: "test/model",
		usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0 } },
		stopReason: "stop",
		timestamp: 1,
	};
}

export const TIMESTAMP = "2026-06-12T00:00:01Z";

export function message(id: string, message: WireMessage): SessionEntry {
	return { type: "message", id, parentId: null, timestamp: TIMESTAMP, message };
}

export function userEntry(id: string, content = id): SessionEntry {
	return message(id, { role: "user", content, timestamp: 1 });
}
