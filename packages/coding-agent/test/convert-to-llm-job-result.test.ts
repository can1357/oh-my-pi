import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Message, TextContent } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	ASYNC_RESULT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";

function custom(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	attribution: "agent" | "user" = "agent",
): AgentMessage {
	return { role: "custom", customType, content, display: true, attribution, timestamp: 0 };
}

function jobResult(message: Message | undefined): true | undefined {
	return message?.role === "developer" ? message.jobResult : undefined;
}

describe("convertToLlm background job results", () => {
	it("marks job notices and job result captions, leaving the image carrier an ordinary user message", () => {
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const converted = convertToLlm([
			custom(ASYNC_NOTIFY_MESSAGE_TYPE, "<system-notice> Background job job-1 finished"),
			custom(ASYNC_RESULT_MESSAGE_TYPE, [{ type: "text", text: "job-2 produced a preview" }, image]),
		]);
		expect(converted.map(message => [message.role, jobResult(message)])).toEqual([
			["developer", true],
			["developer", true],
			["user", undefined],
		]);
	});

	it("does not mark other agent-attributed notices", () => {
		const [converted] = convertToLlm([custom("advisor", "<advisory> keep the API stable")]);
		expect(converted?.role).toBe("developer");
		expect(jobResult(converted)).toBeUndefined();
	});

	it("does not mark a user-attributed message that reuses a job message type", () => {
		const [converted] = convertToLlm([custom(ASYNC_NOTIFY_MESSAGE_TYPE, "Keep the public API stable", "user")]);
		expect(converted?.role).toBe("developer");
		expect(jobResult(converted)).toBeUndefined();
	});
});
