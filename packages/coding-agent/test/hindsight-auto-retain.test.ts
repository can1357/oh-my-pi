import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type {
	BankConfigResponse,
	BankProfileResponse,
	CreateBankOptions,
	MemoryItemInput,
	OperationStatusResponse,
	RetainBatchOptions,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightOperationTracker, type OperationPollOptions } from "@oh-my-pi/pi-coding-agent/hindsight/operations";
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
	operationId: string | undefined;
	operationIds: string[] | undefined;
	operationStatus: Record<string, { status: OperationStatusResponse["status"]; error_message?: string }> = {};
	operationChecks: string[] = [];
	operationGate: Promise<void> | undefined;
	onOperationCheck: ((operationId: string) => void) | undefined;
	/** Resolves on the first retained transcript, so a test can abort a request that is already stalled. */
	readonly retained = Promise.withResolvers<void>();

	constructor() {
		super({ baseUrl: "http://localhost" });
	}

	override async createBank(_bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return {};
	}

	override async getBankConfig(_bankId: string): Promise<BankConfigResponse> {
		return { config: {} };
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
		} finally {
			this.inFlight--;
		}
		if (this.operationIds) return { operation_ids: this.operationIds };
		return this.operationId ? { operation_id: this.operationId } : {};
	}

	override async getOperation(_bankId: string, operationId: string): Promise<OperationStatusResponse | null> {
		this.operationChecks.push(operationId);
		this.onOperationCheck?.(operationId);
		if (this.operationGate) await this.operationGate;
		return { operation_id: operationId, ...(this.operationStatus[operationId] ?? { status: "completed" }) };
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
	const notices: string[] = [];
	const notified = Promise.withResolvers<void>();
	const session = {
		sessionManager: { getEntries: () => entries },
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getHindsightSessionState: () => owner,
		emitNotice: (_level: string, message: string) => {
			notices.push(message);
			notified.resolve();
		},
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
		notices,
		notified: notified.promise,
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

function capturePolls(): { polls: Promise<unknown>[] } {
	const polls: Promise<unknown>[] = [];
	const original = HindsightOperationTracker.prototype.poll;
	vi.spyOn(HindsightOperationTracker.prototype, "poll").mockImplementation(function (
		this: HindsightOperationTracker,
		options?: OperationPollOptions,
	) {
		const poll = original.call(this, options);
		polls.push(poll);
		return poll;
	});
	return { polls };
}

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

describe("Hindsight async retain failures", () => {
	it("does not reject when polling cannot resolve an invalid Hindsight URL", async () => {
		vi.useFakeTimers();
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const h = makeHarness({ hindsightApiUrl: "127.0.0.1:8888" });
			vi.advanceTimersByTime(1_000);
			for (let index = 0; index < 10; index++) await Promise.resolve();
			expect(rejections).toEqual([]);
			expect(h.notices).toEqual([]);
			h.state.dispose();
		} finally {
			process.off("unhandledRejection", onRejection);
			vi.useRealTimers();
		}
	});
	it("resumes polling an async retain persisted by a previous session", async () => {
		vi.useFakeTimers();
		try {
			const operationId = "33333333-3333-4333-8333-333333333333";
			const first = makeHarness({ retainEveryNTurns: 1 });
			first.client.operationId = operationId;
			first.addTurn();
			await first.state.retainRemainingTurns();
			first.state.dispose();

			const second = makeHarness({ retainEveryNTurns: 1 });
			second.client.operationStatus[operationId] = { status: "failed", error_message: "extraction failed" };
			vi.advanceTimersByTime(1_000);
			await second.notified;
			expect(second.client.operationChecks).toEqual([operationId]);
			expect(second.notices).toEqual([
				"Hindsight memory retention failed for operation 33333333-3333-4333-8333-333333333333: extraction failed",
			]);
			second.state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("re-polls a pending operation with exponential backoff until it fails", async () => {
		vi.useFakeTimers();
		try {
			const { polls } = capturePolls();
			const h = makeHarness({ retainEveryNTurns: 1 });
			const operationId = "44444444-4444-4444-8444-444444444444";
			h.client.operationId = operationId;
			h.client.operationStatus[operationId] = { status: "pending" };
			h.client.onOperationCheck = () => {
				if (h.client.operationChecks.length === 2) {
					h.client.operationStatus[operationId] = { status: "failed", error_message: "late failure" };
				}
			};
			h.addTurn();
			await h.state.retainRemainingTurns();

			vi.advanceTimersByTime(999);
			expect(h.client.operationChecks).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(polls).toHaveLength(1);
			await polls[0];
			await Promise.resolve();
			expect(h.client.operationChecks).toEqual([operationId]);

			h.state.retainQueue.resumeOperationTracking();
			vi.advanceTimersByTime(1_000);
			expect(polls).toHaveLength(1);
			vi.advanceTimersByTime(999);
			expect(polls).toHaveLength(1);
			vi.advanceTimersByTime(1);
			expect(polls).toHaveLength(2);
			await polls[1];
			await h.notified;
			expect(h.client.operationChecks).toEqual([operationId, operationId]);
			expect(h.notices).toEqual([
				"Hindsight memory retention failed for operation 44444444-4444-4444-8444-444444444444: late failure",
			]);
			h.state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows one warning for multiple failed operations", async () => {
		vi.useFakeTimers();
		try {
			const h = makeHarness({ retainEveryNTurns: 1 });
			const operationIds = ["77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"];
			h.client.operationIds = operationIds;
			h.client.operationStatus[operationIds[0]!] = { status: "failed", error_message: "first failed" };
			h.client.operationStatus[operationIds[1]!] = { status: "failed", error_message: "second failed" };
			h.addTurn();
			await h.state.retainRemainingTurns();

			vi.advanceTimersByTime(1_000);
			await h.notified;
			expect(h.notices).toEqual([
				"Hindsight memory retention failed for 2 operations (first 77777777-7777-4777-8777-777777777777): first failed",
			]);
			h.state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("records a subagent retain for the parent to monitor instead of notifying the subagent", async () => {
		vi.useFakeTimers();
		try {
			const parent = makeHarness({ retainEveryNTurns: 1 });
			vi.advanceTimersByTime(1_000);
			const child = makeHarness({ retainEveryNTurns: 1 }, parent.state);
			const operationId = "55555555-5555-4555-8555-555555555555";
			parent.client.operationStatus[operationId] = { status: "failed", error_message: "extraction failed" };
			await child.state.retainQueue.trackRetainResponse({ operation_id: operationId });

			vi.advanceTimersByTime(1_000);
			expect(parent.client.operationChecks).toEqual([]);
			expect(child.client.operationChecks).toEqual([]);
			parent.emit(agentEnd);
			vi.advanceTimersByTime(1_000);
			await parent.notified;
			expect(parent.client.operationChecks).toEqual([operationId]);
			expect(parent.notices).toEqual([
				"Hindsight memory retention failed for operation 55555555-5555-4555-8555-555555555555: extraction failed",
			]);
			expect(child.notices).toEqual([]);
			parent.state.dispose();
			child.state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves a failure on disk when the session disposes during its status check", async () => {
		vi.useFakeTimers();
		try {
			const { polls } = capturePolls();
			const first = makeHarness({ retainEveryNTurns: 1 });
			const operationId = "66666666-6666-4666-8666-666666666666";
			first.client.operationId = operationId;
			first.client.operationStatus[operationId] = { status: "failed", error_message: "extraction failed" };
			first.addTurn();
			await first.state.retainRemainingTurns();
			const started = Promise.withResolvers<void>();
			first.client.onOperationCheck = () => started.resolve();
			const release = Promise.withResolvers<void>();
			first.client.operationGate = release.promise;

			vi.advanceTimersByTime(1_000);
			await started.promise;
			first.state.dispose();
			release.resolve();
			await polls[0];
			expect(first.notices).toEqual([]);

			const second = makeHarness({ retainEveryNTurns: 1 });
			second.client.operationStatus[operationId] = { status: "failed", error_message: "extraction failed" };
			vi.advanceTimersByTime(1_000);
			await second.notified;
			expect(second.notices).toEqual([
				"Hindsight memory retention failed for operation 66666666-6666-4666-8666-666666666666: extraction failed",
			]);
			expect(first.notices).toEqual([]);
			second.state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows a real failure first and mentions expired operations in a mixed warning", async () => {
		vi.useFakeTimers();
		try {
			setSystemTime(new Date("2026-01-01T00:00:00Z"));
			const h = makeHarness({ retainEveryNTurns: 1 });
			const expiredId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			const failedId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
			h.client.operationIds = [expiredId, failedId];
			h.client.operationStatus[expiredId] = { status: "processing" };
			h.client.operationStatus[failedId] = { status: "failed", error_message: "first failed" };
			h.addTurn();
			await h.state.retainRemainingTurns();
			setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);

			vi.advanceTimersByTime(1_000);
			await h.notified;
			expect(h.notices).toEqual([
				`Hindsight memory retention failed for operation ${failedId}: first failed (1 more could not be confirmed)`,
			]);
			h.state.dispose();
		} finally {
			setSystemTime();
			vi.useRealTimers();
		}
	});

	it("shows an expired operation as unconfirmed with its id", async () => {
		vi.useFakeTimers();
		try {
			setSystemTime(new Date("2026-01-01T00:00:00Z"));
			const h = makeHarness({ retainEveryNTurns: 1 });
			const operationId = "99999999-9999-4999-8999-999999999999";
			h.client.operationId = operationId;
			h.client.operationStatus[operationId] = { status: "processing" };
			h.addTurn();
			await h.state.retainRemainingTurns();
			setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);

			vi.advanceTimersByTime(1_000);
			await h.notified;
			expect(h.notices).toEqual([
				`Hindsight memory retention status could not be confirmed for operation ${operationId}: operation was still processing after 7 days`,
			]);
			h.state.dispose();
		} finally {
			setSystemTime();
			vi.useRealTimers();
		}
	});

	it("reports a transcript retain whose Hindsight operation later fails", async () => {
		vi.useFakeTimers();
		try {
			const h = makeHarness({ retainEveryNTurns: 1 });
			const operationId = "22222222-2222-4222-8222-222222222222";
			h.client.operationId = operationId;
			h.client.operationStatus[operationId] = { status: "failed", error_message: "extraction failed" };
			h.addTurn();
			await h.state.retainRemainingTurns();

			vi.advanceTimersByTime(1_000);
			await h.notified;
			expect(h.client.operationChecks).toEqual([operationId]);
			expect(h.notices).toEqual([
				"Hindsight memory retention failed for operation 22222222-2222-4222-8222-222222222222: extraction failed",
			]);
			h.state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});
