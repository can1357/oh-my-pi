import { expect, it } from "bun:test";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { AssistantMessage, Message, StopReason, UserMessage } from "@oh-my-pi/pi-ai/types";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

const LIMIT = 150_000;
const SIZES = [10, 2_000, 30_000, 80_000, 140_000];

function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
		return state / 2 ** 31;
	};
}

function transcript(seed: number): Message[] {
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
	const text = (label: string) => `${label} `.padEnd(pick(SIZES), "x");
	const messages: Message[] = [];
	let id = 0;
	const turns = 1 + Math.floor(next() * 6);
	for (let turn = 0; turn < turns; turn++) {
		const opener = pick(["user", "user", "summary", "developer"] as const);
		if (opener === "summary") {
			messages.push({ ...userMessage(text(`summary-${seed}-${turn}`)), attribution: "agent", historyRewriteAt: 1 });
		} else if (opener === "developer") {
			messages.push({ role: "developer", content: text(`developer-${seed}-${turn}`), timestamp: 0 });
		} else {
			messages.push(userMessage(text(`task-${seed}-${turn}`)));
		}
		const steps = Math.floor(next() * 4);
		for (let step = 0; step < steps; step++) {
			const callId = `call-${id++}`;
			const stopReason = pick<StopReason>(["toolUse", "stop", "length", "error", "aborted"]);
			messages.push(
				assistantMessage([{ type: "toolCall", id: callId, name: "read", arguments: { body: text("args") } }], {
					stopReason,
				}),
			);
			if (next() < 0.85) messages.push(toolResultMessage(callId, text(`result-${callId}`)));
			if (next() < 0.3) messages.push({ role: "developer", content: text(`steer-${callId}`), timestamp: 0 });
		}
		const ending = pick(["stop", "pause", "error", "none"] as const);
		if (ending !== "none") {
			const reply: Partial<AssistantMessage> =
				ending === "pause"
					? { stopReason: "stop", stopDetails: { type: "pause_turn" } }
					: { stopReason: ending === "error" ? "error" : "stop" };
			messages.push(assistantMessage([{ type: "text", text: text("answer") }], reply));
		}
	}
	const input = pick(["none", "user", "developer"] as const);
	if (input === "user") messages.push(userMessage(text(`input-${seed}`)));
	if (input === "developer") messages.push({ role: "developer", content: "Continue.", timestamp: 0 });
	return messages;
}

function userMessage(content: string): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function texts(blocks: readonly ContentBlock[]): string[] {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : []));
}

function isSummary(message: Message): boolean {
	return message.role === "user" && message.attribution === "agent" && message.historyRewriteAt !== undefined;
}

it("keeps the request and complete tool groups in every bounded replay, or rejects it", () => {
	let bounded = 0;
	let rejected = 0;
	for (let seed = 1; seed <= 3_000; seed++) {
		const messages = transcript(seed);
		let blocks: ContentBlock[];
		try {
			blocks = replayPrompt(messages);
		} catch (error) {
			expect(String(error), `seed ${seed}`).toMatch(/(required context|input) is \d+ bytes.*prompt was not sent/);
			rejected++;
			continue;
		}
		const sent = texts(blocks);
		const bytes = sent.reduce((sum, value) => sum + Buffer.byteLength(value, "utf8") + 2, 0);
		expect(bytes, `seed ${seed} size`).toBeLessThanOrEqual(LIMIT);
		if (sent.some(value => value.startsWith("<omitted-history"))) bounded++;

		const last = messages.at(-1)!;
		if (
			((last.role === "user" && !isSummary(last)) || last.role === "developer") &&
			typeof last.content === "string"
		) {
			expect(sent.at(-1), `seed ${seed} input`).toBe(last.content);
		}
		const turnEnd = messages.findLastIndex(
			message =>
				message.role === "assistant" &&
				message.stopReason !== "toolUse" &&
				message.stopDetails?.type !== "pause_turn" &&
				!message.content.some(part => part.type === "toolCall"),
		);
		const turn = messages.slice(turnEnd + 1);
		for (const message of turn) {
			if ((message.role === "user" && !isSummary(message)) || message.role === "developer") {
				expect(sent, `seed ${seed} active input`).toContain(message.content as string);
			}
		}
		let opening = 0;
		while (opening < turn.length && (turn[opening]!.role === "user" || turn[opening]!.role === "developer"))
			opening++;
		if (!turn.slice(0, opening).some(message => message.role === "user" && !isSummary(message))) {
			const latestTask = messages.findLastIndex(
				(message, index) => index <= turnEnd && message.role === "user" && !isSummary(message),
			);
			const latestSummary = messages.findLastIndex(isSummary);
			for (const index of [latestTask, latestSummary > latestTask ? latestSummary : -1]) {
				const request = messages[index];
				if (request?.role === "user") expect(sent, `seed ${seed} request`).toContain(request.content as string);
			}
		}

		const calls = new Set<string>();
		for (const value of sent) {
			const call = value.match(/^<tool_call id="([^"]+)"/);
			if (call) calls.add(call[1]!);
			const result = value.match(/^<tool_result id="([^"]+)"/);
			if (result) expect(calls.has(result[1]!), `seed ${seed} orphan result ${result[1]}`).toBe(true);
		}
	}
	expect(bounded).toBeGreaterThan(100);
	expect(rejected).toBeGreaterThan(0);
});
