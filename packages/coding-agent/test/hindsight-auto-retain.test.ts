import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type {
	BankProfileResponse,
	CreateBankOptions,
	MemoryItemInput,
	RetainBatchOptions,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import type { OutboxEvent } from "@oh-my-pi/pi-coding-agent/hindsight/outbox";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SHUTDOWN_CONSOLIDATE_BUDGET_MS } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

import { hindsightConfig } from "./helpers/Ucodingagen27";

/** Retain stub whose calls block until the test releases them (or their signal aborts), tracking overlap. */
class GatedHindsightApi extends HindsightApi {
	calls: { transcript: string; options?: RetainOptions }[] = [];
	batches: MemoryItemInput[][] = [];
	inFlight = 0;
	maxInFlight = 0;
	#gates: PromiseWithResolvers<void>[] = [];
	blocking = false;
	/** Resolves on the first retained transcript, so a test can abort a request that is already stalled. */
	readonly retained = Promise.withResolvers<void>();

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async retain(_bankId: string, transcript: string, options?: RetainOptions): Promise<RetainResponse> {
		this.calls.push({ transcript, options });
		this.retained.resolve();
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (this.blocking) {
				const gate = Promise.withResolvers<void>();
				this.#gates.push(gate);
				const signal = options?.signal;
				if (!signal) {
					await gate.promise;
				} else if (signal.aborted) {
					throw signal.reason;
				} else {
					const aborted = Promise.withResolvers<void>();
					const onAbort = () => aborted.reject(signal.reason);
					signal.addEventListener("abort", onAbort, { once: true });
					try {
						await Promise.race([gate.promise, aborted.promise]);
					} finally {
						signal.removeEventListener("abort", onAbort);
					}
				}
			}
			return {};
		} finally {
			this.inFlight--;
		}
	}

	override async retainBatch(
		_bankId: string,
		items: MemoryItemInput[],
		_options?: RetainBatchOptions,
	): Promise<RetainResponse> {
		this.batches.push(items);
		return {};
	}

	release(): void {
		for (const gate of this.#gates.splice(0)) gate.resolve();
	}
}

let temp: TempDir;

beforeEach(() => {
	temp = TempDir.createSync("hindsight-auto-retain-");
});

