import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AnthropicFallbackCreditHandle, AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type RetrySagaEvent, retrySagaViolations } from "./helpers/retry-saga-invariants";

/**
 * A retry saga's lifetime is a cancellation scope: once another path takes or cancels it, nothing the saga's policy
 * call or continuation still holds may publish, arm or dispatch for it. These rows drive `TurnRecovery` through its
 * host's async seams, each held until the row lets it go, and land a take or a cancel at each seam and at the first
 * microtasks after it.
 */

function bundled(provider: string, id: string): Model {
	const found = getBundledModel(provider, id);
	if (!found) throw new Error(`Expected bundled model ${provider}/${id}`);
	return found;
}

const sonnet = bundled("anthropic", "claude-sonnet-4-5");
// Fable → Opus 4.8 is a catalog-permitted fallback-credit pair.
const fable = bundled("anthropic", "claude-fable-5");
const opus = bundled("anthropic", "claude-opus-4-8");
const mini = bundled("openai", "gpt-4o-mini");
const fireworksFast = bundled("fireworks", "kimi-k3-fast");
const selector = (model: Model) => `${model.provider}/${model.id}`;

function assistant(from: Model, extra: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: from.api,
		provider: from.provider,
		model: from.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...extra,
	};
}

/** A refusal on Fable that carries Anthropic fallback credit Opus 4.8 may redeem. */
function refusedWithCredit(): AssistantMessage {
	const handle: AnthropicFallbackCreditHandle = {
		token: "fct_signed_test",
		prefillClaim: true,
		params: {
			model: fable.id,
			messages: [{ role: "user", content: "Test prompt" }],
			max_tokens: 1024,
			stream: true,
		},
		betas: ["fallback-credit-2026-06-01"],
		expiresAt: Date.now() + 60_000,
	};
	return assistant(fable, {
		stopReason: "error",
		errorMessage: "Refusal (cyber): Classifier declined this turn.",
		stopDetails: {
			type: "refusal",
			category: "cyber",
			explanation: "Classifier declined this turn.",
			fallback_credit_token: "fct_signed_test",
			fallback_has_prefill_claim: true,
		},
		content: [
			{ type: "thinking", thinking: "Fable thinking.", thinkingSignature: "sig_fable_opaque_signature_12345" },
		],
		fallbackCreditHandle: handle,
	});
}

const overloaded = () =>
	assistant(sonnet, { stopReason: "error", errorMessage: "503 service unavailable: overloaded_error" });
const reply = (from: Model = sonnet) => assistant(from, { content: [{ type: "text", text: "answered" }] });

/** A host seam whose calls wait until the row lets them go. */
class Gate {
	readonly #entered = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();
	get entered(): Promise<void> {
		return this.#entered.promise;
	}
	release(): void {
		this.#released.resolve();
	}
	async pass(): Promise<void> {
		this.#entered.resolve();
		await this.#released.promise;
	}
}

type ScheduledContinuation = Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0];
/** A wait the policy armed: `settled` once it elapsed or its signal aborted. */
type ArmedWait = { settled: boolean };

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

