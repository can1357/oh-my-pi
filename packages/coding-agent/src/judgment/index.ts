/**
 * Resolves the {@link Judge} that answers typed judgments through the `judge`
 * model role. The chain is re-resolved at most every {@link CANDIDATE_TTL_MS}
 * so live catalog discovery, role edits, credential changes, and session
 * fallback all take effect without recreating feature consumers, while bulk
 * callers (`judge_batch`) do not re-scan the whole catalog per item.
 *
 * Every provider attempt is attributed exactly once: native judgment
 * requests by {@link nativeJudge}, prompted chat attempts by the chat
 * backend's `onAttempt`. Each report reaches both {@link JudgeDeps.onUsage}
 * (the session ledger) and one `judgment` telemetry span, so a judgment backed
 * by a chat model is never billed again from its aggregated result.
 */
import {
	type AgentTelemetry,
	type AgentTelemetryConfig,
	recordJudgmentTelemetry,
	resolveTelemetry,
} from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type AssistantMessage,
	type BoxEdges,
	chatTextBackend,
	checkBoxQuestions,
	type ChoiceQuestion,
	createNativeJudge,
	idMap,
	type ImageContent,
	isGatewayCredentialsExhausted,
	isJudgmentApi,
	judgmentImagesWithin,
	nativeJudgmentImageBounds,
	nativeJudgmentSupportsBoxes,
	nativeJudgmentSupportsImages,
	type Judge,
	type JudgmentState,
	type JudgeOptions,
	type JudgmentGatewayRoute,
	type JudgmentRequest,
	type JudgmentResult,
	type Model,
	type NativeJudge,
	type Question,
	type Questions,
	type ScoreQuestion,
	type TextBackend,
	type TextCompletion,
	type TextPrompt,
	TextJudge,
	TYPESAFE_PROVIDER,
	tokenUsage,
	type Usage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isEmbeddedImageContent } from "@oh-my-pi/pi-ai/images/shared";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { cascadeRulesRevision } from "@oh-my-pi/pi-catalog/compat/cascade";
