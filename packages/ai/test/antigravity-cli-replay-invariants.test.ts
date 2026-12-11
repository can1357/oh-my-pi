import { expect, it } from "bun:test";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { AssistantMessage, DeveloperMessage, Message, StopReason, UserMessage } from "@oh-my-pi/pi-ai/types";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

const LIMIT = 150_000;
const SIZES = [10, 2_000, 6_000, 30_000, 80_000, 140_000];

/** A transcript and the messages every replay of it must send: its request and all input added to it. */
interface Case {
	messages: Message[];
	required: Set<number>;
}

function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
		return state / 2 ** 31;
	};
}

function generate(seed: number): Case {
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
	const text = (label: string) => `${label}-${seed}-${messages.length} `.padEnd(pick(SIZES), "x");
	const messages: Message[] = [];
	let required = new Set<number>();
	// Whether the agent loop is still running the current turn, so new input steers it.
	let running = false;
	const push = (message: Message) => messages.push(message) - 1;
	const task = (message: UserMessage) => {
		required = new Set([push(message)]);
	};
	const addition = (message: UserMessage | DeveloperMessage) => {
		required.add(push(message));
	};

	let id = 0;
	const turns = 1 + Math.floor(next() * 6);
	for (let turn = 0; turn < turns; turn++) {
		const opener = pick(turn === 0 ? (["task", "summary"] as const) : (["task", "continue"] as const));
		if (opener === "summary") task({ ...user(text("summary")), attribution: "agent", historyRewriteAt: 1 });
		else if (opener === "continue") addition(developer(text("continue")));
		else if (running) addition(user(text("steer")));
		else task(user(text("task")));

		const steps = Math.floor(next() * 4);
		for (let step = 0; step < steps; step++) {
			const callId = `call-${id++}`;
			messages.push(
				assistantMessage([{ type: "toolCall", id: callId, name: "read", arguments: { body: text("args") } }], {
					stopReason: pick<StopReason>(["toolUse", "stop", "length", "error", "aborted"]),
				}),
			);
			if (next() < 0.85) messages.push(toolResultMessage(callId, text(`result-${callId}`)));
			if (next() < 0.3) addition(next() < 0.5 ? user(text("steer")) : developer(text("steer")));
		}
		// Inputs before the assistant's first reply open the turn together, so a user message there is a task.
		if (steps > 0) running = true;
		const ending = pick(["stop", "pause", "error", "none"] as const);
		if (ending === "none") continue;
		const reply: Partial<AssistantMessage> =
			ending === "pause"
				? { stopReason: "stop", stopDetails: { type: "pause_turn" } }
				: { stopReason: ending === "error" ? "error" : "stop" };
		messages.push(assistantMessage([{ type: "text", text: text("answer") }], reply));
		running = ending === "pause";
	}
	const input = pick(["none", "user", "developer"] as const);
	if (input === "user" && running) addition(user(text("steer")));
	else if (input === "user") task(user(text("input")));
	else if (input === "developer") addition(developer("Continue."));
	return { messages, required };
}

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function developer(content: string): DeveloperMessage {
	return { role: "developer", content, timestamp: 0 };
}

function texts(blocks: readonly ContentBlock[]): string[] {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : []));
}

it("keeps the request, its additions and complete tool groups in every bounded replay, or rejects it", () => {
	let bounded = 0;
	let rejected = 0;
	for (let seed = 1; seed <= 5_000; seed++) {
		const { messages, required } = generate(seed);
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

		for (const index of required) {
			const message = messages[index]!;
			if (message.role === "user" || message.role === "developer") {
				expect(sent, `seed ${seed} required message ${index}`).toContain(message.content as string);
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
