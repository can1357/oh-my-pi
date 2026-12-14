import { expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Message } from "@oh-my-pi/pi-ai/types";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";

const model = testModel({
	api: "anthropic-messages",
	provider: "zenmux",
	id: "anthropic/claude-sonnet-5",
	baseUrl: "https://zenmux.ai/api/anthropic",
	reasoning: true,
});
const assistant = { api: model.api, provider: model.provider, model: model.id };
const signature = "real_anthropic_signature_".repeat(600);
const thinking = "Checkpoint first, then explore.";

type Block = { type: string; signature?: string; thinking?: string; text?: string; id?: string };
type WireParam = { role: string; content: string | Block[] };

// #4192: ZenMux forwards to signature-enforcing Anthropic. A stop-bound signature
// on an abandoned tool-use turn must be dropped, not serialized empty or demoted to text.
it.each(["stop", "toolUse"] as const)(
	"replays checkpoint thinking on ZenMux only with a usable %s signature",
	stopReason => {
		const messages: Message[] = [
			userMessage("investigate", 1),
			assistantTurn({
				...assistant,
				stopReason,
				timestamp: 2,
				content: [
					{ type: "thinking", thinking, thinkingSignature: signature },
					{ type: "toolCall", id: "toolu_ckpt", name: "checkpoint", arguments: {} },
				],
			}),
			{
				role: "toolResult",
				toolCallId: "toolu_ckpt",
				toolName: "checkpoint",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: 3,
			},
			userMessage("summarize", 4),
			assistantTurn({ ...assistant, content: [{ type: "text", text: "Summary" }], timestamp: 5 }),
		];
		const params = convertAnthropicMessages(messages, model, false) as unknown as WireParam[];
		const blocks = params.flatMap(param => (Array.isArray(param.content) ? param.content : []));
		expect(blocks.filter(block => block.type === "thinking")).toEqual(
			stopReason === "toolUse" ? [{ type: "thinking", thinking, signature }] : [],
		);
		expect(blocks.some(block => block.type === "text" && block.text?.includes(thinking))).toBe(false);
		expect(blocks).toContainEqual(expect.objectContaining({ type: "tool_use", id: "toolu_ckpt" }));
	},
);
