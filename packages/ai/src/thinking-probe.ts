import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	applyThinkingCapability,
	readThinkingCapability,
	type ThinkingCapability,
	type ThinkingDisableAttempt,
	type ThinkingDisableCapability,
	type ThinkingEnableCapability,
	type ThinkingProbeAttempt,
	type ThinkingProbeFormat,
	writeThinkingCapability,
} from "@oh-my-pi/pi-catalog/thinking-capability";
import { $env, logger, untilAborted } from "@oh-my-pi/pi-utils";
import * as AIError from "./error";
import prompt from "./prompts/thinking-probe.md" with { type: "text" };
import type { Api, Context, FetchImpl, Model, OpenAIReasoningDisableMode, SimpleStreamOptions } from "./types";
import { AssistantMessageEventStream } from "./utils/event-stream";
import type { DispatchRefusalRecord } from "./utils/transport-fetch";

const PROBE_TIMEOUT_MS = 45_000;
const PROBE_OUTPUT_TOKENS = 1024;
/** Off-switch probes only need to see whether reasoning starts, which it does before any answer. */
const DISABLE_PROBE_OUTPUT_TOKENS = 128;
const TOGGLE_FORMATS: Partial<Record<ThinkingProbeFormat, true>> = {
	zai: true,
	qwen: true,
	"qwen-chat-template": true,
};
const CHAT_FORMATS: readonly ThinkingProbeFormat[] = [
	"openai",
	"openrouter",
	"zai",
	"qwen",
	"qwen-chat-template",
	"chat-template",
];
/** Off encodings tried after the resolved one, in preference order: top-level effort, engine template kwargs, toggles. */
const DISABLE_CANDIDATES: readonly OpenAIReasoningDisableMode[] = [
	"none-effort",
	"chat-template-thinking-false",
	"qwen-enable-thinking-false",
	"openrouter-enabled-false",
];

type RunRequest<TApi extends Api> = (
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
) => AssistantMessageEventStream;

interface ProbeFlight {
	controller: AbortController;
	promise: Promise<ThinkingCapability>;
	waiters: number;
	/** The root of the request that started the flight, whose admission its probes are sent under. */
	root: DispatchRefusalRecord | undefined;
	/** Set once that request was cancelled or refused, which ends the flight: no probe is sent under its admission. */
	ended: boolean;
}

const flights = new Map<string, ProbeFlight>();

function isChatCompletions(model: Model<Api>): model is Model<"openai-completions"> {
	return model.api === "openai-completions";
}

/** A known ladder on an unverified host tries the catalog's own dialect first, then the rest. */
function chatBatches(model: Model<Api>): readonly (readonly ThinkingProbeFormat[])[] {
	const resolved = isChatCompletions(model) && !model.thinking?.unverified ? model.compat.thinkingFormat : undefined;
	const first = CHAT_FORMATS.find(format => format === resolved) ?? "openai";
	return [[first], CHAT_FORMATS.filter(format => format !== first)];
}

function formatBatches(model: Model<Api>): readonly (readonly ThinkingProbeFormat[])[] {
	switch (model.api) {
		case "openai-completions":
			return chatBatches(model);
		case "openrouter":
			return $env.PI_OPENROUTER_RESPONSES === "0" ? chatBatches(model) : [["responses"]];
		case "openai-responses":
		case "azure-openai-responses":
			return [["responses"]];
		case "anthropic-messages":
			return [["anthropic-adaptive"], ["anthropic-budget"]];
		case "google-generative-ai":
		case "google-vertex":
			return [["google-level"], ["google-budget"]];
		default:
			return [];
	}
}

function hypothesis(format: ThinkingProbeFormat): ThinkingEnableCapability {
	return {
		checkedAt: Date.now(),
		format,
		efforts: TOGGLE_FORMATS[format] ? [Effort.High] : STANDARD_EFFORTS,
		observed: false,
		attempts: [],
	};
}

interface ProbeOutcome {
	accepted: boolean;
	observed: boolean;
}

