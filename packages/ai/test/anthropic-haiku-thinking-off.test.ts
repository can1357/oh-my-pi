import { expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { inspectPayload, modelFixture } from "./helpers/uai9";

const MODEL = modelFixture({
	id: "claude-haiku-5-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});

interface Payload {
	thinking?: { type: string };
	output_config?: { effort?: string };
	messages: { output_config?: unknown }[];
}

let clock = 1;
const user = (text: string): Message => ({ role: "user", content: text, timestamp: clock++ });

function reply(turn: AssistantMessage): AssistantMessage {
	return {
		...turn,
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		timestamp: clock++,
	};
}

function capture(messages: Message[], reasoning: Effort | undefined) {
	return inspectPayload<Payload>(observer =>
		streamAnthropic(
			MODEL,
			{ messages },
			{
				...observer,
				apiKey: "sk-ant-api-test",
				thinkingEnabled: reasoning !== undefined,
				reasoning,
			},
		),
	);
}

/** Runs adaptive turns at `efforts`, then one Off turn, returning the Off payload. */
async function offAfter(efforts: Effort[]): Promise<Payload> {
	const messages: Message[] = [user("q0")];
	for (const [index, effort] of efforts.entries()) {
		const turn = await capture(messages, effort);
		messages.push(reply(turn.message), user(`q${index + 1}`));
	}
	return (await capture(messages, undefined)).payload;
}

// Anthropic rejects disabled thinking with an xhigh top-level effort or per-message effort controls.
it.each([
	[[], "disabled", undefined, false],
	[[Effort.Medium, Effort.Medium], "disabled", "medium", false],
	[[Effort.XHigh], "adaptive", "xhigh", true],
	[[Effort.Medium, Effort.High], "adaptive", "medium", true],
] as const)("serializes thinking Off after adaptive history %j", async (efforts, type, effort, needsControls) => {
	const payload = await offAfter([...efforts]);
	if (type === "disabled") expect(payload.thinking).toEqual({ type });
	else expect(payload.thinking?.type).toBe(type);
	if (effort !== undefined) expect(payload.output_config?.effort).toBe(effort);
	const controls = payload.messages.flatMap(message => (message.output_config ? [message.output_config] : []));
	if (!needsControls) expect(controls).toEqual([]);
	else if (effort === "xhigh") expect(controls).toEqual([{ effort: "low" }]);
	else expect(controls.length).toBeGreaterThan(0);
});
