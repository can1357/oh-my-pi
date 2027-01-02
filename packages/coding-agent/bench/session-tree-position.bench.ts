/** Run: bun packages/coding-agent/bench/session-tree-position.bench.ts */
import { SessionManager } from "../src/session/session-manager";

const depth = 10_000;
const batch = 100;

function measure(forked: boolean, mixed: boolean): void {
	const session = SessionManager.inMemory();
	if (forked) {
		session.appendMessage({ role: "user", content: "other root", timestamp: 0 });
		session.resetLeaf();
	}
	session.appendMessage({ role: "user", content: "active root", timestamp: 0 });
	for (let i = 1; i < depth; i++) session.appendCustomEntry("step");
	const initial = session.getTreePosition();
	if (forked ? initial?.branch?.index !== 2 : initial !== undefined) throw new Error("Unexpected starting position");

	const samples: number[] = [];
	for (let round = 0; round < 6; round++) {
		const start = Bun.nanoseconds();
		for (let i = 0; i < batch; i++) {
			const n = round * batch + i;
			if (mixed && i % 10 === 0) {
				session.appendMessage({ role: "user", content: "next", timestamp: n });
			} else {
				session.appendMessage({
					role: "toolResult",
					toolCallId: `call-${n}`,
					toolName: "read",
					content: [{ type: "text", text: "result" }],
					isError: false,
					timestamp: n,
				});
			}
			if (session.getTreePosition() !== initial) throw new Error("Position changed on extension");
		}
		const elapsed = Bun.nanoseconds() - start;
		if (round > 0) samples.push(elapsed / batch / 1000);
	}
	const median = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
	const label = `${forked ? "forked" : "linear"}, ${mixed ? "10% user" : "tool results"}`;
	console.log(`${label}, depth ${depth}: ${median.toFixed(2)} us per append + getTreePosition (median)`);
}

measure(false, false);
measure(true, true);