/**
 * `"server-error"`: the host answered 500 or 501, a failure on the request itself; an overloaded or
 * unreachable upstream (502-504, 529) is plain inconclusive. Inconclusive alone too; the enable probe
 * counts it as a rejection only beside an accepted plain control, where the thinking fields are the
 * difference.
 */
type ProbeResult = ProbeOutcome | "server-error" | undefined;

/**
 * One small real request; `undefined` when it did not finish (quota, auth, transport, timeout). A probe the request's
 * admission refused ends the request it negotiates for: the refusal is rethrown, never read as an inconclusive probe.
 */
async function probeRequest<TApi extends Api>(
	candidate: Model<TApi>,
	request: Pick<SimpleStreamOptions, "reasoning" | "disableReasoning" | "maxTokens">,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root: DispatchRefusalRecord | undefined,
): Promise<ProbeResult> {
	const controller = new AbortController();
	const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	const signal = AbortSignal.any([controller.signal, timeout, ...(options.signal ? [options.signal] : [])]);
	let responseStatus: number | undefined;
	let payloadCount = 0;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const probeFetch: FetchImpl = async (input, init) => {
		// Validation retries would turn a rejected tier into a false positive.
		// Stop the adapter after its first rejected HTTP request; classification
		// below uses the original status, not the resulting local abort.
		const response = await fetchImpl(input, init);
		responseStatus = response.status;
		if (!response.ok) controller.abort();
		return response;
	};
	const context: Context = { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] };
	try {
		const result = await run(candidate, context, {
			apiKey: options.apiKey,
			credentialId: options.credentialId,
			oauthIdentity: options.oauthIdentity,
			headers: options.headers,
			fetch: probeFetch,
			signal,
			reasoning: request.reasoning,
			disableReasoning: request.disableReasoning,
			maxTokens: request.maxTokens,
			maxHttpAttempts: 1,
			maxRetryDelayMs: 0,
			maxInFlightRequests: options.maxInFlightRequests,
			beforeDispatch: options.beforeDispatch,
			streamFirstEventTimeoutMs: PROBE_TIMEOUT_MS,
			streamIdleTimeoutMs: PROBE_TIMEOUT_MS,
			cacheRetention: "none",
			statefulResponses: false,
			storeResponses: false,
			preferWebsockets: false,
			acceptEmptyResponse: true,
			loopGuard: { enabled: false },
			onPayload: () => {
				if (++payloadCount > 1) throw new Error("Thinking capability probes cannot retry");
			},
		}).result();
		options.signal?.throwIfAborted();
		if (responseStatus === 400 || responseStatus === 422) return { accepted: false, observed: false };
		if (responseStatus === 500 || responseStatus === 501) return "server-error";
		if (result.stopReason === "error" || result.stopReason === "aborted") return undefined;
		const observed =
			(result.usage.reasoningTokens ?? 0) > 0 ||
			result.content.some(
				block => block.type === "thinking" && (block.thinking.length > 0 || Boolean(block.thinkingSignature)),
			);
		return { accepted: true, observed };
	} catch (error) {
		root?.throwIfRefused();
		options.signal?.throwIfAborted();
		const status = responseStatus ?? AIError.status(error);
		if (status === 400 || status === 422) return { accepted: false, observed: false };
		if (status === 500 || status === 501) return "server-error";
		return undefined;
	} finally {
		controller.abort();
	}
}

/** `effort` is the ladder tier under test (none for toggles and the plain control); `sent` is the requested level. */
async function probeAttempt<TApi extends Api>(
	model: Model<TApi>,
	format: ThinkingProbeFormat,
	effort: Effort | undefined,
	sent: Effort | undefined,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root: DispatchRefusalRecord | undefined,
): Promise<ThinkingProbeAttempt | "server-error" | undefined> {
	// The plain control carries no thinking fields at all, whatever the model's ladder.
	const candidate =
		format === "none"
			? { ...model, reasoning: false, thinking: undefined }
			: applyThinkingCapability(model, { enable: hypothesis(format) });
	const outcome = await probeRequest(
		candidate,
		{ reasoning: sent, maxTokens: PROBE_OUTPUT_TOKENS },
		options,
		run,
		root,
	);
	return outcome === "server-error" || !outcome ? outcome : { format, effort, ...outcome };
}

