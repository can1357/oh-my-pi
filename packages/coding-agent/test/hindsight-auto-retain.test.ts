import { afterEach, describe, expect, it, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { TranscriptRetain } from "@oh-my-pi/pi-coding-agent/hindsight/outbox";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

import { hindsightConfig } from "./helpers/Ucodingagen27";

/** Local outbox publisher whose writes block until released, tracking overlap. */
class GatedPublisher {
	calls: TranscriptRetain[] = [];
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	blocking = false;

	async publish(snapshot: TranscriptRetain): Promise<void> {
		this.calls.push(snapshot);
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (this.blocking) {
				const gate = Promise.withResolvers<void>();
				this.#gates.push(gate);
				await gate.promise;
			}
		} finally {
			this.inFlight--;
		}
	}

	release(): void {
		for (const gate of this.#gates.splice(0)) gate.resolve();
	}
}

function makeHarness(overrides: Partial<HindsightConfig> = {}, aliasOf?: HindsightSessionState) {
	const entries: unknown[] = [];
	let turn = 0;
	const addTurn = () => {
		turn++;
		entries.push({ type: "message", message: { role: "user", content: `question ${turn}` } });
		entries.push({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: `answer ${turn}` }] },
		});
	};
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	let owner: HindsightSessionState | undefined;
	const session = {
		sessionManager: { getEntries: () => entries, appendCustomEntry: () => "" },
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getHindsightSessionState: () => owner,
		emitNotice: () => {},
	} as object as AgentSession;
	const publisher = new GatedPublisher();
	const state = new HindsightSessionState({
		sessionId: "sess",
		client: new HindsightApi({ baseUrl: "http://localhost" }),
		bankId: "bank",
		config: hindsightConfig({ bankId: null, scoping: "global", ...overrides }),
		aliasOf,
		session,
		banksSet: new Set<string>(),
	});
	owner = state;
	vi.spyOn(state.retainQueue, "enqueueTranscript").mockImplementation(snapshot => publisher.publish(snapshot));
	const flush = vi.spyOn(state.retainQueue, "flush").mockResolvedValue();
	state.attachSessionListeners();
	return {
		publisher,
		state,
		flush,
		addTurn,
		/** What `AgentSession` dispose does before the run drains and it asks for the final retain. */
		detach() {
			owner = undefined;
			state.dispose();
		},
		emit(event: AgentSessionEvent) {
			for (const listener of listeners) listener(event);
		},
	};
}

const yieldedPause: AgentSessionEvent = { type: "agent_pause", messages: [], yielded: true, awaiting: true };
const agentEnd: AgentSessionEvent = { type: "agent_end", messages: [] };

// Listener publication is fire-and-forget; the gated publisher never waits on disk or a server.
const settle = () => Bun.sleep(0);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Hindsight auto-retain triggers", () => {
	it("retains only the yielded pause and skips agent_end without new turns", async () => {
		const h = makeHarness();
		h.addTurn();
		h.emit({ type: "agent_pause", messages: [], yielded: false, awaiting: false });
		await settle();
		expect(h.publisher.calls).toHaveLength(0);
		expect(h.flush).not.toHaveBeenCalled();

		h.emit(yieldedPause);
		await settle();
		expect(h.publisher.calls).toHaveLength(1);
		expect(h.publisher.calls[0].content).toContain("question 1");

		h.emit(agentEnd);
		await settle();
		expect(h.publisher.calls).toHaveLength(1);
	});

	it("coalesces triggers during an in-flight retain into one follow-up carrying the latest turn", async () => {
		const h = makeHarness();
		h.publisher.blocking = true;
		h.addTurn();
		h.emit(yieldedPause);
		await settle();

		h.addTurn();
		h.emit(yieldedPause);
		h.addTurn();
		h.emit(yieldedPause);
		h.emit(agentEnd);
		await settle();

		h.publisher.blocking = false;
		h.publisher.release();
		await settle();

		expect(h.publisher.maxInFlight).toBe(1);
		expect(h.publisher.calls).toHaveLength(2);
		expect(h.publisher.calls[1].content).toContain("question 3");
	});

	it("serializes /memory enqueue behind an in-flight auto-retain and resends the full transcript", async () => {
		const h = makeHarness();
		h.publisher.blocking = true;
		h.addTurn();
		h.emit(yieldedPause);
		await settle();

		const forced = h.state.forceRetainCurrentSession();
		await settle();
		expect(h.publisher.calls).toHaveLength(1);

		h.publisher.blocking = false;
		h.publisher.release();
		await forced;

		expect(h.publisher.maxInFlight).toBe(1);
		expect(h.publisher.calls.map(call => call.content)).toEqual([
			expect.stringContaining("question 1"),
			expect.stringContaining("question 1"),
		]);
	});
});

