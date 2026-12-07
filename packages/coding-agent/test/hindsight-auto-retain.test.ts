import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

import { hindsightConfig } from "./helpers/Ucodingagen27";

let temp: TempDir;
const states: HindsightSessionState[] = [];

/** Retain stub whose calls block until the test releases them, tracking overlap. */
class GatedHindsightApi extends HindsightApi {
	calls: { transcript: string; options?: RetainOptions }[] = [];
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	#started = Promise.withResolvers<void>();
	get started(): Promise<void> {
		return this.#started.promise;
	}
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
				this.#started.resolve();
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

function makeHarness(
	overrides: Partial<HindsightConfig> = {},
	aliasOf?: HindsightSessionState,
	manager = SessionManager.inMemory(temp.path()),
) {
	let turn = 0;
	const addTurn = () => manager.appendMessage({ role: "user", content: `question ${++turn}`, timestamp: Date.now() });
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	let owner: HindsightSessionState | undefined;
	const session = {
		sessionManager: manager,
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getHindsightSessionState: () => owner,
		emitNotice: () => {},
	} as object as AgentSession;
	const client = new GatedHindsightApi();
	const state = new HindsightSessionState({
		agentDir: temp.path(),
		sessionId: manager.getSessionId(),
		client,
		bankId: "bank",
		config: hindsightConfig({ bankId: null, scoping: "global", ...overrides }),
		aliasOf,
		session,
		banksSet: new Set<string>(),
	});
	owner = state;
	states.push(state);
	const settled: PromiseWithResolvers<void>[] = [];
	const flush = vi.spyOn(state, "flushRetainQueue").mockImplementation(async () => {
		try {
			await state.retainQueue.flush();
		} finally {
			settled.shift()?.resolve();
		}
	});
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
			const waiter =
				owner && (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded))
					? Promise.withResolvers<void>()
					: undefined;
			if (waiter) settled.push(waiter);
			for (const listener of listeners) listener(event);
			return waiter?.promise ?? Promise.resolve();
		},
	};
}

const yieldedPause: AgentSessionEvent = { type: "agent_pause", messages: [], yielded: true, awaiting: true };
const agentEnd: AgentSessionEvent = { type: "agent_end", messages: [] };

beforeEach(() => {
	temp = TempDir.createSync("@hindsight-auto-retain-");
});

afterEach(async () => {
	for (const state of states.splice(0)) state.dispose();
	vi.restoreAllMocks();
	await temp.remove();
});