function ladderComplete(
	format: ThinkingProbeFormat,
	rows: readonly ThinkingProbeAttempt[],
	effortCount: number,
): boolean {
	return rows.length === (TOGGLE_FORMATS[format] ? 1 : effortCount);
}

function capabilityFor(
	format: ThinkingProbeFormat,
	accepted: readonly ThinkingProbeAttempt[],
	attempts: readonly ThinkingProbeAttempt[],
): ThinkingEnableCapability {
	return {
		checkedAt: Date.now(),
		format,
		efforts: TOGGLE_FORMATS[format]
			? [Effort.High]
			: STANDARD_EFFORTS.filter(effort => accepted.some(attempt => attempt.effort === effort)),
		observed: accepted.some(attempt => attempt.observed),
		attempts,
	};
}

interface ProbeSelection {
	/** Present when some format was accepted or the probe settled on plain requests; `partial` when probes were inconclusive. */
	persist: ThinkingEnableCapability | undefined;
	/** Format and efforts for this turn, avoiding rejected probes unless even the plain check was refused. */
	dispatch: ThinkingEnableCapability;
}

async function probe<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root: DispatchRefusalRecord | undefined,
): Promise<ProbeSelection> {
	const batches = formatBatches(model);
	// A known ladder is lineage truth; only an unverified one tries every tier.
	const ladder: readonly Effort[] =
		model.thinking && !model.thinking.unverified ? getSupportedStandardEfforts(model) : STANDARD_EFFORTS;
	const requested = options.reasoning ?? Effort.High;
	const efforts = ladder.includes(requested) ? [requested, ...ladder.filter(effort => effort !== requested)] : ladder;
	// A toggle sends no tier, but the request must still name one the model serves.
	const toggleEffort = ladder.includes(Effort.High) ? Effort.High : (efforts[0] ?? Effort.High);
	const attempts: ThinkingProbeAttempt[] = [];
	// The neutral control distinguishes unsupported thinking from a model or
	// endpoint that cannot serve even a plain request. It shares the first batch.
	let baseline: ThinkingProbeAttempt | undefined;
	for (let index = 0; index < batches.length; index++) {
		const formats = batches[index];
		if (!formats) continue;
		const probed = new Map<ThinkingProbeFormat, ThinkingProbeAttempt[]>();
		const rowsOf = (format: ThinkingProbeFormat): readonly ThinkingProbeAttempt[] => probed.get(format) ?? [];
		const jobs: {
			format: ThinkingProbeFormat;
			effort: Effort | undefined;
			promise: Promise<ThinkingProbeAttempt | "server-error" | undefined>;
		}[] = [];
		for (const format of formats) {
			probed.set(format, []);
			for (const effort of TOGGLE_FORMATS[format] ? [undefined] : efforts) {
				jobs.push({
					format,
					effort,
					promise: probeAttempt(model, format, effort, effort ?? toggleEffort, options, run, root),
				});
			}
		}
		if (index === 0) {
			jobs.push({
				format: "none",
				effort: undefined,
				promise: probeAttempt(model, "none", undefined, undefined, options, run, root),
			});
		}
		const results = await Promise.all(jobs.map(job => job.promise));
		// A refused request learns nothing from the probes it sent before the refusal.
		root?.throwIfRefused();
		options.signal?.throwIfAborted();
		const plain = index === 0 ? results.at(-1) : undefined;
		if (plain && plain !== "server-error") {
			baseline = plain;
			attempts.push(plain);
		}
		const serverErrors: ThinkingProbeAttempt[] = [];
		for (let jobIndex = 0; jobIndex < jobs.length; jobIndex++) {
			const job = jobs[jobIndex];
			const result = results[jobIndex];
			if (!job || job.format === "none" || !result) continue;
			if (result === "server-error") {
				serverErrors.push({ format: job.format, effort: job.effort, accepted: false, observed: false });
				continue;
			}
			attempts.push(result);
			probed.get(job.format)?.push(result);
		}
		// With the plain control served, a format the host only ever answered with 500/501 fails on its
		// own fields (a relay forwarding unknown fields as SDK kwargs crashes instead of answering 400).
		// A 500/501 beside an accepted tier of the same format stays inconclusive.
		if (baseline?.accepted) {
			for (const rejected of serverErrors) {
				if (rowsOf(rejected.format).some(attempt => attempt.accepted)) continue;
				attempts.push(rejected);
				probed.get(rejected.format)?.push(rejected);
			}
		}
		// A quota, auth, transport, or timeout failure is not a rejection, and it
		// belongs only to the format that failed. A winning format whose own ladder
		// or a preferred format ahead of it did not finish is still proven for its
		// accepted tiers; cache it as partial so later turns retry the inconclusive
		// tiers after a short window instead of reprobing every turn.
		let priorComplete = true;
		for (const format of formats) {
			const rows = rowsOf(format);
			const complete = ladderComplete(format, rows, efforts.length);
			const accepted = rows.filter(attempt => attempt.accepted);
			if (accepted.length > 0) {
				const capability = capabilityFor(format, accepted, attempts);
				if (!priorComplete || !complete) capability.partial = true;
				return { persist: capability, dispatch: capability };
			}
			if (!complete) priorComplete = false;
		}
		// No format in this batch was accepted yet. If a format did not finish,
		// stop before later batches and dispatch its first unrejected hypothesis.
		for (const format of formats) {
			const rows = rowsOf(format);
			if (ladderComplete(format, rows, efforts.length)) continue;
			const rejected = new Set(
				rows.flatMap(attempt => (!attempt.accepted && attempt.effort !== undefined ? [attempt.effort] : [])),
			);
			if (TOGGLE_FORMATS[format] || rejected.size === 0) {
				return { persist: undefined, dispatch: { ...hypothesis(format), attempts } };
			}
			const usable = STANDARD_EFFORTS.filter(effort => !rejected.has(effort));
			return {
				persist: undefined,
				dispatch: { checkedAt: Date.now(), format, efforts: usable, observed: false, attempts },
			};
		}
	}
	if (baseline?.accepted) {
		const capability: ThinkingEnableCapability = {
			checkedAt: Date.now(),
			format: "none",
			efforts: [],
			observed: baseline.observed,
			attempts,
		};
		return { persist: capability, dispatch: capability };
	}
	// Every thinking dialect finished as a rejection. A plain check that never
	// completed is not a refusal, so send plain without saving; fall back to the
	// primary hypothesis only when the plain check was refused too.
	if (!baseline) {
		return {
			persist: undefined,
			dispatch: { checkedAt: Date.now(), format: "none", efforts: [], observed: false, attempts },
		};
	}
	const fallback = batches[0]?.[0] ?? "openai";
	return { persist: undefined, dispatch: { ...hypothesis(fallback), attempts } };
}

