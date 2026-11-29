import { describe, expect, it } from "bun:test";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import {
	type AgentMessage,
	filterProviderReplayMessages,
	PROVIDER_ERROR_NOT_EXECUTED_TEXT,
} from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Message, TextContent } from "@oh-my-pi/pi-ai";
import { inferCopilotInitiator } from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import {
	convertToLlm,
	didSessionMessagesChange,
	SKILL_PROMPT_MESSAGE_TYPE,
	wrapSteeringForModel,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";
import { assistantMsg } from "./utilities";

type Block = TextContent | ImageContent;
const png = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const IMAGE = png("aGVsbG8=");

function custom(customType: string, content: string | Block[], attribution?: "user" | "agent"): AgentMessage {
	return { role: "custom", customType, content, display: true, attribution, timestamp: 1 };
}

function blocks(message: Message | AgentMessage | undefined): Block[] {
	if (message && "content" in message && Array.isArray(message.content)) return message.content as Block[];
	throw new Error(`Expected array content, got ${JSON.stringify(message)}`);
}

function textOf(message: Message | AgentMessage | undefined): string {
	if (message && "content" in message && typeof message.content === "string") return message.content;
	return blocks(message).find((block): block is TextContent => block.type === "text")?.text ?? "";
}

const imagesOf = (message: Message | undefined) => blocks(message).filter(block => block.type === "image");
const attributionOf = (message: Message | undefined) =>
	message && "attribution" in message ? message.attribution : undefined;
const steer = (content: string): AgentMessage => ({ role: "user", content, steering: true, timestamp: 1 });

describe("convertToLlm compaction summary", () => {
	it("appends snapcompact frames as image blocks after the summary text, text-only without frames", () => {
		// Regression: the live session uses THIS converter; dropping frames severs the archive from the request.
		const images = [png("ZmFrZQ=="), png("ZmFrZTI=")];
		const [withFrames] = convertToLlm([
			{ role: "compactionSummary", summary: "the film archive", tokensBefore: 1000, images, timestamp: 1 },
		]);
		expect(withFrames?.role).toBe("user");
		const content = blocks(withFrames);
		expect(content.map(block => block.type)).toEqual(["text", "image", "image"]);
		expect(textOf(withFrames)).toContain("the film archive");
		expect(content.slice(1)).toEqual(images);

		const [plain] = convertToLlm([{ role: "compactionSummary", summary: "plain", tokensBefore: 1, timestamp: 1 }]);
		expect(blocks(plain)).toHaveLength(1);
	});
});

describe("assistant refusal replay policy", () => {
	it("preserves API-level Anthropic refusals for summaries but drops them from provider replay", () => {
		const converted = convertToLlm([
			{ role: "user", content: [{ type: "text", text: "trigger" }], timestamp: 1 },
			{
				...assistantMsg("I can't assist with that request."),
				stopReason: "error",
				stopDetails: { type: "refusal", category: "bio", explanation: "policy refusal" },
				errorMessage: "Refusal (bio): policy refusal",
			},
			{ role: "user", content: [{ type: "text", text: "recover" }], timestamp: 3 },
		]);
		expect(converted.map(message => message.role)).toEqual(["user", "assistant", "user"]);
		expect(JSON.stringify(converted)).toContain("Refusal (bio)");

		const replayed = filterProviderReplayMessages(converted);
		expect(replayed.map(message => message.role)).toEqual(["user", "user"]);
		expect(JSON.stringify(replayed)).not.toContain("Refusal (bio)");
	});

	it("replays a refused turn's tool placeholders without the provider's refusal text", () => {
		const refusal = "Refusal (reasoning_extraction): This request was blocked";
		const converted = convertToLlm([
			{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: "toolu_refused",
				toolName: "bash",
				content: [{ type: "text", text: `Tool call was not executed: ${refusal}` }],
				details: { __synthetic: true, source: "assistant_stop_error", executed: false, upstreamError: refusal },
				isError: true,
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "toolu_ran",
				toolName: "bash",
				content: [{ type: "text", text: `grep output quoting ${refusal}` }],
				isError: false,
				timestamp: 3,
			},
		]);
		expect(JSON.stringify(converted[1])).toContain("reasoning_extraction");

		const replayed = filterProviderReplayMessages(converted);
		expect(replayed[1]).toMatchObject({
			role: "toolResult",
			toolCallId: "toolu_refused",
			isError: true,
			content: [{ type: "text", text: PROVIDER_ERROR_NOT_EXECUTED_TEXT }],
		});
		expect(replayed[2]).toBe(converted[2]);
	});
});

describe("convertToLlm custom message mapping", () => {
	it.each([
		{ customType: "async-result", attribution: "agent", role: "developer", initiator: "agent" },
		{ customType: "skill-prompt", attribution: undefined, role: "developer", initiator: "agent" },
		{ customType: "ultrathink-notice", attribution: "user", role: "developer", initiator: "user" },
		{ customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user", role: "user", initiator: "user" },
	] as const)("maps $customType ($attribution) to $role", ({ customType, attribution, role, initiator }) => {
		const converted = convertToLlm([custom(customType, "custom body", attribution)]);
		expect(converted).toHaveLength(1);
		expect(converted[0]?.role).toBe(role);
		expect(attributionOf(converted[0])).toBe(attribution);
		expect(inferCopilotInitiator(converted)).toBe(initiator);
		expect(textOf(converted[0])).toContain("custom body");
	});

	it("keeps user-invoked skill prompt images in the user message", () => {
		const content = [{ type: "text", text: "Skill body" } as const, png("c2tpbGw=")];
		const converted = convertToLlm([custom(SKILL_PROMPT_MESSAGE_TYPE, content, "user")]);
		expect(converted.map(message => message.role)).toEqual(["user"]);
		expect(blocks(converted[0])).toEqual(content);
	});

	it("routes non-user custom-message images through a user message", () => {
		const image = png("YWR2aXNvcg==");
		const converted = convertToLlm([custom("advisor", [{ type: "text", text: "Advisor body" }, image], "agent")]);
		expect(converted.map(message => message.role)).toEqual(["developer", "user"]);
		expect(converted.map(attributionOf)).toEqual(["agent", "agent"]);
		expect(blocks(converted[0])).toEqual([{ type: "text", text: "Advisor body" }]);
		expect(imagesOf(converted[1])).toEqual([image]);
	});

	it.each([
		{ kind: "text", file: { path: "src/config.ts", content: "export const config = {};" }, role: "developer" },
		{ kind: "image (#3443)", file: { path: "screenshot.png", content: "", image: IMAGE }, role: "user" },
	])("maps an all-$kind file mention to one user-attributed $role message", ({ file, role }) => {
		const converted = convertToLlm([{ role: "fileMention", files: [file], timestamp: 1 }]);
		expect(converted.map(message => message.role)).toEqual([role]);
		expect(attributionOf(converted[0])).toBe("user");
		expect(textOf(converted[0])).toContain(`<file path="${file.path}">`);
		expect(textOf(converted[0])).toContain(file.content);
		expect(imagesOf(converted[0])).toEqual(file.image ? [file.image] : []);
	});

	it("splits mixed text + image file mentions into developer + user messages (#3443)", () => {
		// Responses `developer` messages reject `input_image`; only the image file may ride as `user`.
		const converted = convertToLlm([
			{
				role: "fileMention",
				files: [
					{ path: "notes/log.txt", content: "alpha\n", lineCount: 1 },
					{ path: "diagram.png", content: "", image: IMAGE },
				],
				timestamp: 1,
			},
		]);
		expect(converted.map(message => message.role)).toEqual(["developer", "user"]);
		expect(converted.map(attributionOf)).toEqual(["user", "user"]);
		const [dev, user] = converted;
		expect(textOf(dev)).toContain('<file path="notes/log.txt">');
		expect(textOf(dev)).toContain("alpha");
		expect(textOf(dev)).not.toContain('<file path="diagram.png">');
		expect(imagesOf(dev)).toEqual([]);
		expect(textOf(user)).toContain('<file path="diagram.png">');
		expect(textOf(user)).not.toContain('<file path="notes/log.txt">');
		expect(imagesOf(user)).toEqual([IMAGE]);
	});
});

describe("wrapSteeringForModel", () => {
	it("wraps steering text without escaping user code and keeps images after it", () => {
		const image = png("abc123");
		const original: Block[] = [{ type: "text", text: "Use <tag> & keep it literal" }, image];
		const message: AgentMessage = { role: "user", content: [...original], steering: true, timestamp: 1 };

		const [wrapped] = wrapSteeringForModel([message]);

		expect(wrapped).not.toBe(message);
		expect(message.content).toEqual(original);
		const text = textOf(wrapped);
		expect(text).toContain("<system-notice>");
		expect(text).not.toContain("<message>");
		expect(text).toContain("Use <tag> & keep it literal");
		expect(text).not.toContain("&lt;tag&gt;");
		expect(text).not.toContain("&amp;");
		expect(blocks(wrapped)[0]?.type).toBe("text");
		expect(blocks(wrapped)[1]).toBe(image);
	});

	it("wraps every steering message, buried or trailing, and leaves plain messages untouched", () => {
		// Buried steers get the same envelope as trailing ones so cached prefix bytes stay stable across turns.
		const plain: AgentMessage = { role: "user", content: "later", timestamp: 2 };
		const messages = [steer("old steer"), plain, steer("first steer"), steer("second steer")];

		const wrapped = wrapSteeringForModel(messages);

		expect(wrapped[1]).toBe(plain);
		for (const index of [0, 2, 3]) {
			expect(textOf(wrapped[index])).toContain("<system-notice>");
			expect(textOf(wrapped[index])).toContain(textOf(messages[index]));
		}
		expect(textOf(messages[0])).toBe("old steer");
	});

	it("reuses one wrapper per steering message until the owner invalidates it", () => {
		const text: TextContent = { type: "text", text: "first draft" };
		const message: AgentMessage = { role: "user", content: [text], steering: true, timestamp: 1 };

		const wrapped = wrapSteeringForModel([message])[0];
		expect(wrapSteeringForModel([message])[0]).toBe(wrapped);

		text.text = "edited in place";
		invalidateMessageCache(message);

		const rewrapped = wrapSteeringForModel([message])[0];
		expect(rewrapped).not.toBe(wrapped);
		expect(textOf(rewrapped)).toContain("edited in place");
		expect(textOf(rewrapped)).not.toContain("first draft");
	});

	it("presents user-attributed collab prompts as wrapped user turns on every conversion path", () => {
		const message = {
			...custom(COLLAB_PROMPT_MESSAGE_TYPE, "Reply with exactly PONG", "user"),
			details: { from: "guest" },
		};

		const wrapped = wrapSteeringForModel([message]);
		for (const converted of [convertToLlm([message]), wrapped, convertToLlm(wrapped)]) {
			expect(converted.map(entry => entry.role)).toEqual(["user"]);
			expect(textOf(converted[0])).toContain("<system-notice>");
			expect(textOf(converted[0])).toContain("Reply with exactly PONG");
		}
		expect(message).toMatchObject({ role: "custom", details: { from: "guest" } });
	});
});

// A reload of the same session compares its messages before and after; a tool call's arguments are any JSON,
// and a transcript line holds them as deep as `JSON.parse` reads.
describe("didSessionMessagesChange", () => {
	const assistant = (leaf: string): AgentMessage => {
		return {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "inspect", arguments: nestedChain({ leaf }) }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
	};

	it("compares tool calls whose arguments nest 50,000 levels: the same ones are no change, another bottom is", () => {
		expect(didSessionMessagesChange([assistant("a")], [assistant("a")])).toBe(false);
		expect(didSessionMessagesChange([assistant("a")], [assistant("b")])).toBe(true);
	});
});