describe("Hindsight retain at session end", () => {
	it("retains a session shorter than retainEveryNTurns, once", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		h.addTurn();
		h.emit(agentEnd);
		h.addTurn();
		h.emit(agentEnd);
		await settle();
		expect(h.publisher.calls).toHaveLength(0);

		await h.state.retainRemainingTurns();
		expect(h.publisher.calls).toHaveLength(1);
		expect(h.publisher.calls[0]).toMatchObject({
			content: expect.stringMatching(/question 1[\s\S]*question 2/),
			documentId: "sess",
		});

		// Nothing new since: a second request sends nothing.
		await h.state.retainRemainingTurns();
		expect(h.publisher.calls).toHaveLength(1);
	});

	it("still retains after the session detached and disposed the state", async () => {
		// With N = 1 an attached listener would retain on agent_end; detached, only the final request does.
		const h = makeHarness({ retainEveryNTurns: 1 });
		h.addTurn();
		h.detach();
		h.emit(agentEnd);
		await settle();
		expect(h.publisher.calls).toHaveLength(0);

		await h.state.retainRemainingTurns();
		expect(h.publisher.calls[0]?.content).toContain("question 1");
	});

	it("retains the turns after the last auto-retain into the same document", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		for (let i = 0; i < 4; i++) {
			h.addTurn();
			h.emit(agentEnd);
			await settle();
		}
		expect(h.publisher.calls[0]?.content).not.toContain("question 4");

		await h.state.retainRemainingTurns();
		expect(h.publisher.calls).toHaveLength(2);
		expect(h.publisher.calls[1]).toMatchObject({
			content: expect.stringMatching(/question 1[\s\S]*question 4/),
			documentId: "sess",
		});
	});

	it("waits for an in-flight auto-retain and then sends the turns it missed", async () => {
		const h = makeHarness({ retainEveryNTurns: 1 });
		h.publisher.blocking = true;
		h.addTurn();
		h.emit(agentEnd);
		await settle();
		h.addTurn();

		const remaining = h.state.retainRemainingTurns();
		await settle();
		expect(h.publisher.calls).toHaveLength(1);

		h.publisher.blocking = false;
		h.publisher.release();
		await remaining;

		expect(h.publisher.maxInFlight).toBe(1);
		expect(h.publisher.calls).toHaveLength(2);
		expect(h.publisher.calls[1].content).toContain("question 2");
	});

	it("does nothing with autoRetain off", async () => {
		const h = makeHarness({ retainEveryNTurns: 3, autoRetain: false });
		h.addTurn();
		await h.state.retainRemainingTurns();
		expect(h.publisher.calls).toHaveLength(0);
	});

	it("does nothing for a subagent alias", async () => {
		const parent = makeHarness({ retainEveryNTurns: 3 });
		const h = makeHarness({ retainEveryNTurns: 3 }, parent.state);
		h.addTurn();
		await h.state.retainRemainingTurns();
		expect(h.publisher.calls).toHaveLength(0);
	});

	it("in last-turn mode sends only the turns after the last auto-retain, plus the overlap", async () => {
		const h = makeHarness({ retainMode: "last-turn", retainEveryNTurns: 3, retainOverlapTurns: 0 });
		for (let i = 0; i < 4; i++) {
			h.addTurn();
			h.emit(agentEnd);
			await settle();
		}
		expect(h.publisher.calls).toHaveLength(1);

		await h.state.retainRemainingTurns();
		expect(h.publisher.calls).toHaveLength(2);
		expect(h.publisher.calls[1].content).toContain("question 4");
		expect(h.publisher.calls[1].content).not.toContain("question 3");
	});
});