/** A `TurnRecovery` whose attempt save, start delivery and waits are held at gates. */
function createRecovery(options: { current?: Model; settings?: Record<string, unknown> } = {}) {
	const gates = { save: new Gate(), start: new Gate(), wait: new Gate(), redeem: new Gate() };
	gates.redeem.release();
	const events: AgentSessionEvent[] = [];
	const continuations: ScheduledContinuation[] = [];
	const waits: ArmedWait[] = [];
	const resetRedemptions = { calls: 0 };
	const state = { active: options.current ?? sonnet };
	const messages: { messages: AgentMessage[]; systemPrompt: string[]; tools: never[] } = {
		messages: [],
		systemPrompt: ["Test"],
		tools: [],
	};
	const wait = (signal: AbortSignal): Promise<void> => {
		const armed: ArmedWait = { settled: false };
		waits.push(armed);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const aborted = () => {
			armed.settled = true;
			reject(signal.reason);
		};
		if (signal.aborted) {
			aborted();
			return promise;
		}
		signal.addEventListener("abort", aborted, { once: true });
		void gates.wait.pass().then(() => {
			armed.settled = true;
			resolve();
		});
		return promise;
	};
	const host: TurnRecoveryHost = {
		agent: {
			state: messages,
			appendMessage: (appended: AgentMessage) => messages.messages.push(appended),
			replaceMessages: (next: AgentMessage[]) => void (messages.messages = next),
		} as never,
		sessionManager: {
			getLastModelChangeRole: () => undefined,
			getLatestCompaction: () => null,
			getBranchView: () => [],
			getSessionId: () => "lifecycle-session",
			appendModelChange: () => {},
			rewriteEntries: async () => {},
		} as never,
		persistedAssistantEntryId: () => undefined,
		settings: Settings.isolated({ "retry.baseDelayMs": 1, ...options.settings }),
		modelRegistry,
		configWarnings: [],
		model: () => state.active,
		contextFitsModel: () => true,
		textOutput: () => "committed",
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		sessionId: () => "lifecycle-session",
		emitSessionEvent: async event => {
			events.push(event);
			if (event.type === "auto_retry_start") await gates.start.pass();
		},
		scheduleAgentContinue: continuation => continuations.push(continuation),
		waitForSessionMessagePersistence: () => gates.save.pass(),
		appendSessionMessage: () => {},
		sessionMessageAlreadyPersisted: () => true,
		setModelWithProviderSessionReset: async next => {
			state.active = next;
		},
		resolveActiveEditMode: () => "hashline",
		reconcileHead: async () => {},
		forceHeadFold: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => {
			resetRedemptions.calls++;
			await gates.redeem.pass();
			return { restored: false };
		},
		sleep: (_delayMs, signal) => wait(signal),
		sleepUntil: (_deadlineMs, signal) => wait(signal),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => false,
		withBranchTransition: <T>(operation: () => T): T => operation(),
	};
	const recovery = new TurnRecovery(host);
	const ends: Promise<void>[] = [];
	/** Another run's reply ends: it takes the open saga and settles it as recovered. */
	const answer = () => {
		const answered = reply();
		const taken = recovery.takeRetrySagaAnsweredBy(answered);
		if (taken) ends.push(recovery.onAssistantSettledSuccessfully(answered, taken));
	};
	/**
	 * A prior run's failure tail ends the saga that was open when that failure arrived. Its end is published in the
	 * same step as its take, unlike a reply's, whose end follows the reply's settle.
	 */
	const failTail = () => {
		const failure = assistant(sonnet, { stopReason: "error", errorMessage: "a prior run's failure" });
		const noCompaction = { continuationScheduled: false } as RecoveryCompactionResult;
		ends.push(recovery.onErrorSettledWithoutRetry(failure, noCompaction, recovery.retrySaga));
	};
	/**
	 * Runs each scheduled continuation as the session's scheduler does: admission, then dispatch, else its skip.
	 * Returns how many reached the provider while their saga was no longer open.
	 */
	const runContinuations = (): number => {
		let dispatchedForClosedSaga = 0;
		for (const continuation of continuations.splice(0)) {
			if (continuation.shouldContinue && !continuation.shouldContinue()) {
				continuation.onSkip?.();
				continue;
			}
			if (continuation.shouldDispatch && !continuation.shouldDispatch()) {
				continuation.onSkip?.();
				continue;
			}
			if (!recovery.retrySaga) dispatchedForClosedSaga++;
			answer();
		}
		return dispatchedForClosedSaga;
	};
	return { recovery, host, gates, events, waits, state, ends, resetRedemptions, answer, failTail, runContinuations };
}

const microtasks = async (count: number) => {
	for (let i = 0; i < count; i++) await Promise.resolve();
};

/** Runs queued microtasks and a few event-loop turns; every seam of these hosts settles within them unless held. */
const quiesce = async () => {
	for (let turn = 0; turn < 5; turn++) {
		const next = Promise.withResolvers<void>();
		setImmediate(next.resolve);
		await next.promise;
	}
};

/** "settled" when `work` settles once the event loop is quiet; a call held by a wait nothing will end is "held". */
const settledWhenQuiet = async (work: Promise<unknown>) => {
	let settled = false;
	void work.then(
		() => (settled = true),
		() => (settled = true),
	);
	await quiesce();
	return settled ? "settled" : "held";
};