/**
 * Send every off encoding at once, the resolved one first; the first in preference order
 * that is accepted with no reasoning observed wins, else `"none"`. An unfinished request
 * ahead of the winner (or anywhere, without one) makes the result partial; `undefined`
 * when nothing finished.
 */
async function probeDisable<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root: DispatchRefusalRecord | undefined,
): Promise<ThinkingDisableCapability | undefined> {
	const resolved = isChatCompletions(model) ? model.compat.reasoningDisableMode : undefined;
	const modes = resolved === undefined ? DISABLE_CANDIDATES : [...new Set([resolved, ...DISABLE_CANDIDATES])];
	const outcomes = await Promise.all(
		modes.map(mode =>
			probeRequest(
				applyThinkingCapability(model, { disable: { checkedAt: Date.now(), mode, attempts: [] } }),
				{ disableReasoning: true, maxTokens: DISABLE_PROBE_OUTPUT_TOKENS },
				options,
				run,
				root,
			),
		),
	);
	root?.throwIfRefused();
	options.signal?.throwIfAborted();
	const attempts: ThinkingDisableAttempt[] = [];
	let winner: OpenAIReasoningDisableMode | undefined;
	let inconclusiveAhead = false;
	let inconclusive = false;
	for (let index = 0; index < modes.length; index++) {
		const mode = modes[index];
		const outcome = outcomes[index];
		if (mode === undefined) continue;
		if (!outcome || outcome === "server-error") {
			inconclusive = true;
			if (winner === undefined) inconclusiveAhead = true;
			continue;
		}
		attempts.push({ mode, ...outcome });
		if (winner === undefined && outcome.accepted && !outcome.observed) winner = mode;
	}
	if (attempts.length === 0) return undefined;
	const partial = winner === undefined ? inconclusive : inconclusiveAhead;
	return { checkedAt: Date.now(), mode: winner ?? "none", attempts, ...(partial && { partial }) };
}