/** `priorTurns`: turns the transcript holds before the state starts tracking (a resumed session). */
function makeHarness(overrides: Partial<HindsightConfig> = {}, aliasOf?: HindsightSessionState, priorTurns = 0) {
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
	for (let i = 0; i < priorTurns; i++) addTurn();
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	let owner: HindsightSessionState | undefined;
	const session = {
		sessionManager: { getEntries: () => entries },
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
		/** Undelivered outbox events, with their parsed payloads. */
		async events(): Promise<OutboxEvent[]> {
			const root = path.join(temp.path(), "hindsight-outbox");
			let files: string[];
			try {
				files = (await fs.readdir(root, { recursive: true }))
					.filter(name => /omp-retain-[a-f0-9]{32}\.json$/.test(name) && !name.startsWith("quarantine"))
					.map(name => path.join(root, name));
			} catch {
				return [];
			}
			return Promise.all(files.map(file => Bun.file(file).json()));
		},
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

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await temp.remove();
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
		expect(h.client.calls[0].options?.updateMode).toBe("replace");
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

	it("retains the turns after the last auto-retain into the one session document, not a prefix duplicate", async () => {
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
		// The full transcript replaces the session's document; no second document repeats turns 1–3.
		expect(h.client.calls.map(call => call.options?.documentId)).toEqual(["sess", "sess"]);
		expect(h.state.lastRetainedTurn).toBe(4);
		expect(await h.events()).toEqual([]);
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

	it("persists a final retain whose signal aborted while it waited", async () => {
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

		// The in-flight auto retain sent turn 1; the aborted remainder never reached the client.
		expect(h.client.calls).toHaveLength(1);
		expect(h.state.lastRetainedTurn).toBe(1);
		const [persisted] = await h.events();
		expect(persisted.documentId).toBe("sess");
		expect(persisted.content).toContain("question 2");
	});

	it("keeps a stalled final retain aborted at the shutdown budget in the outbox", async () => {
		vi.useFakeTimers();
		const h = makeHarness({ retainEveryNTurns: 3 });
		h.addTurn();
		h.client.blocking = true;

		const cancel = new AbortController();
		// The shutdown path cancels the retain when its 1,500 ms budget expires.
		setTimeout(() => cancel.abort(), SHUTDOWN_CONSOLIDATE_BUDGET_MS);
		const remaining = h.state.retainRemainingTurns(cancel.signal);
		await h.client.retained.promise;
		vi.advanceTimersByTime(SHUTDOWN_CONSOLIDATE_BUDGET_MS);
		await remaining;

		expect(h.client.calls).toHaveLength(1);
		expect(h.client.calls[0].options?.documentId).toBe("sess");
		const pending = await h.events();
		expect(pending).toHaveLength(1);
		expect(pending[0].id).toMatch(/^omp-retain-[a-f0-9]{32}$/);
		expect(pending[0].documentId).toBe("sess");
		expect(pending[0].content).toContain("question 1");
		expect(pending[0].context).toBe("omp");
		expect(pending[0].sessionId).toBe("sess");
	});

	it("replays a persisted final retain once from a fresh session with no new turn", async () => {
		const first = makeHarness({ retainEveryNTurns: 3 });
		first.addTurn();
		first.client.blocking = true;
		const cancel = new AbortController();
		const remaining = first.state.retainRemainingTurns(cancel.signal);
		await first.client.retained.promise;
		cancel.abort();
		await remaining;
		const [persisted] = await first.events();
		expect(persisted.documentId).toBe("sess");
		first.state.dispose();

		// Resume: the transcript already holds every turn, so nothing new is retained directly.
		const next = makeHarness({ retainEveryNTurns: 3 }, undefined, 1);
		next.flush.mockRestore();
		await next.state.retainRemainingTurns();
		expect(next.client.calls).toHaveLength(0);

		await next.state.flushRetainQueue();
		expect(next.client.batches).toHaveLength(1);
		expect(next.client.batches[0]).toHaveLength(1);
		expect(next.client.batches[0][0].documentId).toBe("sess");
		expect(next.client.batches[0][0].content).toContain("question 1");
		expect(await next.events()).toHaveLength(0);

		// Idempotent replay: the delivered event is gone, so a second drain sends nothing.
		await next.state.flushRetainQueue();
		expect(next.client.batches).toHaveLength(1);
	});

	it("publishes one outbox event for repeated aborts of the same session snapshot", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		h.addTurn();
		h.client.blocking = true;

		const firstCancel = new AbortController();
		const first = h.state.retainRemainingTurns(firstCancel.signal);
		await h.client.retained.promise;
		firstCancel.abort();
		await first;

		const secondCancel = new AbortController();
		const second = h.state.retainRemainingTurns(secondCancel.signal);
		secondCancel.abort();
		await second;

		expect(await h.events()).toHaveLength(1);
	});

	it("replaces a stale pending full-session snapshot with the newer one", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		h.client.blocking = true;
		h.addTurn();
		const firstCancel = new AbortController();
		const first = h.state.retainRemainingTurns(firstCancel.signal);
		await h.client.retained.promise;
		firstCancel.abort();
		await first;

		// The aborted run never advanced lastRetainedTurn, so the next snapshot covers both turns.
		h.addTurn();
		const secondCancel = new AbortController();
		const second = h.state.retainRemainingTurns(secondCancel.signal);
		secondCancel.abort();
		await second;

		const pending = await h.events();
		expect(pending).toHaveLength(1);
		expect(pending[0].documentId).toBe("sess");
		expect(pending[0].content).toContain("question 2");

		// Delivering the newest snapshot directly leaves nothing stale to replay.
		h.client.blocking = false;
		await h.state.retainRemainingTurns();
		expect(h.client.calls.map(call => call.options?.documentId)).toEqual(["sess", "sess"]);
		expect(await h.events()).toEqual([]);
	});

	it("keeps a newer last-turn snapshot that replaced the one a direct send delivered", async () => {
		const h = makeHarness({ retainMode: "last-turn", retainEveryNTurns: 3, retainOverlapTurns: 0 });
		h.client.blocking = true;
		h.addTurn();
		const remaining = h.state.retainRemainingTurns();
		await h.client.retained.promise;

		// A newer snapshot of the same document lands while the older one is still being sent.
		await h.state.retainQueue.persistTranscript({
			sessionId: "sess",
			documentId: "sess-1-1",
			content: "newer snapshot",
			context: "omp",
			tags: [],
			timestamp: new Date(),
		});
		h.client.release();
		await remaining;

		const pending = await h.events();
		expect(pending.map(event => event.content)).toEqual(["newer snapshot"]);
	});

	it("drops a stale full-session snapshot once a direct retain delivers the newer transcript", async () => {
		const first = makeHarness({ retainEveryNTurns: 3 });
		first.addTurn();
		first.client.blocking = true;
		const cancel = new AbortController();
		const remaining = first.state.retainRemainingTurns(cancel.signal);
		await first.client.retained.promise;
		cancel.abort();
		await remaining;
		first.state.dispose();
		expect((await first.events()).map(event => event.content)).toEqual([expect.stringContaining("question 1")]);

		// Resumed while the snapshot is still pending: the startup drain failed or met another process's lease.
		const next = makeHarness({ retainEveryNTurns: 1 }, undefined, 1);
		next.addTurn();
		next.emit(agentEnd);
		// Joins the in-flight auto retain; it then finds no turn left to send.
		await next.state.retainRemainingTurns();
		expect(next.client.calls).toHaveLength(1);
		expect(next.client.calls[0].options?.documentId).toBe("sess");
		expect(next.client.calls[0].transcript).toContain("question 2");

		// The retried drain must not replace the newer document with the stale snapshot.
		next.flush.mockRestore();
		await next.state.flushRetainQueue();
		expect(next.client.batches).toEqual([]);
		expect(await next.events()).toEqual([]);
	});

	it("gives last-turn shutdown snapshots of different turn ranges distinct server document ids", async () => {
		const h = makeHarness({ retainMode: "last-turn", retainEveryNTurns: 3, retainOverlapTurns: 0 });
		h.client.blocking = true;
		h.addTurn();
		const firstCancel = new AbortController();
		const first = h.state.retainRemainingTurns(firstCancel.signal);
		await h.client.retained.promise;
		firstCancel.abort();
		await first;

		// The next range is still new: the aborted run never advanced lastRetainedTurn.
		h.client.blocking = false;
		h.addTurn();
		await h.state.retainRemainingTurns();

		expect(h.client.calls.map(call => call.options?.documentId)).toEqual(["sess-1-1", "sess-1-2"]);
		// The delivered range removed only its own durable copy; the older range stays for replay.
		const pending = await h.events();
		expect(pending.map(event => event.documentId)).toEqual(["sess-1-1"]);
	});

	it("keys an aborted last-turn remainder by its turn range for replay", async () => {
		const h = makeHarness({ retainMode: "last-turn", retainEveryNTurns: 3, retainOverlapTurns: 0 });
		h.addTurn();
		h.addTurn();
		h.client.blocking = true;

		const cancel = new AbortController();
		const remaining = h.state.retainRemainingTurns(cancel.signal);
		await h.client.retained.promise;
		cancel.abort();
		await remaining;

		expect(h.client.calls[0].options?.documentId).toBe("sess-1-2");
		const [persisted] = await h.events();
		expect(persisted.documentId).toBe("sess-1-2");
		expect(persisted.content).toContain("question 2");
	});

	it("drops the durable copy after the final retain is delivered directly", async () => {
		const h = makeHarness({ retainEveryNTurns: 3 });
		h.addTurn();
		await h.state.retainRemainingTurns();

		expect(h.client.calls).toHaveLength(1);
		expect(await h.events()).toEqual([]);
	});
});
