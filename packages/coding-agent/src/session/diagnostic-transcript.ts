import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { $env, getSessionsDir, pathIsWithin, workerHostEntry } from "@oh-my-pi/pi-utils";
import { textWithoutThinking } from "@oh-my-pi/snapcompact";
import { INTERRUPTED_THINKING_MESSAGE_TYPE } from "./messages";

/** True for a recorded session inspected by an SDK script running as an agent tool, not the user's CLI. */
export function isToolArchive(file: string | undefined): boolean {
	const owner = $env.PI_SESSION_FILE;
	if (!file || !$env.PI_TOOL_CALL_ID || !owner || workerHostEntry()) return false;
	const root = getSessionsDir();
	return pathIsWithin(root, owner) && pathIsWithin(root, file);
}

/** A display-only archive view for tool-run profilers. Never use these unsigned copies for native provider replay. */
export function diagnosticTranscriptMessage(message: AgentMessage): AgentMessage {
	if (message.role === "custom" && message.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) {
		return { ...message, content: "[archived reasoning omitted]", details: undefined };
	}
	if (message.role === "branchSummary") return { ...message, summary: textWithoutThinking(message.summary) };
	if (message.role === "compactionSummary") {
		return {
			role: message.role,
			summary: textWithoutThinking(message.summary),
			tokensBefore: message.tokensBefore,
			tokensAfter: message.tokensAfter,
			method: message.method,
			idle: message.idle,
			timestamp: message.timestamp,
		};
	}
	if (message.role !== "assistant") return message;
	const content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		switch (block.type) {
			case "thinking":
				if (block.narration) content.push({ type: "text", text: block.thinking });
				else content.push({ type: "thinking", thinking: "[archived reasoning omitted]", duration: block.duration });
				break;
			case "redactedThinking":
				content.push({ type: "redactedThinking", data: "" });
				break;
			case "text":
				content.push({ type: "text", text: block.text });
				break;
			case "toolCall":
				content.push({
					type: "toolCall",
					id: block.id,
					name: block.name,
					arguments: block.arguments,
					intent: block.intent,
				});
				break;
			case "image":
			case "fallback":
			case "anthropicServerTool":
				content.push(block);
				break;
		}
	}
	return {
		role: "assistant",
		content,
		api: message.api,
		provider: message.provider,
		model: message.model,
		usage: message.usage,
		timestamp: message.timestamp,
		stopReason: message.stopReason,
		duration: message.duration,
	};
}
