/** Run: bun packages/coding-agent/bench/bridge-estimate.bench.ts */
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const authStorage = await AuthStorage.create(":memory:");
const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const manager = SessionManager.inMemory();
const session = new AgentSession({
	agent: new Agent({ initialState: { model, systemPrompt: [], tools: [], messages: [] } }),
	sessionManager: manager,
	settings: Settings.isolated({
		"compaction.enabled": true,
		"compaction.asyncEnabled": true,
		"compaction.midTurnEnabled": true,
		"compaction.methodOrder": ["handoff"],
	}),
	modelRegistry,
});

function measure(label: string, iterations: number, growing = false): void {
	const expected = session.bridgeCompactionEstimate(80_000)?.keptTokens;
	if (expected === undefined) throw new Error("Bridge compaction unavailable");
	const samples: number[] = [];
	for (let trial = 0; trial < 10; trial++) {
		const start = Bun.nanoseconds();
		let sum = 0;
		for (let i = 0; i < iterations; i++) {
			if (growing) manager.appendMessage({ role: "user", content: `follow-up ${i}`, timestamp: i });
			sum += session.bridgeCompactionEstimate(80_000)!.keptTokens;
		}
		const elapsed = Bun.nanoseconds() - start;
		if (sum !== expected * iterations) throw new Error("Inconsistent bridge estimate");
		if (trial > 0) samples.push(elapsed / iterations / 1_000);
	}
	console.log(`${label} (${iterations} estimates): ${samples.sort((a, b) => a - b)[4]!.toFixed(3)} us/op`);
}

function append(count: number): void {
	for (let index = 0; index < count; index++) {
		manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
}

try {
	for (let i = 0; i < 20_000; i++) session.bridgeCompactionEstimate(80_000);
	measure("empty", 10_000);
	append(8);
	measure("8 entries", 10_000);
	append(9_992);
	measure("10,000 entries", 500);
	manager.appendCompaction("summary", undefined, manager.getLeafId()!, 80_000, { tokensAfter: 12_000 });
	append(10_000);
	measure("10,000 entries after compaction", 500);
	measure("append and estimate after compaction", 500, true);
} finally {
	await session.dispose();
	authStorage.close();
}
