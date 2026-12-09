/**
 * Regression: a steering message can be handed to a turn whose model call aborts
 * before producing output (e.g. the turn is superseded while a foreground tool is
 * backgrounded on "incoming message"). The user's question then has no answer, and
 * the interrupt latch (`autoResumeSuppressed && !turnSettledSinceUserInterrupt`)
 * folds the next background job result into context without a turn. Nothing wakes
 * the session: it stays silent until the user prompts again (observed as a 17-minute
 * stall on 2026-12-09, omp 19.4.9).
 *
 * Contract: when the tail is an unanswered steering message, a background delivery
 * starts a turn so the user is answered. A plain interrupted turn (no steering)
 * still folds its job results, preserving the stop semantics of an Esc.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
	AsyncJobManager.resetForTests();
});

/** Set up a session with an interrupted turn and an idle, latched background job. */
async function setup(options: { steer: boolean }) {
	const manager = new AsyncJobManager({});
	AsyncJobManager.setInstance(manager);
	const started = Promise.withResolvers<void>();
	const secondTurn = Promise.withResolvers<void>();
	const { session, mock } = createTestSession({
		responses: [
			() => {
				started.resolve();
				return { content: ["working"], delayMs: 30_000 };
			},
			() => {
				secondTurn.resolve();
				return { content: ["steer answer"], delayMs: 30_000 };
			},
			{ content: ["delivery answer"] },
		],
		agent: { convertToLlm },
		config: { agentId: "main", asyncJobManager: manager },
	});
	const first = session.prompt("first task");
	await started.promise;
	if (options.steer) await session.prompt("are you stuck?", { streamingBehavior: "steer" });

	// The first interrupt hands the steering message to a new turn.
	await session.abort({
		reason: USER_INTERRUPT_LABEL,
		deliverQueuedMessages: true,
		detachTools: true,
	});
	await first.catch(() => {});
	if (options.steer) await secondTurn.promise;

	// That turn's model call is cut short without output (the incident's empty abort).
	await session.abort({ reason: USER_INTERRUPT_LABEL });
	await session.waitForIdle();
	return { session, mock, manager };
}

async function settleChunkJob() {
	const manager = AsyncJobManager.instance()!;
	manager.register("bash", "chunk read", async () => "job finished: CHUNK OK", {
		id: "chunk-read",
		ownerId: "main",
	});
	await manager.waitForOwnerJobs("main");
	await manager.drainDeliveries({ filter: { ownerId: "main" } });
}

const sawResult = (mock: MockModel, from: number): boolean =>
	mock.calls.slice(from).some(call => JSON.stringify(call.context.messages).includes("CHUNK OK"));

describe("unanswered steering and the post-interrupt fold", () => {
	it("wakes a turn for the job result when the aborted turn owed the user an answer", async () => {
		const { session, mock } = await setup({ steer: true });
		const before = mock.calls.length;
		expect(before).toBe(2);

		const settled = Promise.withResolvers<void>();
		const off = session.subscribe(event => {
			if (event.type === "agent_end") settled.resolve();
		});
		await settleChunkJob();
		await Promise.race([settled.promise, session.waitForIdle()]);
		off();
		await session.waitForIdle();

		expect(mock.calls.length).toBeGreaterThan(before);
		expect(sawResult(mock, before)).toBe(true);
		const asyncCards = session.messages.filter(
			message => message.role === "custom" && message.customType === "async-result",
		);
		expect(asyncCards.length).toBe(1);
	});

	it("still folds the job result after a plain interrupt with no steering", async () => {
		const { session, mock } = await setup({ steer: false });
		const before = mock.calls.length;
		expect(before).toBe(1);

		const folded = Promise.withResolvers<void>();
		const off = session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === "async-result"
			) {
				folded.resolve();
			}
		});
		await settleChunkJob();
		await Promise.race([folded.promise, session.waitForIdle()]);
		off();
		await session.waitForIdle();

		expect(mock.calls.length).toBe(before);
		expect(sawResult(mock, before)).toBe(false);
		const asyncCards = session.messages.filter(
			message => message.role === "custom" && message.customType === "async-result",
		);
		expect(asyncCards.length).toBe(1);
	});
});
