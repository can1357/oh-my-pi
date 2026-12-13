import { expect, it } from "bun:test";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { Message } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

const LIMIT = 150_000;

// Only the final read varies between guaranteed fit and guaranteed overflow. Optional history never decides the verdict.
function scenario(seed: number) {
	let state = seed;
	const draw = (max: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * max);
	};
	const required: string[] = [];
	const groups: { ids: string[]; results: string[] }[] = [];
	const messages: Message[] = [];
	const add = (text: string) => {
		required.push(text);
		return text;
	};
	const input = (content: string) => ({ role: "user" as const, content: add(content), timestamp: 0 });
	const task = input(`task-${seed}`);
	messages.push(draw(2) ? task : { ...task, attribution: "agent", historyRewriteAt: 1 });
	messages.push(
		assistantMessage([{ type: "toolCall", name: "read", id: "old", arguments: {} }]),
		toolResultMessage("old", "obsolete".padEnd(LIMIT, "a")),
		assistantMessage([{ type: "text", text: add(`proposal-${seed}`) }], { stopReason: "stop" }),
	);
	const steps = 2 + draw(5);
	for (let step = 0; step < steps; step++) {
		const key = `${seed}-${step}`;
		if (draw(3) === 0) messages.push({ ...input(`steer-${key}`), steering: true });
		if (draw(3) === 0)
			messages.push({ role: "developer", content: add(`constraint-${key}`), attribution: "agent", timestamp: 0 });
		if (draw(2))
			messages.push({ role: "developer", content: `job-${key}`.padEnd(5_000, "n"), jobResult: true, timestamp: 0 });
		const ask = draw(5) === 0;
		const ids = Array.from({ length: ask ? 1 : 1 + draw(3) }, (_, i) => `call-${key}-${i}`);
		const pending = !ask && draw(3) === 0 ? [`unanswered-${key}`] : [];
		const name = ask ? "ask" : "read";
		const results = ids.map(id => (ask ? add(`choice-${id}`) : `output-${id}`.padEnd(2_000 + draw(55_000), "x")));
		messages.push(
			assistantMessage(
				[
					{ type: "text", text: add(`progress-${key}`) },
					...[...ids, ...pending].map(id => ({ type: "toolCall" as const, id, name, arguments: {} })),
				],
				{
					stopReason: ask ? "toolUse" : (["stop", "length", "error", "aborted", "toolUse"] as const)[draw(5)],
				},
			),
		);
		for (let i = ids.length - 1; i >= 0; i--)
			messages.push(toolResultMessage(ids[i]!, results[i]!, { toolName: name }));
		groups.push({ ids, results });
	}
	const overflow = seed % 5 === 0;
	if (overflow || draw(2)) {
		messages.push(assistantMessage([{ type: "toolCall", id: "last", name: "read", arguments: {} }]));
		messages.push(toolResultMessage("last", add("final result".padEnd(overflow ? LIMIT : 35_000, "z"))));
	} else {
		messages.push(
			assistantMessage([
				{ type: "text", text: add("Checking the build.") },
				{ type: "toolCall", id: "pending", name: "read", arguments: {} },
			]),
		);
	}
	const last = `question-${seed}`;
	if (draw(2)) messages.push(input(last));
	else messages.push({ role: "developer", content: add(last), synthetic: true, timestamp: 0 });
	return { messages, required, groups, last, overflow };
}

it("sends 4,000 recoverable transcripts intact where required and refuses the 1,000 oversized continuations", () => {
	for (let seed = 1; seed <= 5_000; seed++) {
		const { messages, required, groups, overflow, last } = scenario(seed);
		if (overflow) {
			expect(() => replayPrompt(messages), `seed ${seed}`).toThrow(/required context.*prompt was not sent/);
			continue;
		}
		const sent = replayPrompt(messages).flatMap(b => (b.type === "text" ? [b.text] : []));
		const size = sent.reduce((sum, s) => sum + Buffer.byteLength(s) + 2, 0);
		expect(size, `seed ${seed}`).toBeLessThanOrEqual(LIMIT);
		expect(sent.at(-1), `seed ${seed}`).toBe(last);
		const calls = new Set(sent.flatMap(s => s.match(/^<tool_call id="([^"]+)"/)?.slice(1) ?? []));
		expect(
			[...calls].some(id => id.startsWith("unanswered-")),
			`seed ${seed} leaked a pending call`,
		).toBe(false);
		for (const text of required) expect(sent.includes(text), `seed ${seed} missing ${text.slice(0, 30)}`).toBe(true);
		for (const { ids, results } of groups) {
			const included = calls.has(ids[0]!);
			for (const id of ids) expect(calls.has(id), `seed ${seed} call ${id}`).toBe(included);
			for (const text of results) expect(sent.includes(text), `seed ${seed} ${text.slice(0, 30)}`).toBe(included);
		}
	}
});