const sagaEvents = (events: AgentSessionEvent[]) =>
	events.filter(
		(event): event is RetrySagaEvent => event.type === "auto_retry_start" || event.type === "auto_retry_end",
	);

type Seam = "save" | "start" | "wait";
type Interrupt = "reply" | "tail" | "cancel";
type Timing = "while-held" | 0 | 1 | 2 | 3;

/**
 * One failure's policy call, interrupted at `seam`: while the seam is held, or after it is let go and `timing`
 * microtasks have run. Returns what must hold for every interleaving.
 */
async function interleave(seam: Seam, interrupt: Interrupt, timing: Timing) {
	const run = createRecovery();
	for (const name of ["save", "start", "wait"] as const) if (name !== seam) run.gates[name].release();
	const interrupts: Record<Interrupt, () => void> = {
		reply: run.answer,
		tail: run.failTail,
		cancel: () => run.recovery.abortRetry(),
	};
	const interruptNow = interrupts[interrupt];
	const policy = run.recovery.handleRetryableError(overloaded());
	let reached = false;
	void run.gates[seam].entered.then(() => (reached = true));
	await quiesce();
	if (timing === "while-held") {
		interruptNow();
		// A wait that the interrupt retired must end without being let go.
		if (seam !== "wait") run.gates[seam].release();
	} else {
		run.gates[seam].release();
		await microtasks(timing);
		interruptNow();
	}
	const policyOutcome = await settledWhenQuiet(policy);
	const armedWaitsLeft = run.waits.filter(armed => !armed.settled).length;
	run.gates.wait.release();
	await policy;
	const dispatchedForClosedSaga = run.runContinuations();
	await Promise.all(run.ends);
	await run.recovery.retryPromise;
	return {
		reached,
		policyOutcome,
		dispatchedForClosedSaga,
		armedWaitsLeft,
		retryPromise: run.recovery.retryPromise,
		violations: retrySagaViolations(sagaEvents(run.events)),
	};
}