function flightKey(direction: "enable" | "disable", model: Model<Api>, dbPath: string | undefined): string {
	return JSON.stringify([
		direction,
		dbPath,
		model.provider,
		model.api,
		model.baseUrl,
		model.requestModelId ?? model.id,
	]);
}

/**
 * One probe per key across concurrent turns; it is cancelled only when every waiter has gone. Its probes are sent
 * under the admission of the request that started it, so the flight ends with that request: with its refusal by that
 * admission, and with its cancellation, which leaves no live admission to send the flight's later probes under. A
 * waiter of another request, which neither ends, then negotiates again under its own admission, in a flight of its
 * own the other waiters left may join. A flight started without an admission keeps running for the waiters left when
 * its starter is cancelled.
 */
async function shareProbe(
	key: string,
	options: SimpleStreamOptions,
	root: DispatchRefusalRecord | undefined,
	start: (shared: SimpleStreamOptions) => Promise<ThinkingCapability>,
): Promise<ThinkingCapability> {
	for (;;) {
		let flight = flights.get(key);
		if (!flight) {
			const controller = new AbortController();
			const promise = start({ ...options, signal: controller.signal });
			const started: ProbeFlight = { controller, promise, waiters: 0, root, ended: false };
			flights.set(key, started);
			flight = started;
			// The starter's signal, which its root's refusal aborts too, ends a flight sent under its admission at once,
			// before a later probe could be admitted under it.
			const starter = root ? options.signal : undefined;
			const end = (): void => {
				started.ended = true;
				if (flights.get(key) === started) flights.delete(key);
				controller.abort();
			};
			if (starter?.aborted) end();
			else starter?.addEventListener("abort", end, { once: true });
			void promise
				.finally(() => {
					starter?.removeEventListener("abort", end);
					if (flights.get(key) === started) flights.delete(key);
				})
				.catch(() => {});
		}
		const joined = flight;
		joined.waiters++;
		try {
			return await untilAborted(options.signal, () => joined.promise);
		} catch (error) {
			// Only the end of a flight another request started, by that request's refusal or cancellation, is not this
			// request's outcome. The ended flight is already forgotten, so the next pass starts or joins a newer flight
			// under this request's admission.
			if (joined.root === root || options.signal?.aborted || !(joined.ended || joined.root?.refusal)) throw error;
		} finally {
			if (--joined.waiters === 0) joined.controller.abort();
		}
	}
}