import { collapsedVariantAliasRevision } from "@oh-my-pi/pi-catalog/compat/collapse";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { JudgmentImageInput } from "@oh-my-pi/pi-catalog/compat/judgment-images";
import { calculateCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { normalizeModelContextImages } from "../utils/image-loading";
import { type FittedImage, fitImage } from "../utils/image-resize";
import { cfgNoJudge, cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { cfgJudgmentAttemptTimeoutMs } from "../config/model-settings";
import {
	formatModelStringWithRouting,
	resolveModelRoleValue,
	resolveRoleChain,
	type RoleChainCandidate,
} from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { CostGateApi } from "../session/cost-gate";
import type { JudgmentRecord, JudgmentRecordAnswer } from "../session/session-entries";
import { isModelUsageLedger, type ModelUsageLedger } from "../session/model-usage-journal";
import { getTinyLocalModelSpec } from "../tiny/models";
import localPromptTemplate from "../prompts/system/judgment-local.md" with { type: "text" };
import { tinyModelClient } from "../tiny/title-client";
import { type JsonValue as SecretJsonValue, type SecretObfuscator } from "../secrets/obfuscator";
import { SecretValueSet } from "../secrets/placeholder";
import { collectJsonKeysAndStringsRegexSecretValues, mapJsonKeysAndStrings } from "../secrets/placeholder-scan";
import { obfuscateProviderError } from "../secrets/provider-stream";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { type JudgmentCache, judgmentStateId, sharedJudgmentCache } from "./cache";

export * from "./cache";

/** Usage of one billed judgment attempt, recorded on the session ledger by callers. */
export interface JudgmentUsage {
	/** Why the judgment ran; see {@link JudgeDeps.purpose}. */
	purpose: string;
	/** Model role the call resolved through, or `typesafe` for native judgments. */
	role: string;
	api: string;
	provider: string;
	model: string;
	usage: Usage;
	stopReason: AssistantMessage["stopReason"];
	errorMessage?: string;
	/** Wall time of the provider request in milliseconds. */
	duration?: number;
	/** What a native judge was asked and answered; prompted backends report usage only. */
	judgment?: JudgmentRecord;
}

export interface JudgeDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** The session's active model, appended when the judge role does not already route to it. */
	sessionModel?: Model;
	sessionId?: string;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	/** Why the judgment runs (`find`, `ttsr`, `judge_batch`, …); labels ledger entries and telemetry spans. */
	purpose: string;
	/**
	 * Receives every billed attempt exactly once — failed ones included, cache
	 * hits never — and every answered on-device completion with zero usage.
	 * Wire {@link journalJudgmentUsage} here to bill the session.
	 */
	onUsage?: (usage: JudgmentUsage) => void;
	/** Host telemetry; every attempt, cache hits included, emits one `judgment` span. */
	telemetry?: AgentTelemetryConfig;
	/** Answer cache for native judgments; omitted runs every question against the provider. */
	cache?: JudgmentCache;
	/** The session tree's cost gate: refuses each candidate attempt at the cap and adds billed attempts' cost. */
	costGate?: CostGateApi;
	/**
	 * Model selector tried first, as an explicit candidate, before the `judge` role chain
	 * (which follows without duplicates). Resolved against the judge role's candidate pool
	 * with role-value syntax; a selector matching nothing is logged once and ignored.
	 */
	leadModel?: string;
	/** Optional secret obfuscator applied to judgment requests and thrown provider errors. */
	obfuscator?: SecretObfuscator | (() => SecretObfuscator | undefined);
}

/**
 * One attempt as observed by a backend wrapper, before {@link ChainJudge}
 * stamps its purpose. `questions`/`cachedQuestions` are set by native
 * judgments, which consult the answer cache.
 */
interface JudgmentAttempt extends Omit<JudgmentUsage, "purpose"> {
	startedAt: number;
	responseModel?: string;
	questions?: number;
	cachedQuestions?: number;
}

interface ObfuscationSnapshot {
	readonly obfuscator: SecretObfuscator | undefined;
	readonly wasObfuscating: boolean;
}

interface PreparedImages {
	images: ImageContent[];
	fitted?: FittedImage[];
}

/**
 * Build a {@link JudgeDeps.onUsage} that journals every billed judgment attempt
 * as a `model_usage` entry beneath the session leaf at record time, so
 * `getSessionStats()` counts it in session totals. Attempts that land after
 * the session changes are dropped by the ledger. Returns `undefined` when the
 * journal cannot record usage.
 */
export function journalJudgmentUsage(manager: Partial<ModelUsageLedger> | undefined): JudgeDeps["onUsage"] {
	if (!isModelUsageLedger(manager)) return undefined;
	const sessionId = manager.getSessionId();
	return usage => {
		manager.appendModelUsage(usage, { sessionId, parentId: manager.getLeafId() });
	};
}

/** One keyword per answer; OpenAI-compatible endpoints reject budgets below 16. */
const LOCAL_ANSWER_MAX_TOKENS = 16;
/** On-device reasoning models need room for the keyword after their `<think>` preamble. */
const LOCAL_REASONING_MAX_TOKENS = 1024;

/**
 * How long a candidate stays skipped after a rejection that may clear on the
 * route's side: a 404 for a model the route no longer serves, or a gateway's
 * 502 `upstream_credentials_exhausted`. Every judgment rebuilds the chain,
 * so without this each call re-pays the rejected request (plus a
 * credential-rotation round trip) before reaching the next candidate.
 * Account (401/402/403) and region (451) rejections last for the process:
 * they clear only when the user changes credentials, billing, or network.
 */
const CANDIDATE_REJECTION_COOLDOWN_MS = 5 * 60 * 1000;
/** A transient hang should not consume the next judgment's budget in the same session. */
const CANDIDATE_TIMEOUT_COOLDOWN_MS = 30_000;
/**
 * How long a resolved role chain is reused. Resolution filters the full
 * catalog (thousands of models) synchronously — milliseconds per call, which a
 * concurrent fan-out turns into sustained event-loop stalls. The chain is
 * shared by every judge built over the same settings and registry, since
 * per-call consumers (auto-thinking, subagent starts) resolve a fresh judge.
 */
const CANDIDATE_TTL_MS = 1_000;
/** Skip-until timestamps and reasons keyed by routed model identity, carried by the registry that produced the rejection. */
const kRejections = Symbol("judgment.rejections");
const kRejectionListeners = Symbol("judgment.rejectionListeners");
const kTimeouts = Symbol("judgment.timeouts");
/** Last resolved judge role chain, carried by the registry it was drawn from. */
const kRoleChain = Symbol("judgment.roleChain");
interface RegistryWithRejections extends ModelRegistry {
	[kRejections]?: Map<string, CandidateRejection>;
	[kRejectionListeners]?: Set<() => void>;
	[kTimeouts]?: Map<string, number>;
	[kRoleChain]?: {
		settings: Settings;
		revision: number;
		pool: Model[];
		roleChain: RoleChainCandidate[];
		list: RoleChainCandidate[];
		expiresAt: number;
	};
}

/**
 * The resolved `judge` role chain and its text {@link judgeRoleChain}, reused for {@link CANDIDATE_TTL_MS}
 * across judges over the same settings and registry. A settings change (e.g. a new judge role) resolves
 * afresh; registry or credential changes still wait out the TTL, so the live gate {@link hasNativeJudge} can
 * briefly see a different chain after a login or discovery change.
 */
function cachedJudgeRoleChain(
	settings: Settings,
	registry: RegistryWithRejections,
): { pool: Model[]; roleChain: RoleChainCandidate[]; list: RoleChainCandidate[] } {
	const now = Date.now();
	const revision = settings.revision;
	const cached = registry[kRoleChain];
	if (cached && cached.settings === settings && cached.revision === revision && now < cached.expiresAt) {
		return cached;
	}
	const pool = roleCandidatePool("judge", settings, registry);
	const roleChain = resolveRoleChain("judge", settings, pool);
	const entry = {
		settings,
		revision,
		pool,
		roleChain,
		list: textJudgeRoleChain(roleChain),
		expiresAt: now + CANDIDATE_TTL_MS,
	};
	registry[kRoleChain] = entry;
	return entry;
}

/** Append a compatible session model when no candidate is native and the chain does not already route to it. */
function withSessionFallback(
	candidates: RoleChainCandidate[],
	sessionModel: Model | undefined,
	requiresImages = false,
): RoleChainCandidate[] {
	if (
		!sessionModel ||
		candidates.some(candidate => kindOf(candidate) === "native") ||
		(requiresImages && !supportsImageJudgment(sessionModel))
	) {
		return candidates;
	}
	const sessionIdentity = formatModelStringWithRouting(sessionModel);
	if (candidates.some(candidate => formatModelStringWithRouting(candidate.model) === sessionIdentity)) {
		return candidates;
	}
	return [...candidates, { model: sessionModel, explicit: false }];
}

/** `lead` first as an explicit candidate, then `roleChain` without `lead`'s routed identity. */
function leadRoleChain(roleChain: RoleChainCandidate[], lead: Model): RoleChainCandidate[] {
	const identity = formatModelStringWithRouting(lead);
	return [
		{ model: lead, explicit: true },
		...roleChain.filter(candidate => formatModelStringWithRouting(candidate.model) !== identity),
	];
}

/** Which backend a judge-role candidate routes to: native System One decisions, on-device keywords, or a chat model. */
export type JudgeKind = "native" | "local" | "online";

/** Classify a role candidate by model API, never by provider identity. */
export function kindOf(candidate: RoleChainCandidate): JudgeKind;
export function kindOf(model: Model): JudgeKind;
export function kindOf(value: RoleChainCandidate | Model): JudgeKind {
	const model = "model" in value ? value.model : value;
	if (isJudgmentApi(model.api)) return "native";
	if (model.api === "local-inference") return "local";
	return "online";
}

/** Whether the model's actual judgment transport sends image input. */
function supportsImageJudgment(model: Model): boolean {
	switch (kindOf(model)) {
		case "native":
			return nativeJudgmentSupportsImages(model);
		case "local":
			return false;
		case "online":
			return sendsImageInputOnWire(model);
	}
}

/**
 * The `judge` role's candidates in attempt order, drawn from credentialed
 * judge-capable models. From the first native candidate on, only native
 * candidates remain: a prompted model never stands in for a failed native
 * judgment, whose calibrated probabilities it cannot reproduce.
 */
function textJudgeRoleChain(chain: RoleChainCandidate[]): RoleChainCandidate[] {
	const firstNative = chain.findIndex(candidate => kindOf(candidate) === "native");
	if (firstNative < 0) return chain;
	return chain.filter((candidate, index) => index < firstNative || kindOf(candidate) === "native");
}

/**
 * Filter candidates that cannot take `images` before applying the native-only tail policy. A native
 * judge gets each image fitted into its bounds ({@link fitNativeImages}), so only its image support and
 * count cap decide; prompted chat models normalize images per model, so their image support alone decides.
 */
function imageJudgeRoleChain(chain: RoleChainCandidate[], images: readonly ImageContent[]): RoleChainCandidate[] {
	return textJudgeRoleChain(
		chain.filter(candidate =>
			kindOf(candidate) === "native"
				? nativeTakesImages(candidate.model, images)
				: supportsImageJudgment(candidate.model),
		),
	);
}

/** Whether native `model` takes `images`: image support within its count cap. Size bounds never decide; {@link fitNativeImages} fits every image into them. */
function nativeTakesImages(model: Model, images: readonly ImageContent[]): boolean {
	const bounds = nativeJudgmentImageBounds(model);
	return bounds !== undefined && images.length <= (bounds.maxCount ?? images.length);
}

/** Whether `questions` include a box question, which only natives whose wire forwards them answer. */
function asksForBoxes(questions: Questions): boolean {
	for (const id in questions) if (questions[id].type === "box") return true;
	return false;
}

/** {@link FittedImage.content} of an image sent as is. */
const WHOLE_IMAGE: BoxEdges = { top: 0, bottom: 1, left: 0, right: 1 };

/**
 * `images` sized into `model`'s native judgment bounds, which the API enforces by rejecting rather than
 * resizing: an image within its even share of them is sent as is, any other goes through {@link fitImage}.
 * The share splits request-wide byte and patch caps so the fitted set also fits as a whole.
 */
async function fitNativeImages(model: Model, images: readonly ImageContent[]): Promise<FittedImage[]> {
	const bounds = nativeJudgmentImageBounds(model);
	if (!bounds) return images.map(image => ({ image, content: WHOLE_IMAGE }));
	const share: JudgmentImageInput = { ...bounds };
	if (bounds.maxTotalBytes !== undefined) {
		share.maxBytes = Math.min(bounds.maxBytes ?? Infinity, Math.floor(bounds.maxTotalBytes / images.length));
	}
	if (bounds.maxTotalPatches !== undefined) {
		share.maxTotalPatches = Math.floor(bounds.maxTotalPatches / images.length);
	}
	const fitted: FittedImage[] = [];
	// Sequential on purpose: each fit decodes and re-encodes a whole image.
	for (const image of images) {
		fitted.push(
			judgmentImagesWithin([image], share)
				? { image, content: WHOLE_IMAGE }
				: await fitImage(image, { ...share, maxPatches: share.maxTotalPatches }),
		);
	}
	return fitted;
}

/**
 * `result` with each box answer re-measured on the source image its question names: Jev measures the
 * image it was sent, and padding a fit shrinks the source to {@link FittedImage.content} of it. Answers
 * are copied, never mutated, since the answer cache may share them.
 */
function sourceBoxes<Q extends Questions>(
	questions: Q,
	result: JudgmentResult<Q>,
	fitted: readonly FittedImage[],
): JudgmentResult<Q> {
	let answers: Record<string, Answer> | undefined;
	for (const id in questions) {
		const question: Question = questions[id];
		const answer: Answer = result.answers[id];
		if (question.type !== "box" || answer.type !== "box") continue;
		answers ??= { ...result.answers };
		answers[id] = { ...answer, box: unfitBox(answer.box, fitted[question.image].content) };
	}
	// Only box answers change, and they stay box answers.
	return answers ? { ...result, answers: answers as JudgmentResult<Q>["answers"] } : result;
}

/** `box`, measured on a fitted canvas, measured on the source whose edges on it are `content`; edges in the padding clamp onto the source. */
function unfitBox(box: BoxEdges, content: BoxEdges): BoxEdges {
	const x = (edge: number) => Math.min(1, Math.max(0, (edge - content.left) / (content.right - content.left)));
	const y = (edge: number) => Math.min(1, Math.max(0, (edge - content.top) / (content.bottom - content.top)));
	return { top: y(box.top), bottom: y(box.bottom), left: x(box.left), right: x(box.right) };
}

interface GateRoleChain {
	registry: ModelRegistry;
	settingsRevision: number;
	usageOrder: readonly string[] | undefined;
	catalogRevision: object | undefined;
	rulesRevision: number;
	aliasRevision: number;
	pool: Model[];
	list: RoleChainCandidate[];
}

const kGateRoleChain = Symbol("judgment.gateRoleChain");
interface SettingsWithGateChain extends Settings {
	[kGateRoleChain]?: GateRoleChain;
}

/** The gate follows changes immediately, independently of the judge runtime's reuse window. */
function judgeRoleChain(settings: SettingsWithGateChain, registry: ModelRegistry): RoleChainCandidate[] {
	const previous = settings[kGateRoleChain];
	const cached = previous?.registry === registry ? previous : undefined;
	const settingsRevision = settings.revision; // Includes role aliases, fallbacks and provider order.
	const catalogRevision = registry.availableCatalogRevision;
	const sameSnapshot = cached && catalogRevision !== undefined && cached.catalogRevision === catalogRevision;
	const pool = sameSnapshot ? cached.pool : roleCandidatePool("judge", settings, registry);
	// A lazy pool can change without a catalog revision (e.g. a credential-aware extension).
	// Composition can also register new selector aliases; read their revision after the pool.
	const rulesRevision = cascadeRulesRevision();
	const aliasRevision = collapsedVariantAliasRevision();
	const usageOrder = settings.getStorage()?.getModelUsageOrder();
	if (
		cached &&
		cached.settingsRevision === settingsRevision &&
		cached.rulesRevision === rulesRevision &&
		cached.aliasRevision === aliasRevision &&
		(cached.usageOrder === usageOrder ||
			(usageOrder &&
				cached.usageOrder?.length === usageOrder.length &&
				usageOrder.every((key, index) => key === cached.usageOrder?.[index]))) &&
		(sameSnapshot ||
			(pool.length === cached.pool.length && pool.every((model, index) => model === cached.pool[index])))
	) {
		// An unrelated provider or MRU write can leave the actual resolution inputs unchanged.
		cached.catalogRevision = catalogRevision;
		cached.usageOrder = usageOrder;
		return cached.list;
	}
	const list = textJudgeRoleChain(resolveRoleChain("judge", settings, pool));
	settings[kGateRoleChain] = {
		registry,
		settingsRevision,
		catalogRevision,
		rulesRevision,
		aliasRevision,
		usageOrder,
		pool,
		list,
	};
	return list;
}

/** The candidate's rejection while it is still in force. */
function activeRejection(
	registry: RegistryWithRejections,
	candidate: RoleChainCandidate,
): CandidateRejection | undefined {
	const rejection = registry[kRejections]?.get(formatModelStringWithRouting(candidate.model));
	return rejection !== undefined && rejection.until > Date.now() ? rejection : undefined;
}

/**
 * Whether the `judge` role resolves first to a native judgment backend
 * (TypeSafe jev, OpenRouter or OpenAI Decisions, Workers AI Clef) rather than a
 * prompted on-device or chat model. Candidates under an active rejection
 * ({@link nativeJudgeRejection}) are skipped, as a judgment would skip them.
 * Judge-heavy features gate on it, e.g. the `find` tool under `find.enabled: auto`.
 */
export function hasNativeJudge(settings: Settings, registry: ModelRegistry, sessionModel?: Model): boolean {
	const primary = primaryJudgeCandidate(settings, registry, sessionModel);
	return primary !== undefined && kindOf(primary) === "native";
}

/**
 * Whether the `judge` role's first usable candidate is a native judge that takes images and answers box questions
 * (TypeSafe Jev 1.14+, OpenRouter Decisions). The act helpers send a screenshot only then.
 */
export function judgeAnswersBoxes(settings: Settings, registry: ModelRegistry, sessionModel?: Model): boolean {
	const primary = primaryJudgeCandidate(settings, registry, sessionModel);
	return primary !== undefined && kindOf(primary) === "native" && nativeJudgmentSupportsBoxes(primary.model);
}

/** The judge role's first candidate that no active rejection skips, as a judgment would try it. */
function primaryJudgeCandidate(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): RoleChainCandidate | undefined {
	return allowedJudgeCandidates(judgeRoleChain(settings, registry), settings, sessionModel).find(
		candidate => activeRejection(registry, candidate) === undefined,
	);
}

/**
 * Whether a judge-gated feature set to `mode` is on: `on` and `off` decide, and `auto` follows
 * {@link hasNativeJudge}. Gates `find` (`find.enabled`) and the act helpers (`act.enabled`).
 */
export function judgeGateOpen(
	mode: "auto" | "on" | "off",
	settings: Settings,
	registry: ModelRegistry | undefined,
	sessionModel?: Model,
): boolean {
	if (mode !== "auto") return mode === "on";
	return registry !== undefined && hasNativeJudge(settings, registry, sessionModel);
}

/**
 * Why the `judge` role, which routes to a native backend, has no usable candidate left: every candidate
 * is under an active rejection (a native chain gets no session fallback), rendered as `<route> <reason>`
 * for the first native one. Undefined when the chain has no native candidate or any candidate still works.
 */
export function nativeJudgeRejection(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel?: Model,
): string | undefined {
	// Skip resolving the role chain until some candidate was rejected.
	if (!(registry as RegistryWithRejections)[kRejections]?.size) return undefined;
	let first: string | undefined;
	for (const candidate of allowedJudgeCandidates(judgeRoleChain(settings, registry), settings, sessionModel)) {
		const rejection = activeRejection(registry, candidate);
		if (!rejection) return undefined;
		if (kindOf(candidate) === "native") {
			first ??= `${formatModelStringWithRouting(candidate.model)} ${rejection.reason}`;
		}
	}
	return first;
}

/**
 * Call `listener` whenever a judge candidate drawn from `registry` is newly rejected, so judge-gated
 * tools (`find` under `find.enabled: auto`) can be withdrawn. Returns the unsubscribe function.
 */
export function onJudgeRejection(registry: ModelRegistry, listener: () => void): () => void {
	const listeners = ((registry as RegistryWithRejections)[kRejectionListeners] ??= new Set());
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Restrict auxiliary judgments to the active provider when requested; an unknown provider fails closed. */
function allowedJudgeCandidates(
	candidates: RoleChainCandidate[],
	settings: Settings,
	sessionModel?: Model,
): RoleChainCandidate[] {
	if (!cfgNoJudge.get(settings) && !cfgOffline.get(settings)) return candidates;
	const provider = sessionModel?.provider;
	return provider ? candidates.filter(candidate => candidate.model.provider === provider) : [];
}

/** Resolve a live judge-role chain. Candidates resolve lazily and are reused for {@link CANDIDATE_TTL_MS}. With `deps.leadModel`, that model is tried first. */
export function resolveJudge(deps: JudgeDeps): ChainJudge {
	return new ChainJudge(deps);
}

/** What a per-turn classifier needs to judge on its session's behalf through {@link judgeNatively}. */
export interface NativeJudgmentDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionModel?: Model;
	sessionId?: string;
	signal?: AbortSignal;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	obfuscator?: SecretObfuscator | (() => SecretObfuscator | undefined);
}

/**
 * Answers `request` on the native backend the `judge` role resolves to, for per-turn classifiers
 * (auto-prewalk, auto-parallel) whose thresholds assume calibrated probabilities. Answers are shared
 * across the session tree through {@link sharedJudgmentCache}; usage is labelled `purpose`.
 * @throws when the cached role chain does not lead with a native backend (it can lag {@link hasNativeJudge}
 * after a credential or discovery change), after `timeoutMs`, on abort, or when the provider fails.
 */
export async function judgeNatively<Q extends Questions>(
	purpose: string,
	request: JudgmentRequest<Q>,
	deps: NativeJudgmentDeps,
	timeoutMs: number,
): Promise<JudgmentResult<Q>> {
	const judge = resolveJudge({
		settings: deps.settings,
		registry: deps.registry,
		sessionModel: deps.sessionModel,
		sessionId: deps.sessionId,
		purpose,
		onUsage: deps.onUsage,
		telemetry: deps.telemetry,
		cache: sharedJudgmentCache(),
		obfuscator: deps.obfuscator,
	});
	const timeout = AbortSignal.timeout(timeoutMs);
	const options = { signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout };
	return judge.withCandidate((candidate, kind) => {
		if (kind !== "native") throw new Error(`${purpose}: the judge role has no native backend`);
		return candidate.judge(request, options);
	}, options);
}

/**
 * Judge facade that falls through the live `judge` role chain. `withCandidate`
 * lets a caller choose candidate-specific questions while retaining the exact
 * same credential, failure, timeout, and abort semantics as ordinary `judge`.
 */
export class ChainJudge implements Judge {
	readonly label = "judge role chain";
	readonly #deps: JudgeDeps;
	readonly #telemetry: AgentTelemetry | undefined;
	/** Text-judgment candidates memoized per resolved chain; image candidates depend on each request's images. */
	#candidates: { chain: RoleChainCandidate[]; list: RoleChainCandidate[] } | undefined;
	#lead:
		| {
				source: { pool: Model[]; roleChain: RoleChainCandidate[]; list: RoleChainCandidate[] };
				roleChain: RoleChainCandidate[];
				list: RoleChainCandidate[];
		  }
		| undefined;
	#leadWarned = false;
	/** Without a session id, cooldowns belong to this judge, not every anonymous caller of the registry. */
	#anonymousTimeouts: Map<string, number> | undefined;

	constructor(deps: JudgeDeps) {
		this.#deps = deps;
		this.#telemetry = resolveTelemetry(deps.telemetry, deps.sessionId);
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: JudgeOptions = {},
	): Promise<JudgmentResult<Q>> {
		const requestImages = request.images ?? [];
		// Malformed input is the caller's error, not a candidate failure: reject it before trying any candidate.
		for (const [index, image] of requestImages.entries()) {
			if (!isEmbeddedImageContent(image)) {
				throw new AIError.ValidationError(
					`judgment: images[${index}] must contain non-empty base64 data and an image MIME type`,
				);
			}
		}
		checkBoxQuestions(request);
		const sendSnapshot = this.#snapshotObfuscator();
		const safeRequest =
			sendSnapshot.wasObfuscating && sendSnapshot.obfuscator
				? obfuscateJudgmentRequest(sendSnapshot.obfuscator, request)
				: request;
		return this.#withCandidate(
			async (candidateJudge, _kind, _model, prepared) => {
				if (!prepared) return candidateJudge.judge(safeRequest, options);
				const result = await candidateJudge.judge({ ...safeRequest, images: prepared.images }, options);
				return prepared.fitted ? sourceBoxes(safeRequest.questions, result, prepared.fitted) : result;
			},
			options,
			safeRequest,
			(safeRequest.images?.length ?? 0) === 0
				? undefined
				: async (model, kind) => {
						if (kind === "local") return undefined;
						const safeImages = safeRequest.images ?? [];
						const fitted = kind === "native" ? await fitNativeImages(model, safeImages) : undefined;
						// Judge images are not user attachments, so they keep the cap.
						const images = fitted
							? fitted.map(fit => fit.image)
							: ((await normalizeModelContextImages([...safeImages], { model, autoResize: true })) ?? []);
						return { images, fitted };
					},
			sendSnapshot,
		);
	}

	/**
	 * Model of the first judge-role candidate, i.e. the one a judgment routes to
	 * when it is credentialed and healthy. Used to price work before running it;
	 * undefined when no candidate resolves.
	 */
	primaryModel(): Model | undefined {
		return this.#resolveCandidates()[0]?.model;
	}

	async withCandidate<T>(run: (judge: Judge, kind: JudgeKind) => Promise<T>, options: JudgeOptions = {}): Promise<T> {
		return this.#withCandidate((judge, kind) => run(judge, kind), options);
	}

	/** Run `run` against each candidate able to answer `request` (any candidate when omitted) until one succeeds. */
	async #withCandidate<T>(
		run: (judge: Judge, kind: JudgeKind, model: Model, prepared?: PreparedImages) => Promise<T>,
		options: JudgeOptions,
		request?: JudgmentRequest,
		prepare?: (model: Model, kind: JudgeKind) => Promise<PreparedImages | undefined>,
		sendSnapshot?: ObfuscationSnapshot,
	): Promise<T> {
		const requiresImages = (request?.images?.length ?? 0) > 0;
		const signal = options.signal;
		const timeoutMs = cfgJudgmentAttemptTimeoutMs.get(this.#deps.settings);
		let lastFailure: string | undefined;
		let lastUnavailable: string | undefined;
		let compatibleCandidate = false;
		let unsupportedCandidate = false;
		const candidates = this.#resolveCandidates(request);
		const rejections = this.#rejections();
		const timeouts = this.#timeouts();
		// A slow judge only gives way to a fallback the user configured: the per-attempt deadline and the
		// timed-out-route skip apply while an explicit candidate remains, and a timeout never hands the work
		// to an implicit (priority-default or session) candidate.
		const lastExplicitIndex = candidates.findLastIndex(candidate => candidate.explicit);
		let timedOutBefore = false;
		for (const [index, candidate] of candidates.entries()) {
			if (signal?.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
			}
			if (timedOutBefore && !candidate.explicit) continue;
			const configuredFallbackRemains = index < lastExplicitIndex;
			const identity = formatModelStringWithRouting(candidate.model);
			const rejection = rejections.get(identity);
			if (rejection !== undefined) {
				if (rejection.until > Date.now()) {
					lastUnavailable = `${identity} ${rejection.reason} recently`;
					continue;
				}
				rejections.delete(identity);
			}
			const timeoutKey = `${this.#deps.sessionId ?? ""}\0${identity}`;
			if (configuredFallbackRemains && (timeouts.get(timeoutKey) ?? 0) > Date.now()) {
				lastUnavailable = `${identity} timed out recently`;
				timedOutBefore = true;
				continue;
			}
			// Outside the candidate's failure handling: a refusal ends the judgment.
			this.#deps.costGate?.admit();
			const kind = kindOf(candidate);
			let timeout: AbortSignal | undefined;
			const snapshot = sendSnapshot ?? this.#snapshotObfuscator();
			const { obfuscator, wasObfuscating } = snapshot;
			try {
				// Image fitting is local work, not evidence that a provider route has stalled.
				const prepared = prepare ? await untilAborted(signal, () => prepare(candidate.model, kind)) : undefined;
				timeout = kind === "native" && configuredFallbackRemains ? AbortSignal.timeout(timeoutMs) : undefined;
				const candidateSignal = timeout ? (signal ? AbortSignal.any([signal, timeout]) : timeout) : signal;
				const judge = await untilAborted(candidateSignal, () =>
					this.#createJudge(candidate, candidateSignal, snapshot),
				);
				if (!judge) {
					lastUnavailable = `no API key for ${candidate.model.provider}/${candidate.model.id}`;
					continue;
				}
				if (requiresImages && judge.supportsImages !== true) {
					unsupportedCandidate = true;
					lastUnavailable = `${identity} does not support image inputs`;
					continue;
				}
				compatibleCandidate = true;
				const wrappedJudge: Judge =
					request === undefined && wasObfuscating && obfuscator
						? {
								supportsImages: judge.supportsImages,
								label: judge.label,
								judge: (req, opts) => judge.judge(obfuscateJudgmentRequest(obfuscator, req), opts),
							}
						: judge;
				return await withCredentialRedaction(
					isSecretsScannerEnabled(cfgSecretsEnabled.get(this.#deps.settings)),
					() => untilAborted(candidateSignal, () => run(wrappedJudge, kind, candidate.model, prepared)),
				);
			} catch (error) {
				if (signal?.aborted) {
					throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
				}
				const timedOut =
					timeout !== undefined && (timeout.aborted || (error instanceof Error && error.name === "TimeoutError"));
				if (!timedOut && isAbortOrTimeout(error)) throw error;
				const rejected = rejectionOf(error);
				if (rejected) {
					const fresh = !rejections.has(identity);
					rejections.set(identity, { until: Date.now() + rejected.cooldownMs, reason: rejected.reason });
					if (fresh) this.#notifyRejection();
				}
				if (timedOut) {
					timeouts.set(timeoutKey, Date.now() + CANDIDATE_TIMEOUT_COOLDOWN_MS);
					timedOutBefore = true;
				}
				const safeError =
					wasObfuscating && obfuscator
						? obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error))
						: error;
				lastFailure = safeError instanceof Error ? safeError.message : String(safeError);
				logger.warn("judgment candidate failed", {
					candidate: identity,
					status: AIError.status(safeError),
					error: lastFailure,
					skippedForMs: rejected
						? Number.isFinite(rejected.cooldownMs)
							? rejected.cooldownMs
							: "session"
						: timedOut
							? CANDIDATE_TIMEOUT_COOLDOWN_MS
							: undefined,
				});
			}
		}
		if (requiresImages && !compatibleCandidate && unsupportedCandidate) {
			throw new Error("judgment: no compatible judge candidate supports images");
		}
		if (candidates.length === 0) {
			if (request && asksForBoxes(request.questions)) {
				throw new Error("judgment: no judge candidate answers box questions");
			}
			if (requiresImages) throw new Error("judgment: no compatible judge candidate supports images");
			throw new Error("judgment: no judge model available");
		}
		throw new Error(`judgment: every judge candidate failed: ${lastFailure ?? lastUnavailable ?? "unknown error"}`);
	}

	#resolveObfuscator(): SecretObfuscator | undefined {
		const source = this.#deps.obfuscator;
		return typeof source === "function" ? source() : source;
	}

	#snapshotObfuscator(): ObfuscationSnapshot {
		const obfuscator = this.#resolveObfuscator();
		return { obfuscator, wasObfuscating: obfuscator?.obfuscates() === true };
	}

	/** Attribute one attempt: the ledger unless answered wholly from cache, and one telemetry span. */
	#report(attempt: JudgmentAttempt, snapshot: ObfuscationSnapshot): void {
		const { startedAt, responseModel, questions, cachedQuestions, errorMessage, ...rest } = attempt;
		const { obfuscator, wasObfuscating } = snapshot;
		const safeErrorMessage =
			errorMessage !== undefined && wasObfuscating && obfuscator?.hasSecrets()
				? obfuscator.withOutputRedaction(() => obfuscator.obfuscate(errorMessage))
				: errorMessage;
		const usage: JudgmentUsage = { purpose: this.#deps.purpose, ...rest, errorMessage: safeErrorMessage };
		if (questions === undefined || cachedQuestions !== questions) {
			this.#deps.costGate?.record(usage.usage.cost.total);
			this.#deps.onUsage?.(usage);
		}
		recordJudgmentTelemetry(this.#telemetry, {
			provider: usage.provider,
			model: usage.model,
			responseModel,
			purpose: usage.purpose,
			usage: usage.usage,
			stopReason: usage.stopReason,
			errorMessage: usage.errorMessage,
			startTime: startedAt,
			questions,
			cachedQuestions,
		}).catch(error => logger.warn("judgment telemetry failed", { error: String(error) }));
	}

	#rejections(): Map<string, CandidateRejection> {
		const registry: RegistryWithRejections = this.#deps.registry;
		return (registry[kRejections] ??= new Map());
	}

	#notifyRejection(): void {
		const registry: RegistryWithRejections = this.#deps.registry;
		for (const listener of registry[kRejectionListeners] ?? []) {
			try {
				listener();
			} catch (error) {
				logger.warn("judgment rejection listener failed", { error: String(error) });
			}
		}
	}

	#timeouts(): Map<string, number> {
		const registry: RegistryWithRejections = this.#deps.registry;
		const timeouts =
			this.#deps.sessionId === undefined
				? (this.#anonymousTimeouts ??= new Map())
				: (registry[kTimeouts] ??= new Map());
		const now = Date.now();
		for (const [identity, expiresAt] of timeouts) {
			if (expiresAt <= now) timeouts.delete(identity);
		}
		return timeouts;
	}

	#roleChains(): { roleChain: RoleChainCandidate[]; list: RoleChainCandidate[] } {
		const { settings, registry, leadModel, purpose } = this.#deps;
		const cached = cachedJudgeRoleChain(settings, registry);
		const selector = leadModel?.trim();
		if (!selector) return cached;
		if (this.#lead?.source === cached) return this.#lead;
		const resolved = resolveModelRoleValue(selector, cached.pool, { settings });
		if (!resolved.model && !this.#leadWarned) {
			this.#leadWarned = true;
			logger.warn("judgment lead model matched no judge candidate; using the judge role chain", {
				leadModel: selector,
				purpose,
				warning: resolved.warning,
			});
		}
		const roleChain = resolved.model ? leadRoleChain(cached.roleChain, resolved.model) : cached.roleChain;
		const list = resolved.model ? textJudgeRoleChain(roleChain) : cached.list;
		this.#lead = { source: cached, roleChain, list };
		return this.#lead;
	}

	#resolveCandidates(request?: JudgmentRequest): RoleChainCandidate[] {
		const { sessionModel } = this.#deps;
		const resolved = this.#roleChains();
		const restricted = cfgNoJudge.get(this.#deps.settings) || cfgOffline.get(this.#deps.settings);
		if (restricted && !sessionModel?.provider) return [];
		const roleChain = restricted
			? allowedJudgeCandidates(resolved.roleChain, this.#deps.settings, sessionModel)
			: resolved.roleChain;
		const chain = restricted ? textJudgeRoleChain(roleChain) : resolved.list;
		const images = request?.images ?? [];
		// A prompted model cannot locate anything, so no session fallback either.
		if (request && asksForBoxes(request.questions)) {
			return roleChain.filter(
				candidate => nativeJudgmentSupportsBoxes(candidate.model) && nativeTakesImages(candidate.model, images),
			);
		}
		if (images.length > 0) return withSessionFallback(imageJudgeRoleChain(roleChain, images), sessionModel, true);
		if (restricted) return withSessionFallback(chain, sessionModel);
		if (chain === this.#candidates?.chain) return this.#candidates.list;
		const list = withSessionFallback(chain, sessionModel);
		this.#candidates = { chain, list };
		return list;
	}

	async #createJudge(
		candidate: RoleChainCandidate,
		signal: AbortSignal | undefined,
		snapshot: ObfuscationSnapshot,
	): Promise<Judge | undefined> {
		const model = candidate.model;
		if (model.api === "local-inference") {
			return new TextJudge(new LocalTextBackend(model.id, attempt => this.#report(attempt, snapshot)));
		}
		if (!(await this.#deps.registry.getApiKey(model, this.#deps.sessionId, { signal }))) return undefined;
		const apiKey = this.#deps.registry.resolver(model, this.#deps.sessionId);
		if (isJudgmentApi(model.api)) {
			const headers = await this.#deps.registry.resolveModelHeaders(model, signal);
			const judge = createNativeJudge(model, { apiKey, headers });
			const registry = this.#deps.registry;
			return withCandidateSignal(
				nativeJudge(
					judge,
					model,
					this.#deps.cache,
					attempt => this.#report(attempt, snapshot),
					route => servedCatalogModel(registry, model, route),
				),
				signal,
			);
		}
		// Resolve metadata after getApiKey so the session-sticky credential is recorded first.
		const metadata = this.#deps.metadataResolver?.(model.provider);
		const backend = chatTextBackend(model, {
			apiKey,
			sessionId: this.#deps.sessionId,
			metadata,
			// Sole attribution point for prompted judgments: TextJudge's result.usage
			// aggregates these same attempts and must never be billed again.
			onAttempt: attempt =>
				this.#report(
					{
						role: "judge",
						api: attempt.api,
						provider: attempt.provider,
						model: attempt.model,
						usage: attempt.usage,
						stopReason: attempt.stopReason,
						errorMessage: attempt.errorMessage,
						duration: attempt.duration,
						startedAt: attempt.timestamp,
					},
					snapshot,
				),
		});
		return new TextJudge(backend);
	}
}

/** Keyword completions through the shared on-device tiny-model worker. */
class LocalTextBackend implements TextBackend {
	readonly api = "local-inference";
	readonly provider = "local";
	readonly guardState = false;
	readonly model: string;
	readonly #reasoning: boolean;
	readonly #report: (attempt: JudgmentAttempt) => void;

	constructor(modelId: string, report: (attempt: JudgmentAttempt) => void) {
		this.model = modelId;
		this.#report = report;
		this.#reasoning = getTinyLocalModelSpec(modelId)?.reasoning === true;
	}

	async complete(judgment: TextPrompt, options: JudgeOptions): Promise<TextCompletion> {
		// Sub-2B models answer a bare user message as a question (or echo the
		// system prompt); one merged turn ending in `Answer:` keeps them classifying.
		const startedAt = Date.now();
		const text = await tinyModelClient.complete(
			this.model,
			prompt.render(localPromptTemplate, { system: judgment.system, state: judgment.user }),
			{
				maxTokens: this.#reasoning ? LOCAL_REASONING_MAX_TOKENS : LOCAL_ANSWER_MAX_TOKENS,
				signal: options.signal,
			},
		);
		if (!text) throw new Error(`judgment: local model ${this.model} returned no output`);
		// On-device work bills nothing. An empty result may never have reached the worker, so only a
		// produced answer is reported.
		this.#report({
			role: "judge",
			api: this.api,
			provider: this.provider,
			model: this.model,
			usage: tokenUsage(0, 0),
			stopReason: "stop",
			duration: Date.now() - startedAt,
			startedAt,
		});
		return { text };
	}
}

/** Bind native transport cancellation even when a withCandidate callback omits its call options. */
function withCandidateSignal(judge: Judge, parent: AbortSignal | undefined): Judge {
	return {
		label: judge.label,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		async judge<Q extends Questions>(
			request: JudgmentRequest<Q>,
			options?: JudgeOptions,
		): Promise<JudgmentResult<Q>> {
			const signal = parent
				? options?.signal && options.signal !== parent
					? AbortSignal.any([parent, options.signal])
					: parent
				: options?.signal;
			return judge.judge(request, { ...options, signal });
		},
	};
}

/** `answers` reduced to the headline values a `model_usage` entry journals. */
function journaledAnswers(answers: Readonly<Record<string, Answer>>): Record<string, JudgmentRecordAnswer> {
	const journaled: Record<string, JudgmentRecordAnswer> = idMap();
	for (const id in answers) {
		const answer = answers[id];
		switch (answer.type) {
			case "noul":
				journaled[id] = answer.noul;
				break;
			case "choice":
				journaled[id] = [answer.choice, answer.confidence];
				break;
			case "score":
				journaled[id] = [answer.score, answer.confidence];
				break;
			case "box":
				journaled[id] = [answer.box.top, answer.box.bottom, answer.box.left, answer.box.right, answer.confidence];
				break;
		}
	}
	return journaled;
}

/**
 * The priced catalog model behind a gateway-reported route: the gateway-qualified id under the requested
 * model's provider (`<gateway>/<provider>/<model>`), then the plain upstream `<provider>/<model>`.
 * Entries without known pricing are skipped (zero rates count only when the catalog declares them, e.g. a
 * free tier); `undefined` when none is priced.
 */
function servedCatalogModel(registry: ModelRegistry, requested: Model, route: JudgmentGatewayRoute): Model | undefined {
	const qualified = `${route.provider}/${route.model}`;
	const references: [string, string][] = [
		[requested.provider, qualified],
		[route.provider, route.model],
	];
	for (const [provider, id] of references) {
		const served = registry.find(provider, id);
		if (!served) continue;
		const pricing = getModelPricingStatus(served);
		if (pricing !== "unknown" && pricing !== "variable") return served;
	}
	return undefined;
}

/**
 * Native judgment backend. Questions already answered about the same state
 * under this model come from `cache`; only the rest reach the provider (none
 * when every answer is cached). Each call reports exactly one attempt — failed
 * requests included so the ledger shows why a judgment errored — carrying the
 * state's identity and the answers the provider produced. Most judgment
 * APIs report tokens only, so a response without a billed amount is priced from
 * the catalog model (the served one when a gateway reports routing to another
 * model the catalog prices, else the requested one); a route that bills
 * (OpenRouter) keeps its reported cost. An answer a gateway routed to another
 * model is never cached. Attempts and results carry the catalog id, not the
 * wire id the judge sends.
 */
function nativeJudge(
	judge: NativeJudge,
	model: Model,
	cache: JudgmentCache | undefined,
	report: (attempt: JudgmentAttempt) => void,
	servedModel: (route: JudgmentGatewayRoute) => Model | undefined,
): Judge {
	const cacheModel = `${model.provider}/${model.id}`;
	return {
		label: judge.label,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		async judge<Q extends Questions>(
			request: JudgmentRequest<Q>,
			options?: JudgeOptions,
		): Promise<JudgmentResult<Q>> {
			const startedAt = Date.now();
			const cacheRequest =
				request.images === undefined
					? request
					: {
							...request,
							images: request.images.map(image => ({
								...image,
								detail: judge.effectiveImageDetail(image.detail),
							})),
						};
			const cached = cache?.lookup(cacheModel, cacheRequest);
			const known = cached?.answers ?? idMap<Answer>();
			const pending: Questions = idMap();
			let questions = 0;
			let pendingCount = 0;
			for (const id in request.questions) {
				questions++;
				if (known[id] !== undefined) continue;
				pending[id] = request.questions[id];
				pendingCount++;
			}
			const attempt = {
				role: TYPESAFE_PROVIDER,
				api: judge.api,
				provider: judge.provider,
				model: model.id,
				startedAt,
				questions,
				cachedQuestions: questions - pendingCount,
			};
			// Journaled with the attempt's usage; a failed request has no answers to add.
			const judgment: JudgmentRecord = {
				state: cached?.stateId ?? judgmentStateId(cacheRequest),
				answers: {},
				...(pendingCount < questions ? { cached: questions - pendingCount } : {}),
			};
			let fresh: JudgmentResult | undefined;
			// Provider round trip only; a judgment answered wholly from the cache sends nothing.
			let duration = 0;
			if (pendingCount > 0 || questions === 0) {
				let partial = tokenUsage(0, 0);
				const sentAt = Date.now();
				try {
					fresh = await judge.judge(
						{
							state: request.state,
							questions: pending,
							...(request.images === undefined ? {} : { images: request.images }),
						},
						{
							signal: options?.signal,
							// Each request is priced at the model its own route reports, before a split judgment sums them.
							priceUsage: (usage, route) => calculateCost((route && servedModel(route)) ?? model, usage),
							onPartialUsage: usage => {
								partial = usage;
							},
						},
					);
				} catch (error) {
					report({
						...attempt,
						usage: partial,
						stopReason: isAbortOrTimeout(error) ? "aborted" : "error",
						errorMessage: error instanceof Error ? error.message : String(error),
						duration: Date.now() - sentAt,
						judgment,
					});
					throw error;
				}
				duration = Date.now() - sentAt;
				// A routed answer came from whatever model the gateway chose this time; never cache it.
				if (cache && cached && fresh.gatewayRoute === undefined) cache.record(cacheModel, cached, pending, fresh);
			}
			const usage = fresh?.usage ?? tokenUsage(0, 0);
			report({
				...attempt,
				usage,
				stopReason: "stop",
				responseModel: fresh?.model,
				duration,
				judgment: fresh ? { ...judgment, answers: journaledAnswers(fresh.answers) } : judgment,
			});
			const answers: Record<string, Answer> = idMap();
			for (const id in request.questions) {
				const answer = known[id] ?? fresh?.answers[id];
				if (answer) answers[id] = answer;
			}
			return {
				api: judge.api,
				provider: judge.provider,
				model: fresh?.model ?? model.id,
				// Every id was answered by the cache or by `fresh`, which NativeJudge validated per question type.
				answers: answers as JudgmentResult<Q>["answers"],
				usage,
				...(fresh?.gatewayRoute === undefined ? {} : { gatewayRoute: fresh.gatewayRoute }),
			};
		},
	};
}

/** Why a candidate is skipped until {@link CandidateRejection.until}; rendered as `<identity> <reason> recently`. */
interface CandidateRejection {
	until: number;
	reason: string;
}

/**
 * A rejection the route keeps answering until something changes out of band, with how long to skip the
 * candidate: a credential or billing rejection of the account and a regional block (451) for the rest of
 * the process; a 404 for a model the route does not serve, or a gateway 502 saying every upstream key for
 * the model failed, for {@link CANDIDATE_REJECTION_COOLDOWN_MS}. Else `undefined`.
 */
function rejectionOf(error: unknown): { reason: string; cooldownMs: number } | undefined {
	if (isGatewayCredentialsExhausted(error)) {
		return { reason: "had no usable gateway credentials", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
	}
	const status = AIError.status(error);
	switch (status) {
		case 401:
		case 402:
		case 403:
			return { reason: `rejected the account (${status})`, cooldownMs: Number.POSITIVE_INFINITY };
		case 451:
			return { reason: "is unavailable in this region (451)", cooldownMs: Number.POSITIVE_INFINITY };
		case 404:
			return { reason: "did not serve the model", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
		default:
			return undefined;
	}
}

function isAbortOrTimeout(error: unknown): boolean {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
	return AIError.is(AIError.classify(error), AIError.Flag.Abort);
}

function obfuscateJudgmentRequest<Q extends Questions>(
	obfuscator: SecretObfuscator,
	request: JudgmentRequest<Q>,
): JudgmentRequest<Q> {
	if (!obfuscator.obfuscates()) return request;
	return obfuscator.batch(() => {
		const sharedRegexSecretValues = new SecretValueSet();
		const collect = (text: string): string => {
			for (const value of obfuscator.collectRegexSecretValuesForObfuscation(text)) {
				sharedRegexSecretValues.add(value);
			}
			return text;
		};
		if (typeof request.state === "string") collect(request.state);
		else {
			for (const value of collectJsonKeysAndStringsRegexSecretValues(obfuscator, request.state as SecretJsonValue)) {
				sharedRegexSecretValues.add(value);
			}
		}
		for (const q of Object.values(request.questions)) {
			collect(q.instructions);
			if (q.type === "choice") {
				for (const rubric of Object.values(q.criteria)) {
					if (typeof rubric === "string") collect(rubric);
				}
			} else if (q.type === "noul" && q.criteria) {
				if (typeof q.criteria.true === "string") collect(q.criteria.true);
				if (typeof q.criteria.false === "string") collect(q.criteria.false);
			} else if (q.type === "score") {
				for (const item of q.criteria) collect(item);
			}
		}
		for (const image of request.images ?? []) {
			if (typeof image.url === "string" && !image.url.startsWith("data:")) collect(image.url);
			if (typeof image.providerFile?.id === "string") collect(image.providerFile.id);
			if (typeof image.providerFile?.uri === "string") collect(image.providerFile.uri);
		}

		const redact = (text: string): string => obfuscator.obfuscate(text, sharedRegexSecretValues);
		const state: JudgmentState =
			typeof request.state === "string"
				? redact(request.state)
				: (mapJsonKeysAndStrings(request.state as SecretJsonValue, redact) as JudgmentState);

		let questionsChanged = false;
		const mappedQuestions: Record<string, Question> = {};
		for (const [id, q] of Object.entries(request.questions)) {
			if (redact(id) !== id) {
				throw new Error("Judgment question IDs cannot contain secrets.");
			}
			const instructions = redact(q.instructions);
			let mapped: Question = q;
			if (q.type === "choice") {
				for (const label of Object.keys(q.criteria)) {
					if (redact(label) !== label) {
						throw new Error("Judgment choice labels cannot contain secrets.");
					}
				}
				let criteriaChanged = false;
				const criteria: Record<string, string | null> = {};
				for (const [label, rubric] of Object.entries(q.criteria)) {
					const nextRubric = typeof rubric === "string" ? redact(rubric) : rubric;
					if (nextRubric !== rubric) criteriaChanged = true;
					criteria[label] = nextRubric;
				}
				if (instructions !== q.instructions || criteriaChanged) {
					mapped = {
						...q,
						instructions,
						criteria: criteriaChanged ? (criteria as ChoiceQuestion["criteria"]) : q.criteria,
					};
				}
			} else if (q.type === "noul") {
				let criteria = q.criteria;
				if (criteria) {
					const t = typeof criteria.true === "string" ? redact(criteria.true) : criteria.true;
					const f = typeof criteria.false === "string" ? redact(criteria.false) : criteria.false;
					if (t !== criteria.true || f !== criteria.false) criteria = { ...criteria, true: t, false: f };
				}
				if (instructions !== q.instructions || criteria !== q.criteria) {
					mapped = { ...q, instructions, criteria };
				}
			} else if (q.type === "score") {
				const [first, second, ...rest] = q.criteria;
				const nextFirst = redact(first);
				const nextSecond = redact(second);
				let criteriaChanged = nextFirst !== first || nextSecond !== second;
				const nextRest = rest.map(item => {
					const next = redact(item);
					if (next !== item) criteriaChanged = true;
					return next;
				});
				if (instructions !== q.instructions || criteriaChanged) {
					const nextCriteria: ScoreQuestion["criteria"] = [nextFirst, nextSecond, ...nextRest];
					mapped = {
						...q,
						instructions,
						criteria: criteriaChanged ? nextCriteria : q.criteria,
					};
				}
			} else if (instructions !== q.instructions) {
				mapped = { ...q, instructions };
			}
			if (mapped !== q) questionsChanged = true;
			mappedQuestions[id] = mapped;
		}
		const questions = questionsChanged ? (mappedQuestions as Q) : request.questions;

		let imagesChanged = false;
		const mappedImages = request.images?.map(image => {
			const url = typeof image.url === "string" && !image.url.startsWith("data:") ? redact(image.url) : image.url;
			let providerFile = image.providerFile;
			if (providerFile) {
				const id = typeof providerFile.id === "string" ? redact(providerFile.id) : providerFile.id;
				const uri = typeof providerFile.uri === "string" ? redact(providerFile.uri) : providerFile.uri;
				if (id !== providerFile.id || uri !== providerFile.uri) providerFile = { ...providerFile, id, uri };
			}
			if (url !== image.url || providerFile !== image.providerFile) {
				imagesChanged = true;
				return { ...image, url, providerFile };
			}
			return image;
		});
		const images = imagesChanged ? mappedImages : request.images;

		if (state === request.state && questions === request.questions && images === request.images) {
			return request;
		}
		return { ...request, state, questions, images };
	});
}
