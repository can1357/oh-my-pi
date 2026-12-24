import { Database } from "bun:sqlite";
import { afterEach, expect, it, vi } from "bun:test";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const FLUSH_DELAY_MS = 60_000;
const SAMPLE = { outputTokens: 600, durationMs: 3000 };

afterEach(() => {
	vi.useRealTimers();
	AgentStorage.close();
});

it("keeps the event loop running while another process holds the databases during a model speed flush", async () => {
	await using dir = await TempDir.create("omp-model-perf-loop-");
	const open = () => AgentStorage.open(dir.join("agent.db"));
	// Closing stores the first sample, so both databases exist before they are locked.
	void (await open()).recordModelPerf("openai/gpt-5", SAMPLE);
	AgentStorage.close();
	const storage = await open();
	using agentDb = new Database(dir.join("agent.db"));
	using perfDb = new Database(dir.join("model-perf.db"));
	agentDb.run("BEGIN IMMEDIATE");
	perfDb.run("BEGIN IMMEDIATE");

	// Read before the fake timers, which also replace this clock.
	const startedAt = Bun.nanoseconds();
	vi.useFakeTimers();
	const stored = storage.recordModelPerf("openai/gpt-5", SAMPLE);
	vi.advanceTimersByTime(FLUSH_DELAY_MS);
	vi.useRealTimers();
	// A real timer: whether the platform's event loop still turns is what this test measures.
	await Bun.sleep(1);
	const blockedMs = (Bun.nanoseconds() - startedAt) / 1e6;
	agentDb.run("COMMIT");
	perfDb.run("COMMIT");

	// A write on this thread waits out the 1000 ms busy timeout before the timer above can fire.
	expect(blockedMs).toBeLessThan(500);
	await stored;
	AgentStorage.close();
	expect((await open()).getModelPerf().get("openai/gpt-5")?.samples).toBe(2);
	AgentStorage.close();
});