describe("Hindsight auto-retain triggers", () => {
	it("retains only the yielded pause and skips agent_end without new turns", async () => {
		const h = makeHarness();
		h.addTurn();
		await h.emit({ type: "agent_pause", messages: [], yielded: false, awaiting: false });
		expect(h.client.calls).toHaveLength(0);
		expect(h.flush).not.toHaveBeenCalled();

		await h.emit(yieldedPause);
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
		expect(h.flush).toHaveBeenCalledTimes(1);

		await h.emit(agentEnd);
		expect(h.client.calls).toHaveLength(1);
	});

	it("sends only the latest queued snapshot after a blocked full-session retain", async () => {
		const h = makeHarness();
		h.client.blocking = true;
		h.addTurn();
		const first = h.emit(yieldedPause);
		await h.client.started;

		h.addTurn();
		const second = h.emit(yieldedPause);
		h.addTurn();
		const third = h.emit(yieldedPause);

		h.client.blocking = false;
		h.client.release();
		await Promise.all([first, second, third]);

		expect(h.client.maxInFlight).toBe(1);
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 3");
	});

	it("serializes /memory enqueue behind an in-flight auto-retain and resends the full transcript", async () => {
		const h = makeHarness();
		h.client.blocking = true;
		h.addTurn();
		const initial = h.emit(yieldedPause);
		await h.client.started;

		const forced = h.state.forceRetainCurrentSession();
		expect(h.client.calls).toHaveLength(1);

		h.client.blocking = false;
		h.client.release();
		await forced;
		await initial;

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
		await h.emit(agentEnd);
		h.addTurn();
		await h.emit(agentEnd);
		expect(h.client.calls).toHaveLength(0);

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
		expect(h.client.calls[0].transcript).toContain("question 2");
		expect(h.client.calls[0].options?.documentId).toBe(h.state.sessionId);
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
		await h.emit(agentEnd);
		expect(h.client.calls).toHaveLength(0);

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).toContain("question 1");
	});

	it("retains the turns after the last auto-retain into the same document", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		for (let i = 0; i < 4; i++) {
			h.addTurn();
			await h.emit(agentEnd);
		}
		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].transcript).not.toContain("question 4");

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 1");
		expect(h.client.calls[1].transcript).toContain("question 4");
		expect(h.client.calls[1].options?.documentId).toBe(h.state.sessionId);
		expect(h.state.lastRetainedTurn).toBe(4);
	});

	it("publishes the remainder before an in-flight auto-retain finishes", async () => {
		const h = makeHarness({ retainEveryNTurns: 1 });
		h.client.blocking = true;
		h.addTurn();
		const initial = h.emit(agentEnd);
		await h.client.started;
		h.addTurn();
		const published = Promise.withResolvers<void>();
		const queue = h.state.retainQueue;
		const enqueue = queue.enqueueTranscript.bind(queue);
		vi.spyOn(queue, "enqueueTranscript").mockImplementationOnce(async snapshot => {
			await enqueue(snapshot);
			published.resolve();
		});

		const remaining = h.state.retainRemainingTurns();
		await published.promise;
		expect(h.client.calls).toHaveLength(1);

		h.client.blocking = false;
		h.client.release();
		await remaining;
		await initial;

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
		const h = makeHarness({ retainMode: "last-turn", retainEveryNTurns: 3, retainOverlapTurns: 1 });
		for (let i = 0; i < 4; i++) {
			h.addTurn();
			await h.emit(agentEnd);
		}
		expect(h.client.calls).toHaveLength(1);

		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(2);
		expect(h.client.calls[1].transcript).toContain("question 4");
		expect(h.client.calls[1].transcript).toContain("question 3");
		expect(h.client.calls[1].transcript).not.toContain("question 2");
		expect(h.client.calls[1].options?.documentId).toStartWith(`${h.state.sessionId}-`);
		expect(h.client.calls[1].options?.documentId).not.toBe(h.client.calls[0].options?.documentId);
	});

	it("catches up a short unmarked session without new turns, but does not resend on the next resume", async () => {
		const settings = { retainEveryNTurns: 3 };
		const original = SessionManager.create(temp.path(), temp.path());
		original.appendMessage({ role: "user", content: "previously unretained", timestamp: Date.now() });
		await original.ensureOnDisk();
		const file = original.getSessionFile()!;
		await original.close();

		const restored = await SessionManager.open(file, temp.path());
		try {
			const h = makeHarness(settings, undefined, restored);
			await h.state.retainRemainingTurns();
			expect(h.client.calls).toHaveLength(1);
			expect(h.client.calls[0].transcript).toContain("previously unretained");
			expect(h.client.calls[0].options?.documentId).toBe(original.getSessionId());
		} finally {
			await restored.close();
		}

		const reopened = await SessionManager.open(file, temp.path());
		try {
			const h = makeHarness(settings, undefined, reopened);
			await h.state.retainRemainingTurns();
			expect(h.client.calls).toHaveLength(0);
		} finally {
			await reopened.close();
		}
	});

	it("does not replay an unmarked legacy transcript that already reached the retain cadence", async () => {
		const manager = SessionManager.inMemory(temp.path());
		manager.appendMessage({ role: "user", content: "potentially retained earlier", timestamp: Date.now() });
		const h = makeHarness({ retainEveryNTurns: 1, retainMode: "last-turn" }, undefined, manager);
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(0);
	});

	it("keeps a failed publication eligible for another final attempt", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		h.addTurn();
		const publish = vi.spyOn(h.state.retainQueue, "enqueueTranscript").mockRejectedValueOnce(new Error("disk full"));
		await h.state.retainRemainingTurns();
		expect(h.client.calls).toHaveLength(0);
		publish.mockRestore();
		await h.state.retainRemainingTurns();
		expect(h.client.calls.map(call => call.transcript)).toEqual([expect.stringContaining("question 1")]);
	});
});
