import { afterEach, describe, expect, it, vi } from "bun:test";
import type {
	BankProfileResponse,
	CreateBankOptions,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

import { hindsightConfig } from "./helpers/Ucodingagen27";

/** Retain stub whose calls block until the test releases them, tracking overlap. */
class GatedHindsightApi extends HindsightApi {
	calls: { transcript: string; options?: RetainOptions }[] = [];
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	blocking = false;

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async retain(_bankId: string, transcript: string, options?: RetainOptions): Promise<RetainResponse> {
		this.calls.push({ transcript, options });
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (this.blocking) {
				const gate = Promise.withResolvers<void>();
				this.#gates.push(gate);
				await gate.promise;
			}
			return {};
		} finally {
			this.inFlight--;
		}
	}

	release(): void {
		for (const gate of this.#gates.splice(0)) gate.resolve();
	}
}

/** `priorTurns`: turns the transcript holds before the state starts tracking (a resumed session). */
function makeHarness(overrides: Partial<HindsightConfig> = {}, aliasOf?: HindsightSessionState, priorTurns = 0) {
	const entries: { id: string }[] = [];
	/** Appends `entry` under a fresh id, as the session manager does. */
	const append = (entry: object): string => {
		const id = `entry-${entries.length + 1}`;
		entries.push({ ...entry, id });
		return id;
	};
	let turn = 0;
	const addTurn = () => {
		turn++;
		append({ type: "message", message: { role: "user", content: `question ${turn}` } });
		append({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: `answer ${turn}` }] },
		});
	};
	for (let i = 0; i < priorTurns; i++) addTurn();
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	let owner: HindsightSessionState | undefined;
	const session = {
		sessionManager: {
			getEntries: () => entries,
			getEntry: (id: string) => entries.find(entry => entry.id === id),
			appendCustomEntry: (customType: string, data?: unknown) => append({ type: "custom", customType, data }),
			flush: async () => {},
		},
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getHindsightSessionState: () => owner,
		emitNotice: () => {},
	} as object as AgentSession;
	const client = new GatedHindsightApi();
	const state = new HindsightSessionState({
		sessionId: "sess",
		client,
		bankId: "bank",
		config: hindsightConfig({ bankId: null, scoping: "global", ...overrides }),
		aliasOf,
		session,
		banksSet: new Set<string>(),
	});
	owner = state;
	const flush = vi.spyOn(state.retainQueue, "flush").mockResolvedValue();
	state.attachSessionListeners();
	return {
		client,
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

/**
 * Listeners fire retains without exposing a promise; one macrotask turn drains every
 * microtask they chain (the stub resolves immediately unless gated), so this waits on
 * no wall-clock duration.
 */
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
		expect(h.client.calls).toHaveLength(0);
		expect(h.flush).not.toHaveBeenCalled();

		h.emit(yieldedPause);
		await settle();
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
		expect(h.flush).toHaveBeenCalledTimes(1);

		h.emit(agentEnd);
		await settle();
		expect(h.client.calls).toHaveLength(1);
	});

	it("coalesces triggers during an in-flight retain into one follow-up carrying the latest turn", async () => {
		const h = makeHarness();
		h.client.blocking = true;
		h.addTurn();
		h.emit(yieldedPause);
		await settle();

		h.addTurn();
		h.emit(yieldedPause);
		h.addTurn();
		h.emit(yieldedPause);
		h.emit(agentEnd);
		await settle();

		h.client.blocking = false;
		h.client.release();
		await settle();

		expect(h.client.maxInFlight).toBe(1);
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 3");
	});

	it("serializes /memory enqueue behind an in-flight auto-retain and resends the full transcript", async () => {
		const h = makeHarness();
		h.client.blocking = true;
		h.addTurn();
		h.emit(yieldedPause);
		await settle();

		const forced = h.state.forceRetainCurrentSession();
		await settle();
		expect(h.client.calls).toHaveLength(1);

		h.client.blocking = false;
		h.client.release();
		await forced;

		expect(h.client.maxInFlight).toBe(1);
		expect(h.client.calls).toHaveLength(2);
		// No new messages since the auto-retain: the forced run still rebuilds from scratch.
		expect(h.client.calls[1].transcript).toBe(h.client.calls[0].transcript);
		expect(h.state.lastRetainedTurn).toBe(1);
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
		expect(h.client.calls).toHaveLength(0);

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
		expect(h.client.calls[0].transcript).toContain("question 2");
		expect(h.client.calls[0].options?.documentId).toBe("sess");
		expect(h.state.lastRetainedTurn).toBe(2);

		// Nothing new since: a second request sends nothing.
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(1);
	});

	it("still retains after the session detached and disposed the state", async () => {
		// With N = 1 an attached listener would retain on agent_end; detached, only the final request does.
		const h = makeHarness({ retainEveryNTurns: 1 });
		h.addTurn();
		h.detach();
		h.emit(agentEnd);
		await settle();
		expect(h.client.calls).toHaveLength(0);

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
	});

	it("retains the turns after the last auto-retain into the same document", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		for (let i = 0; i < 4; i++) {
			h.addTurn();
			h.emit(agentEnd);
			await settle();
		}
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).not.toContain("question 4");

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 1");
		expect(h.client.calls[1].transcript).toContain("question 4");
		expect(h.client.calls[1].options?.documentId).toBe("sess");
		expect(h.state.lastRetainedTurn).toBe(4);
	});

	it("waits for an in-flight auto-retain and then sends the turns it missed", async () => {
		const h = makeHarness({ retainEveryNTurns: 1 });
		h.client.blocking = true;
		h.addTurn();
		h.emit(agentEnd);
		await settle();
		h.addTurn();

		const remaining = h.state.retainRemainingTurns();
		await settle();
		expect(h.client.calls).toHaveLength(1);

		h.client.blocking = false;
		h.client.release();
		await remaining;

		expect(h.client.maxInFlight).toBe(1);
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 2");
	});

	it("does nothing with autoRetain off", async () => {
		const h = makeHarness({ retainEveryNTurns: 3, autoRetain: false });
		h.addTurn();
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(0);
	});

	it("does nothing for a subagent alias", async () => {
		const parent = makeHarness({ retainEveryNTurns: 3 });
		const h = makeHarness({ retainEveryNTurns: 3 }, parent.state);
		h.addTurn();
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(0);
	});

	it("in last-turn mode sends only the turns after the last auto-retain, plus the overlap", async () => {
		const h = makeHarness({ retainMode: "last-turn", retainEveryNTurns: 3, retainOverlapTurns: 0 });
		for (let i = 0; i < 4; i++) {
			h.addTurn();
			h.emit(agentEnd);
			await settle();
		}
		expect(h.client.calls).toHaveLength(1);

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 4");
		expect(h.client.calls[1].transcript).not.toContain("question 3");
	});

	it("does not resend a resumed transcript that gained no turns", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 }, undefined, 2);
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(0);

		// One new turn: the whole transcript goes, since the earlier turns may never have.
		h.addTurn();
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
		expect(h.client.calls[0].transcript).toContain("question 3");
	});

	it("drops a final retain whose signal aborted while it waited", async () => {
		const h = makeHarness({ retainEveryNTurns: 1 });
		h.client.blocking = true;
		h.addTurn();
		h.emit(agentEnd);
		await settle();
		h.addTurn();

		const cancel = new AbortController();
		const remaining = h.state.retainRemainingTurns(cancel.signal);
		cancel.abort();
		h.client.blocking = false;
		h.client.release();
		await remaining;

		expect(h.client.calls).toHaveLength(1);
		expect(h.state.lastRetainedTurn).toBe(1);
	});
});