describe("TurnRecovery retry saga lifecycle", () => {
	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-turn-recovery-lifecycle-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(() => mock.restore());

	const timings: Timing[] = ["while-held", 0, 1, 2, 3];
	const cases = (["save", "start", "wait"] as const).flatMap(seam =>
		(["reply", "tail", "cancel"] as const).flatMap(interrupt => timings.map(timing => ({ seam, interrupt, timing }))),
	);

	// Failure mode: a take or cancel that lands while the policy awaits, or in the microtasks before it resumes, is
	// missed. The policy then publishes a start after the saga's end, sleeps out a backoff that holds the session's
	// waiters, or schedules a continuation that calls the provider for a saga that has ended.
	it.each(cases)(
		"keeps one end per saga when a $interrupt lands at the $seam seam ($timing)",
		async ({ seam, interrupt, timing }) => {
			expect(await interleave(seam, interrupt, timing)).toEqual({
				reached: true,
				policyOutcome: "settled",
				dispatchedForClosedSaga: 0,
				armedWaitsLeft: 0,
				retryPromise: undefined,
				violations: [],
			});
		},
	);

	// The policy resumes a microtask after the save's guard, so the start needs its own open-saga check.
	it("publishes no start for a saga a failure tail ended just after the attempt was saved", async () => {
		const violations: string[][] = [];
		for (const hops of [0, 1, 2, 3] as const) {
			const run = createRecovery();
			for (const gate of Object.values(run.gates)) gate.release();
			let armed = true;
			// The save's last synchronous step: the failure tail lands `hops` microtasks later, around the moment the
			// save's own open check has passed and the policy has not resumed yet.
			run.host.sessionMessageAlreadyPersisted = () => {
				if (armed) {
					armed = false;
					void microtasks(hops).then(run.failTail);
				}
				return true;
			};
			await run.recovery.handleRetryableError(overloaded());
			run.runContinuations();
			await Promise.all(run.ends);
			violations.push(retrySagaViolations(sagaEvents(run.events)));
		}
		expect(violations).toEqual([[], [], [], []]);
	});

	// Failure mode: a refusal's fallback hop queues Anthropic fallback credit for the saga's next request, and another
	// reply takes the saga before that request goes out. The credit stays queued, and the next request to the target
	// from any turn replays the refused request's frozen body.
	it("drops the fallback credit a hop queued for a saga another reply took before its retry was sent", async () => {
		const run = createRecovery({
			current: fable,
			settings: { "retry.fallbackChains": { [selector(fable)]: [selector(opus)] } },
		});
		run.gates.start.release();
		run.gates.wait.release();
		const refused = refusedWithCredit();
		const policy = run.recovery.handleRetryableError(refused);
		await run.gates.save.entered;
		const hopped = run.state.active;
		run.answer();
		run.gates.save.release();
		await policy;
		run.runContinuations();
		await Promise.all(run.ends);

		expect({
			hopped: selector(hopped),
			credit: run.recovery.consumeActiveFallbackCreditRedemption(opus),
			violations: retrySagaViolations(sagaEvents(run.events)),
		}).toEqual({ hopped: selector(opus), credit: undefined, violations: [] });
	});

	/** Holds the first key lookup for `held` until `release()`; every lookup resolves a key. */
	function holdKeyLookup(held: Model) {
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let holding = true;
		spyOn(modelRegistry, "getApiKey").mockImplementation(async (model: Model) => {
			if (holding && model.id === held.id) {
				holding = false;
				entered.resolve();
				await released.promise;
			}
			return "test-key";
		});
		return { entered: entered.promise, release: () => released.resolve() };
	}

	const cancelledRetry = [
		{ type: "auto_retry_start", saga: 1 },
		{ type: "auto_retry_end", saga: 1, success: false, finalError: "Retry cancelled" },
	];

	// A cancel leaves the saga open. Only a switch that started before cancellation may finish.
	it("switches no model for a retry cancelled while its fallback hop looked up a key", async () => {
		const run = createRecovery({ settings: { "retry.fallbackChains": { [selector(sonnet)]: [selector(mini)] } } });
		for (const gate of Object.values(run.gates)) gate.release();
		const lookup = holdKeyLookup(mini);
		const retried = run.recovery.handleRetryableError(overloaded());
		await lookup.entered;
		run.recovery.abortRetry();
		lookup.release();
		await retried;
		await Promise.all(run.ends);

		expect({ model: selector(run.state.active), events: sagaEvents(run.events) }).toMatchObject({
			model: selector(sonnet),
			events: cancelledRetry,
		});
	});

	// Looking up a key again inside apply would put an unchecked await before the model switch.
	it("switches no model for a retry another reply took during a key lookup of its fallback hop", async () => {
		let heldLookup = 0;
		let lookups = 0;
		let lookup = new Gate();
		spyOn(modelRegistry, "getApiKey").mockImplementation(async (model: Model) => {
			if (model.id === mini.id && ++lookups === heldLookup) await lookup.pass();
			return "test-key";
		});
		const outcomes: { lookup: number; model: string; applied: boolean }[] = [];
		for (const held of [1, 2]) {
			heldLookup = held;
			lookups = 0;
			lookup = new Gate();
			const run = createRecovery({ settings: { "retry.fallbackChains": { [selector(sonnet)]: [selector(mini)] } } });
			for (const gate of Object.values(run.gates)) gate.release();
			const retried = run.recovery.handleRetryableError(overloaded());
			const reached = await Promise.race([lookup.entered.then(() => true), retried.then(() => false)]);
			if (reached) run.answer();
			lookup.release();
			await retried;
			run.runContinuations();
			await Promise.all(run.ends);
			if (!reached) break;
			outcomes.push({
				lookup: held,
				model: selector(run.state.active),
				applied: run.events.some(event => event.type === "retry_fallback_applied"),
			});
		}

		expect({
			first: outcomes[0],
			switched: outcomes.filter(({ model, applied }) => model !== selector(sonnet) || applied),
		}).toEqual({ first: { lookup: 1, model: selector(sonnet), applied: false }, switched: [] });
	});

	// Refusal credit can replay a frozen request on another turn, so cancellation must prevent queuing it.
	it("queues no fallback credit for a refusal cancelled while its fallback hop looked up a key", async () => {
		const run = createRecovery({
			current: fable,
			settings: { "retry.fallbackChains": { [selector(fable)]: [selector(opus)] } },
		});
		run.gates.start.release();
		run.gates.wait.release();
		const lookup = holdKeyLookup(opus);
		const retried = run.recovery.handleRetryableError(refusedWithCredit());
		await lookup.entered;
		run.recovery.abortRetry();
		lookup.release();
		// The attempt's save comes after the hop and before any cancelled end clears what the hop queued.
		await Promise.race([run.gates.save.entered, retried]);
		const credit = run.recovery.consumeActiveFallbackCreditRedemption(opus);
		run.gates.save.release();
		const outcome = await retried;
		await Promise.all(run.ends);

		// Without the hop a refusal has nothing to retry, so the policy ends the saga it never announced, silently.
		expect({ outcome, model: selector(run.state.active), credit, events: sagaEvents(run.events) }).toEqual({
			outcome: false,
			model: selector(fable),
			credit: undefined,
			events: [],
		});
	});

	// A started switch may finish, but its cancelled retry must leave no credit for a later request.
	it("queues no fallback credit for a refusal cancelled while its fallback switch ran", async () => {
		const run = createRecovery({
			current: fable,
			settings: { "retry.fallbackChains": { [selector(fable)]: [selector(opus)] } },
		});
		run.gates.start.release();
		run.gates.wait.release();
		const reconcile = new Gate();
		run.host.reconcileHead = () => reconcile.pass();
		const retried = run.recovery.handleRetryableError(refusedWithCredit());
		await reconcile.entered;
		run.recovery.abortRetry();
		reconcile.release();
		await Promise.race([run.gates.save.entered, retried]);
		const credit = run.recovery.consumeActiveFallbackCreditRedemption(opus);
		run.gates.save.release();
		await retried;
		await Promise.all(run.ends);

		expect({ model: selector(run.state.active), credit, events: sagaEvents(run.events) }).toMatchObject({
			model: selector(opus),
			credit: undefined,
			events: cancelledRetry,
		});
	});

	// Fireworks Fast degrades outside the configured chain, so its key lookup needs the same cancellation boundary.
	it("degrades no Fireworks Fast model for a retry cancelled while the base model's key was looked up", async () => {
		const run = createRecovery({ current: fireworksFast });
		for (const gate of Object.values(run.gates)) gate.release();
		const base = modelRegistry.find("fireworks", "kimi-k3");
		if (!base) throw new Error("Expected the bundled Fireworks base model");
		const lookup = holdKeyLookup(base);
		const failed = assistant(fireworksFast, {
			stopReason: "error",
			errorMessage: "503 service unavailable: overloaded_error",
		});
		const retried = run.recovery.handleRetryableError(failed, { fireworksFastFallback: true });
		await lookup.entered;
		run.recovery.abortRetry();
		lookup.release();
		await retried;
		await Promise.all(run.ends);

		expect({ model: selector(run.state.active), events: sagaEvents(run.events) }).toMatchObject({
			model: selector(fireworksFast),
			events: cancelledRetry,
		});
	});

	// A saga that two attempts joined needs a numbered end even if neither attempt published a start.
	it("closes a saga two attempts joined with a numbered end at a dead end, though no start was published", async () => {
		const run = createRecovery();
		run.gates.redeem = new Gate();
		for (const gate of [run.gates.save, run.gates.start, run.gates.wait]) gate.release();
		spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const limited = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			errorModelScoped: true,
		});
		await run.recovery.recordUsageLimitOutcome(limited);
		const waiting = run.recovery.handleRetryableError(limited);
		await run.gates.redeem.entered;
		const refused = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "Refusal (cyber): Classifier declined this turn.",
			stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined this turn." },
		});
		await run.recovery.handleRetryableError(refused);
		run.gates.redeem.release();
		await waiting;
		await Promise.all(run.ends);

		expect({
			events: sagaEvents(run.events).map(({ type, saga, attempt }) => ({ type, saga, attempt })),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({ events: [{ type: "auto_retry_end", saga: 1, attempt: 1 }], retryPromise: undefined });
	});

	// Failure mode: a cancel lands while the policy awaits the usage-limit record, before its reset wait is armed. The
	// wait starts aborted, but the policy asks the host to redeem a saved reset before it reads that, so a retry the
	// user cancelled can spend the reset.
	it("redeems no reset for a retry cancelled while its policy call read the usage-limit record", async () => {
		const run = createRecovery();
		for (const gate of Object.values(run.gates)) gate.release();
		const marking = Promise.withResolvers<void>();
		const marked = Promise.withResolvers<void>();
		spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
			marking.resolve();
			await marked.promise;
			return { switched: false };
		});
		const limited = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			errorModelScoped: true,
		});
		const recording = run.recovery.recordUsageLimitOutcome(limited);
		await marking.promise;
		const retrying = run.recovery.handleRetryableError(limited);
		run.recovery.abortRetry();
		marked.resolve();
		await recording;
		const retried = await retrying;
		await Promise.all(run.ends);

		expect({
			retried,
			resetRedemptions: run.resetRedemptions.calls,
			events: sagaEvents(run.events).map(({ type, saga }) => ({ type, saga })),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({
			retried: false,
			resetRedemptions: 0,
			events: [{ type: "auto_retry_end", saga: 1 }],
			retryPromise: undefined,
		});
	});

	// Failure mode: the session asks the policy again for a failure on another route (a Fireworks Fast turn asks for its
	// degrade, then for its retryable error). Each failure of a cancelled saga, the one that closed it and the one whose
	// call that close stopped, then opens a new saga and retries what the user cancelled.
	it("retries neither failure of a cancelled saga when the session asks the policy again", async () => {
		const run = createRecovery();
		run.gates.start.release();
		run.gates.wait.release();
		let saves = 0;
		// Only the first failure's attempt save waits, so the second failure's call saves its turn without waiting for it.
		run.host.waitForSessionMessagePersistence = () => (++saves === 1 ? run.gates.save.pass() : Promise.resolve());
		const first = overloaded();
		const second = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "503 service unavailable: upstream reset",
		});
		const firstCall = run.recovery.handleRetryableError(first);
		await run.gates.save.entered;
		run.recovery.abortRetry();
		// The cancelled saga is still open, so the second failure's call closes it with that failure.
		const secondOutcomes = [
			await run.recovery.handleRetryableError(second),
			await run.recovery.handleRetryableError(second),
		];
		run.gates.save.release();
		const firstOutcomes = [await firstCall, await run.recovery.handleRetryableError(first)];
		await Promise.all(run.ends);

		expect({
			outcomes: { first: firstOutcomes, second: secondOutcomes },
			events: sagaEvents(run.events).map(({ type, saga }) => ({ type, saga })),
			closedWith: run.events.flatMap(event => (event.type === "auto_retry_end" ? [event.finalError] : [])),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({
			outcomes: { first: [false, false], second: [false, false] },
			events: [{ type: "auto_retry_end", saga: 1 }],
			closedWith: ["503 service unavailable: upstream reset"],
			retryPromise: undefined,
		});
	});

	// Failure mode: the user picks another model after a reply ended and before it settles. The reply's settle then clears
	// the pick as if it had answered, and the session shows no pending pick until the picked model replies.
	it("keeps a model picked after a reply ended pending until the picked model replies", async () => {
		const { recovery, state } = createRecovery();
		const serving = () => {
			const model = recovery.servingModel;
			return { served: model?.modelIdentity, picked: model?.picked?.modelIdentity };
		};
		const ended = reply();
		recovery.takeRetrySagaAnsweredBy(ended);
		state.active = mini;
		recovery.notePickedModel();
		await recovery.onAssistantSettledSuccessfully(ended);
		const afterEarlierReply = serving();

		const answer = reply(mini);
		recovery.takeRetrySagaAnsweredBy(answer);
		await recovery.onAssistantSettledSuccessfully(answer);

		expect({ afterEarlierReply, afterItsOwnReply: serving() }).toEqual({
			afterEarlierReply: { served: selector(sonnet), picked: selector(mini) },
			afterItsOwnReply: { served: selector(mini), picked: undefined },
		});
	});
});
