import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { makeAssistantMessage } from "../test/session-manager/helpers";

// Per-turn latency with a large retired history. The context a model reads is small
// and identical in both variants; what differs is whether the history behind the
// compaction lives in the heap or in the cold store.
//
// bun packages/coding-agent/bench/cold-history-turn.bench.ts <directory> <MiB> <leaf KiB> [repeats]
const [directory, sizeArg, leafArg = "2", repeatArg = "5"] = process.argv.slice(2);
if (!directory) throw new Error("Expected directory, MiB, leaf KiB");
const mib = Number(sizeArg);
const leafBytes = Number(leafArg) * 1024;
const count = Math.ceil((mib * 1024 * 1024) / leafBytes);
const repeats = Number(repeatArg);
fs.mkdirSync(directory, { recursive: true });
function content(index: number): string {
	const prefix = `message ${index}: `;
	return Buffer.from(
		(prefix + "ordinary history text ".repeat(Math.ceil(leafBytes / 22))).slice(0, leafBytes),
	).toString();
}
function median(samples: number[]): number {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
function report(label: string, samples: number[], peakRssBytes?: number): void {
	console.log(
		JSON.stringify({
			label,
			medianMs: Number(median(samples).toFixed(3)),
			peakRssMiB: peakRssBytes === undefined ? undefined : Number((peakRssBytes / 1048576).toFixed(1)),
			samples,
		}),
	);
}
// Peak resident memory while a phase runs: the transient cost a median time hides.
function watchPeakRss(): () => number {
	let peak = process.memoryUsage.rss();
	const timer = setInterval(() => {
		peak = Math.max(peak, process.memoryUsage.rss());
	}, 2);
	return () => {
		clearInterval(timer);
		return peak;
	};
}

await Settings.init({ inMemory: true, cwd: directory });
const settings = Settings.isolated();
const auth = await AuthStorage.create(path.join(directory, "auth.db"));
const registry = new ModelRegistry(auth, path.join(directory, "models.yml"));
const model = registry.find("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Missing fixture model");
const manager = SessionManager.create(directory, directory);
const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry: registry });
manager.appendModelChange("anthropic/claude-sonnet-4-5");
manager.appendThinkingLevelChange("high");
let kept = "";
for (let i = 0; i < count; i++) {
	const message: AgentMessage = { role: "user", content: content(i), timestamp: i };
	agent.appendMessage(message);
	kept = manager.appendMessage(message);
}
kept = manager.appendMessage({ role: "user", content: "active tail", timestamp: count });
manager.appendMessage(makeAssistantMessage());
manager.appendCompaction("small summary", undefined, kept, 1000);
await manager.flush();
agent.replaceMessages(session.buildDisplaySessionContext().messages);
if (agent.state.messages.length !== 3) throw new Error(`Bad active context: ${agent.state.messages.length}`);

// The model's request for this turn: the display context plus the user's new message.
const turn: AgentMessage[] = [
	...agent.state.messages,
	{ role: "user", content: "next question", timestamp: count + 1 },
];
// Median time and peak resident memory of a phase over `repeats` rounds. Each
// round starts from a collected heap, so the peak is what the phase itself
// adds rather than what earlier phases left behind.
async function measure(label: string, step: (round: number) => void | Promise<void>): Promise<void> {
	const samples: number[] = [];
	let peak = 0;
	for (let round = 0; round < repeats; round++) {
		Bun.gc(true);
		const stop = watchPeakRss();
		const start = performance.now();
		await step(round);
		samples.push(performance.now() - start);
		peak = Math.max(peak, stop());
	}
	report(label, samples, peak);
}

await measure("model-context-replace", () => {
	agent.replaceMessages(session.buildDisplaySessionContext().messages);
});
await measure("model-context-build", () => {
	session.buildDisplaySessionContext();
});
// One provider request's payload: what the converter reads, not what the store holds.
await measure("provider-payload", () => {
	JSON.stringify(turn);
});
await measure("append-and-flush", async round => {
	manager.appendMessage({ role: "user", content: `follow up ${round}`, timestamp: count + 2 + round });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
});
// What a full rewrite has to serialize: every entry, wherever it is stored.
await measure("serialize-all", () => {
	let bytes = 0;
	for (const entry of manager.getEntries()) bytes += JSON.stringify(entry).length;
	if (bytes === 0) throw new Error("Nothing serialized");
});
await measure("full-rewrite", () => manager.rewriteEntries());
// A display transcript reads the retired history on purpose.
await measure("collapsed-transcript", () => {
	session.buildTranscriptSessionContext({ collapseCompactedHistory: true });
});
await measure("full-transcript", () => {
	session.buildTranscriptSessionContext({ collapseCompactedHistory: false });
});

console.log(JSON.stringify({ entries: manager.getEntries().length, activeMessages: agent.state.messages.length }));
await session.dispose();
auth.close();
