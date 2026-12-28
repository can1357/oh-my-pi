import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// LithosAI's body for an account with no credit left: a 402 `insufficient_quota` the
// QUOTA_EXHAUSTED heuristic would otherwise sleep 30 minutes on.
const OUT_OF_CREDIT =
	"402 the organization is out of credit, add more to continue (type=insufficient_quota param=insufficient_quota)";
// OpenRouter's 402 when the account's own in-flight requests reserved the balance; it clears as they settle.
const IN_FLIGHT_RESERVATION =
	"402 This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits. retry-after-ms=120000";

const h = useSessionHarness({});
beforeEach(() => vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined));
afterEach(() => vi.restoreAllMocks());

/** First request fails with `failure`, later ones answer; `retry.maxDelayMs` sits at the ceiling a user raises for long quota windows. */
function setup(failure: string, provider = "anthropic", modelId = "claude-sonnet-4-5") {
	h.auth.keys.setRuntime(provider, `${provider}-test-key`);
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const { session, mock } = h.create({
		model: getBundledModel(provider, modelId)!,
		mock: { responses: [{ throw: failure }, { content: ["answered after top-up"], stopReason: "stop" }] },
		settings: {
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 1_800_000,
			"retry.maxRetries": 2,
		},
		defaultRole: true,
		sessionManager,
	});
	const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
	const retryDelays: number[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_end") retryEnds.push(event);
		if (event.type === "auto_retry_start") retryDelays.push(event.delayMs);
	});
	return { session, sessionManager, mock, retryEnds, retryDelays };
}

it("surfaces an out-of-credit balance instead of sleeping the quota heuristic", async () => {
	const { session, sessionManager, mock, retryEnds } = setup(OUT_OF_CREDIT);

	// No `scheduler.wait` mock on purpose: the regression was a real sleep, so it must time out, not pass.
	await session.prompt("hello");
	await session.waitForIdle();

	expect(mock.calls).toHaveLength(1);
	expect(session.isRetrying).toBe(false);
	// The user acts on the provider's own message, not the cap arithmetic.
	expect(retryEnds).toEqual([expect.objectContaining({ success: false, finalError: OUT_OF_CREDIT })]);
	const assistant = sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
	expect(assistant).toHaveLength(1);
	expect(assistant[0]).toMatchObject({ stopReason: "error" });
	// The user fixed the balance, not an omp attempt: never marked as a recovered retry.
	expect(assistant[0]?.retryRecovery).toBeUndefined();

	// Topped up: the error frame's Retry re-attempts immediately.
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(2);
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "answered after top-up" }],
	});
});

it("waits out an in-flight credit reservation for the provider's retry-after", async () => {
	mockSchedulerWaitWithClock();
	const { session, mock, retryEnds, retryDelays } = setup(IN_FLIGHT_RESERVATION, "openrouter", "z-ai/glm-4.7");

	await session.prompt("hello");
	await session.waitForIdle();

	expect(retryDelays).toEqual([120_000]);
	expect(mock.calls).toHaveLength(2);
	expect(retryEnds).toEqual([expect.objectContaining({ success: true })]);
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});