async function learnEnable<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root: DispatchRefusalRecord | undefined,
): Promise<ThinkingCapability> {
	const dbPath = options.thinkingCapabilityDbPath;
	const cached = readThinkingCapability(model, dbPath);
	if (cached?.enable) return cached;
	return shareProbe(flightKey("enable", model, dbPath), options, root, async shared => {
		const selection = await probe(model, shared, run, root);
		if (!selection.persist) return { ...cached, enable: selection.dispatch };
		const saved = writeThinkingCapability(model, { enable: selection.persist }, dbPath);
		const enable = saved.enable ?? selection.persist;
		logger.debug("Learned thinking capability", {
			provider: model.provider,
			model: model.id,
			format: enable.format,
			efforts: enable.efforts,
			observed: enable.observed,
			partial: enable.partial === true,
		});
		// A complete half saved by another process outranks this run's partial evidence.
		return enable === selection.persist ? { ...saved, enable: selection.dispatch } : saved;
	});
}

async function learnDisable<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root: DispatchRefusalRecord | undefined,
): Promise<ThinkingCapability> {
	const dbPath = options.thinkingCapabilityDbPath;
	const cached = readThinkingCapability(model, dbPath);
	if (cached?.disable) return cached;
	return shareProbe(flightKey("disable", model, dbPath), options, root, async shared => {
		// Probe from the learned dialect, so its own off switch is the first candidate.
		const base = cached?.enable ? applyThinkingCapability(model, { enable: cached.enable }) : model;
		const disable = await probeDisable(base, shared, run, root);
		if (!disable) return { ...cached };
		const saved = writeThinkingCapability(model, { disable }, dbPath);
		logger.debug("Learned thinking off switch", {
			provider: model.provider,
			model: model.id,
			mode: saved.disable?.mode,
			partial: saved.disable?.partial === true,
		});
		return saved;
	});
}

function dispatchLearned<TApi extends Api>(
	learning: () => Promise<Model<TApi>>,
	context: Context,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	void (async () => {
		try {
			const learned = await learning();
			options.signal?.throwIfAborted();
			const inner = run(learned, context, {
				...options,
				reasoning: options.disableReasoning
					? options.reasoning
					: clampThinkingLevelForModel(learned, options.reasoning),
			});
			for await (const event of inner) {
				outer.push(event);
				if (outer.done) return;
			}
			if (!outer.done) outer.end(await inner.result());
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

/**
 * Resolve unknown thinking controls before dispatch, keeping probe traffic out of the caller's
 * transcript and session state. An effort request learns the on controls of an unverified
 * ladder or host dialect; an off request on an unverified chat-completions dialect learns
 * which encoding actually stops reasoning. `forceReasoningOff` (external scratchpads,
 * internal summaries) never probes: it applies only what earlier requests learned. Probes
 * belong to the request `root` governs: its refusal of one ends the request, stops further
 * probes and the real send, and saves no capability.
 */
export function withProbedThinking<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
	run: RunRequest<TApi>,
	root?: DispatchRefusalRecord,
): AssistantMessageEventStream {
	const thinking = model.thinking;
	if (!thinking || model.transport === "pi-native") return run(model, context, options);
	const dbPath = options.thinkingCapabilityDbPath;
	if (options.disableReasoning || options.forceReasoningOff) {
		// Off switches are chat-completions encodings.
		if (!thinking.dialectUnverified || !model.reasoning || model.api !== "openai-completions") {
			return run(model, context, options);
		}
		if (!options.disableReasoning) {
			const cached = readThinkingCapability(model, dbPath);
			return run(cached ? applyThinkingCapability(model, cached) : model, context, options);
		}
		return dispatchLearned(
			async () => applyThinkingCapability(model, await learnDisable(model, options, run, root)),
			context,
			options,
			run,
		);
	}
	if (
		options.reasoning === undefined ||
		(!thinking.unverified && !thinking.dialectUnverified) ||
		formatBatches(model).length === 0
	) {
		return run(model, context, options);
	}
	// Use a format this run accepted, or the first unrejected one; fall back to
	// the primary hypothesis only if even the plain check was refused.
	return dispatchLearned(
		async () => applyThinkingCapability(model, await learnEnable(model, options, run, root)),
		context,
		options,
		run,
	);
}
