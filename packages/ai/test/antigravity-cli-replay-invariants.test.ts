import { expect, it } from "bun:test";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { AssistantMessage, Message, StopReason } from "@oh-my-pi/pi-ai/types";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

const LIMIT = 150_000;
const SIZES = [10, 2_000, 6_000, 30_000, 80_000, 140_000];

function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
		return state / 2 ** 31;
	};
}

/** A transcript mixing the shapes omp's agent loop, compaction, resume, `!cmd` and `/btw` produce. */
function generate(seed: number): Message[] {
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
	const text = (label: string) => `${label}-${seed}-${messages.length} `.padEnd(pick(SIZES), "x");
	const messages: Message[] = [];
	const input = (): Message => {
		const timestamp = 0;
		switch (pick(["task", "steer", "summary", "bash", "continue", "developer", "notice", "notice"] as const)) {
			case "task":
				return { role: "user", content: text("task"), timestamp };
			case "steer":
				return { role: "user", content: text("steer"), steering: true, timestamp };
			case "summary":
				return { role: "user", content: text("summary"), attribution: "agent", historyRewriteAt: 1, timestamp };
			case "bash":
				return { role: "user", content: text("bash"), attribution: "user", timestamp };
			case "continue":
				return { role: "developer", content: text("continue"), synthetic: true, timestamp };
			case "developer":
				return {
					role: "developer",
					content: text("developer"),
					attribution: pick(["agent", "user"] as const),
					timestamp,
				};
			case "notice":
				return { role: "developer", content: text("notice"), attribution: "agent", jobResult: true, timestamp };
		}
	};

	let id = 0;
	const events = 1 + Math.floor(next() * 16);
	for (let event = 0; event < events; event++) {
		switch (pick(["input", "input", "tools", "tools", "reply"] as const)) {
			case "input":
				messages.push(input());
				break;
			case "tools": {
				const calls = Array.from({ length: 1 + Math.floor(next() * 2) }, () => `call-${id++}`);
				messages.push(
					assistantMessage(
						calls.map(callId => ({
							type: "toolCall",
							id: callId,
							name: "read",
							arguments: { body: text("args") },
						})),
						{ stopReason: pick<StopReason>(["toolUse", "stop", "length", "error", "aborted"]) },
					),
				);
				for (const callId of calls) {
					if (next() < 0.85) messages.push(toolResultMessage(callId, text(`result-${callId}`)));
				}
				if (next() < 0.1) messages.push(toolResultMessage(`orphan-${id++}`, text("orphan")));
				break;
			}
			case "reply": {
				const ending = pick(["stop", "pause", "error", "aborted"] as const);
				const reply: Partial<AssistantMessage> =
					ending === "pause"
						? { stopReason: "stop", stopDetails: { type: "pause_turn" } }
						: { stopReason: ending };
				messages.push(assistantMessage([{ type: "text", text: text("answer") }], reply));
				break;
			}
		}
	}
	return messages;
}

function texts(blocks: readonly ContentBlock[]): string[] {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : []));
}

it("keeps every user and developer message and complete tool groups in each bounded replay, or rejects it", () => {
	let bounded = 0;
	let rejected = 0;
	for (let seed = 1; seed <= 5_000; seed++) {
		const messages = generate(seed);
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
		// A replay that fits is sent unchanged; bounding must not create new orphans.
		if (!sent.some(value => value.startsWith("<omitted-history"))) continue;
		bounded++;

		let split = messages.length;
		while (split > 0 && (messages[split - 1]!.role === "user" || messages[split - 1]!.role === "developer")) split--;
		for (const [index, message] of messages.entries()) {
			// Background job results before the new input are context, like tool results; every other input is required.
			const jobResult = message.role === "developer" && message.jobResult === true && index < split;
			if ((message.role === "user" || message.role === "developer") && !jobResult) {
				expect(sent, `seed ${seed} input ${index}`).toContain(message.content as string);
			}
		}
		const last = messages.at(-1);
		if ((last?.role === "user" || last?.role === "developer") && typeof last.content === "string") {
			expect(sent.at(-1), `seed ${seed} last`).toBe(last.content);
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
