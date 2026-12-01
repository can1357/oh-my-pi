import { afterEach, describe, expect, it } from "bun:test";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { aggregateVibeWorkerTokensPerSecond, VibeSessionRegistry } from "../../src/vibe/runtime";

const OWNER = "test-owner";

function registerWorker(id: string, state: "running" | "idle" | "detached", ownerId = OWNER) {
	VibeSessionRegistry.global().registerRecordForTests({ id, ownerId });
	if (state === "detached") return;
	const session = {
		isStreaming: state === "running",
		messages: [{ role: "assistant", timestamp: 1000, duration: 500, usage: { output: 50 } }],
	} as unknown as AgentSession;
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, status: "running" });
}

describe("aggregateVibeWorkerTokensPerSecond", () => {
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
	});

	it("sums the live rates but ignores idle, detached, and other owners' workers", () => {
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBeNull();
		registerWorker("idle", "idle");
		registerWorker("detached", "detached");
		registerWorker("unrelated", "running", "other-owner");
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBeNull();

		registerWorker("first", "running");
		registerWorker("second", "running");
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBe(200);
	});
});
