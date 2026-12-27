/**
 * Resolves the {@link Judge} that answers typed judgments through the `judge`
 * model role. Supports text, JSON state, images, audio, video, and documents
 * (PDFs) with per-candidate capability negotiation, native-only tail fallback,
 * local image fitting, multimodal answer caching, and usage attribution.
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
	type CanonicalJudgmentRequest,
	capabilitiesAcceptRequest,
	chatTextBackend,
	checkBoxQuestions,
	createNativeJudge,
	idMap,
	type ImageContent,
	isGatewayCredentialsExhausted,
	isJudgmentApi,
	type Judge,
	type JudgeOptions,
	type JudgmentCapabilities,
	type JudgmentGatewayRoute,
	type JudgmentMedia,
	type JudgmentRequest,
	type JudgmentResult,
	judgmentImagesWithin,
	materializeMediaBase64,
	type Model,
	type NativeJudge,
	nativeJudgmentImageBounds,
	nativeJudgmentSupportsBoxes,
	normalizeJudgmentRequest,
	type Question,
	type Questions,
	resolveChatJudgmentCapabilities,
	resolveNativeJudgmentCapabilities,
	type TextBackend,
	type TextCompletion,
	type TextPrompt,
	TextJudge,
	TYPESAFE_PROVIDER,
	tokenUsage,
	type Usage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { GeminiFilesError } from "@oh-my-pi/pi-ai/providers/google-files";
import { cascadeRulesRevision } from "@oh-my-pi/pi-catalog/compat/cascade";
import { collapsedVariantAliasRevision } from "@oh-my-pi/pi-catalog/compat/collapse";
import type { JudgmentImageInput } from "@oh-my-pi/pi-catalog/compat/judgment-images";
import { calculateCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgNoJudge, cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	resolveModelRoleValue,
	resolveRoleChain,
	type RoleChainCandidate,
} from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import {
	cfgJudgmentAttemptTimeoutMs,
	cfgJudgmentMediaProcessingTimeoutMs,
	cfgJudgmentMediaUpload,
	cfgJudgmentMediaUploadConcurrency,
	cfgJudgmentMediaUploadTimeoutMs,
} from "../config/model-settings";
import type { Settings } from "../config/settings";
import localPromptTemplate from "../prompts/system/judgment-local.md" with { type: "text" };
import type { CostGateApi } from "../session/cost-gate";
import { isModelUsageLedger, type ModelUsageLedger } from "../session/model-usage-journal";
import type { JudgmentRecord, JudgmentRecordAnswer } from "../session/session-entries";
import { getTinyLocalModelSpec } from "../tiny/models";
import { tinyModelClient } from "../tiny/title-client";
import { normalizeModelContextImages } from "../utils/image-loading";
import { type FittedImage, fitImage } from "../utils/image-resize";
import { type JudgmentCache, judgmentStateKeyAsync, sharedJudgmentCache } from "./cache";

export * from "./cache";
export * from "./media";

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
	 */
	onUsage?: (usage: JudgmentUsage) => void;
	/** Host telemetry; every attempt, cache hits included, emits one `judgment` span. */
	telemetry?: AgentTelemetryConfig;
	/** Answer cache for native judgments; omitted runs every question against the provider. */
	cache?: JudgmentCache;
	/** The session tree's cost gate: refuses each candidate attempt at the cap and adds billed attempts' cost. */
	costGate?: CostGateApi;
	/** Model selector tried first before the `judge` role chain. */
	leadModel?: string;
}

interface JudgmentAttempt extends Omit<JudgmentUsage, "purpose"> {
	startedAt: number;
	responseModel?: string;
	questions?: number;
	cachedQuestions?: number;
}

interface PreparedMediaInput<Q extends Questions = Questions> {
	/** Canonical normalized request with locally fitted images ready for the candidate. */
	canonical: CanonicalJudgmentRequest<Q>;
	/** Coordinate transform for every image ordinal in `canonical.media` (`WHOLE_IMAGE` when unfitted). */
	imageTransforms: BoxEdges[];
}

interface InternalCanonicalJudge extends Judge {
	judgeCanonical?<Q extends Questions>(
		request: CanonicalJudgmentRequest<Q>,
		options?: JudgeOptions,
	): Promise<JudgmentResult<Q>>;
}

export function journalJudgmentUsage(manager: Partial<ModelUsageLedger> | undefined): JudgeDeps["onUsage"] {
	if (!isModelUsageLedger(manager)) return undefined;
	const sessionId = manager.getSessionId();
	return usage => {
		manager.appendModelUsage(usage, { sessionId, parentId: manager.getLeafId() });
	};
}

const LOCAL_ANSWER_MAX_TOKENS = 16;
const LOCAL_REASONING_MAX_TOKENS = 1024;
const CANDIDATE_REJECTION_COOLDOWN_MS = 5 * 60 * 1000;
const CANDIDATE_TIMEOUT_COOLDOWN_MS = 30_000;
const CANDIDATE_TTL_MS = 1_000;

const LOCAL_TEXT_CAPABILITIES: JudgmentCapabilities = {
	modalities: {},
	questionTypes: ["noul", "choice", "score"],
	allowsMediaOnly: false,
	upload: "none",
};

const kRejections = Symbol("judgment.rejections");
const kRejectionListeners = Symbol("judgment.rejectionListeners");
const kTimeouts = Symbol("judgment.timeouts");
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

/** Resolve the effective multimodal capabilities of any judge-role candidate model. */
export function judgeCapabilitiesForModel(model: Model, options: { allowUpload?: boolean } = {}): JudgmentCapabilities {
	switch (kindOf(model)) {
		case "native":
			return (
				resolveNativeJudgmentCapabilities(model, options) ?? {
					modalities: {},
					questionTypes: ["noul", "choice", "score"],
					allowsMediaOnly: false,
					upload: "none",
				}
			);
		case "local":
			return LOCAL_TEXT_CAPABILITIES;
		case "online":
			return resolveChatJudgmentCapabilities(model);
	}
}

/** Whether `model` can answer `canonical` (allowing local image fitting for native and online models). */
function modelAcceptsJudgmentRequest(model: Model, canonical: CanonicalJudgmentRequest, allowUpload: boolean): boolean {
	const caps = judgeCapabilitiesForModel(model, { allowUpload });
	return capabilitiesAcceptRequest(canonical, canonical.media, caps, {
		allowImageFitting: kindOf(model) !== "local",
		allowUpload,
	});
}

function withSessionFallback(
	candidates: RoleChainCandidate[],
	sessionModel: Model | undefined,
	canonical?: CanonicalJudgmentRequest,
	allowUpload = true,
): RoleChainCandidate[] {
	if (!sessionModel || candidates.some(candidate => kindOf(candidate) === "native")) {
		return candidates;
	}
	if (canonical && !modelAcceptsJudgmentRequest(sessionModel, canonical, allowUpload)) {
		return candidates;
	}
	const sessionIdentity = formatModelStringWithRouting(sessionModel);
	if (candidates.some(candidate => formatModelStringWithRouting(candidate.model) === sessionIdentity)) {
		return candidates;
	}
	return [...candidates, { model: sessionModel, explicit: false }];
}

function leadRoleChain(roleChain: RoleChainCandidate[], lead: Model): RoleChainCandidate[] {
	const identity = formatModelStringWithRouting(lead);
	return [
		{ model: lead, explicit: true },
		...roleChain.filter(candidate => formatModelStringWithRouting(candidate.model) !== identity),
	];
}

/** Which backend a judge-role candidate routes to: native decisions, on-device keywords, or a chat model. */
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

/**
 * From the first native candidate on, only native candidates remain: a prompted
 * model never stands in for a failed native judgment, whose calibrated
 * probabilities it cannot reproduce.
 */
function textJudgeRoleChain(chain: RoleChainCandidate[]): RoleChainCandidate[] {
	const firstNative = chain.findIndex(candidate => kindOf(candidate) === "native");
	if (firstNative < 0) return chain;
	return chain.filter((candidate, index) => index < firstNative || kindOf(candidate) === "native");
}

/** Filter candidates compatible with `canonical` before applying the native-only tail policy. */
function compatibleJudgeRoleChain(
	chain: RoleChainCandidate[],
	canonical: CanonicalJudgmentRequest,
	allowUpload: boolean,
): RoleChainCandidate[] {
	return textJudgeRoleChain(
		chain.filter(candidate => modelAcceptsJudgmentRequest(candidate.model, canonical, allowUpload)),
	);
}

function asksForBoxes(questions: Questions): boolean {
	for (const id in questions) if (questions[id].type === "box") return true;
	return false;
}

const WHOLE_IMAGE: BoxEdges = { top: 0, bottom: 1, left: 0, right: 1 };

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
	for (const image of images) {
		fitted.push(
			judgmentImagesWithin([image], share)
				? { image, content: WHOLE_IMAGE }
				: await fitImage(image, { ...share, maxPatches: share.maxTotalPatches }),
		);
	}
	return fitted;
}

const PASSTHROUGH_BLOB_IMAGE_MIMES = new Set(["image/heic", "image/heif", "image/bmp", "image/tiff"]);

function sourceBoxes<Q extends Questions>(
	questions: Q,
	result: JudgmentResult<Q>,
	imageTransforms: readonly BoxEdges[],
): JudgmentResult<Q> {
	let answers: Record<string, Answer> | undefined;
	for (const id in questions) {
		const question: Question = questions[id];
		const answer: Answer = result.answers[id];
		if (question.type !== "box" || answer.type !== "box") continue;
		const content = imageTransforms[question.image];
		if (!content || content === WHOLE_IMAGE) continue;
		answers ??= { ...result.answers };
		answers[id] = { ...answer, box: unfitBox(answer.box, content) };
	}
	return answers ? { ...result, answers: answers as JudgmentResult<Q>["answers"] } : result;
}

function unfitBox(box: BoxEdges, content: BoxEdges): BoxEdges {
	const x = (edge: number) => Math.min(1, Math.max(0, (edge - content.left) / (content.right - content.left)));
	const y = (edge: number) => Math.min(1, Math.max(0, (edge - content.top) / (content.bottom - content.top)));
	return { top: y(box.top), bottom: y(box.bottom), left: x(box.left), right: x(box.right) };
}

/**
 * Prepare locally fittable images (both base64 and raster Blob images) for `model`, preserving
 * every image ordinal's coordinate transform for {@link BoxQuestion} un-mapping.
 */
async function prepareCandidateMedia<Q extends Questions>(
	model: Model,
	kind: JudgeKind,
	canonical: CanonicalJudgmentRequest<Q>,
	signal: AbortSignal | undefined,
): Promise<PreparedMediaInput<Q> | undefined> {
	if (canonical.media.length === 0 || kind === "local") return undefined;

	const imageTransforms: BoxEdges[] = [];
	const fittableSlots: Array<{ mediaIndex: number; imageOrdinal: number }> = [];
	const fittableImages: ImageContent[] = [];

	for (let mediaIndex = 0; mediaIndex < canonical.media.length; mediaIndex++) {
		const item = canonical.media[mediaIndex];
		if (item.type !== "image") continue;
		const imageOrdinal = imageTransforms.length;
		imageTransforms.push(WHOLE_IMAGE);
		if (item.uri !== undefined) continue;
		if (item.blob !== undefined && PASSTHROUGH_BLOB_IMAGE_MIMES.has(item.mimeType)) continue;
		const data = item.data ?? (await materializeMediaBase64(item, signal));
		fittableSlots.push({ mediaIndex, imageOrdinal });
		fittableImages.push({
			type: "image",
			data,
			mimeType: item.mimeType,
			...(item.detail !== undefined && { detail: item.detail }),
		});
	}

	const nextMedia: JudgmentMedia[] = [...canonical.media];
	if (fittableImages.length > 0) {
		if (kind === "native") {
			const fitted = await fitNativeImages(model, fittableImages);
			for (let i = 0; i < fittableSlots.length; i++) {
				const { mediaIndex, imageOrdinal } = fittableSlots[i];
				const original = canonical.media[mediaIndex];
				if (original.type !== "image") continue;
				const { image: fitImageResult, content } = fitted[i];
				imageTransforms[imageOrdinal] = content;
				const { blob: _blob, uri: _uri, ...meta } = original;
				nextMedia[mediaIndex] = { ...meta, data: fitImageResult.data, mimeType: fitImageResult.mimeType };
			}
		} else {
			const normalized = (await normalizeModelContextImages([...fittableImages], { model, autoResize: true })) ?? [];
			for (let i = 0; i < fittableSlots.length && i < normalized.length; i++) {
				const { mediaIndex } = fittableSlots[i];
				const original = canonical.media[mediaIndex];
				if (original.type !== "image") continue;
				const { blob: _blob, uri: _uri, ...meta } = original;
				nextMedia[mediaIndex] = { ...meta, data: normalized[i].data, mimeType: normalized[i].mimeType };
			}
		}
	}

	return {
		canonical: { ...canonical, media: nextMedia },
		imageTransforms,
	};
}

/** Convert a canonical request back to public request shape for external/text `Judge` implementations. */
function toPublicRequest<Q extends Questions>(canonical: CanonicalJudgmentRequest<Q>): JudgmentRequest<Q> {
	if (canonical.media.length === 0) {
		return { ...(canonical.state !== undefined ? { state: canonical.state } : {}), questions: canonical.questions };
	}
	if (canonical.ordering === "grouped" && canonical.media.every(item => item.type === "image")) {
		return {
			...(canonical.state !== undefined ? { state: canonical.state } : {}),
			questions: canonical.questions,
			images: canonical.media,
		};
	}
	return {
		...(canonical.state !== undefined ? { state: canonical.state } : {}),
		questions: canonical.questions,
		media: canonical.media,
	};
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

function judgeRoleChain(settings: SettingsWithGateChain, registry: ModelRegistry): RoleChainCandidate[] {
	const previous = settings[kGateRoleChain];
	const cached = previous?.registry === registry ? previous : undefined;
	const settingsRevision = settings.revision;
	const catalogRevision = registry.availableCatalogRevision;
	const sameSnapshot = cached && catalogRevision !== undefined && cached.catalogRevision === catalogRevision;
	const pool = sameSnapshot ? cached.pool : roleCandidatePool("judge", settings, registry);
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

function activeRejection(
	registry: RegistryWithRejections,
	candidate: RoleChainCandidate,
): CandidateRejection | undefined {
	const rejection = registry[kRejections]?.get(formatModelStringWithRouting(candidate.model));
	return rejection !== undefined && rejection.until > Date.now() ? rejection : undefined;
}

export function hasNativeJudge(settings: Settings, registry: ModelRegistry, sessionModel?: Model): boolean {
	const primary = primaryJudgeCandidate(settings, registry, sessionModel);
	return primary !== undefined && kindOf(primary) === "native";
}

export function judgeAnswersBoxes(settings: Settings, registry: ModelRegistry, sessionModel?: Model): boolean {
	const primary = primaryJudgeCandidate(settings, registry, sessionModel);
	return primary !== undefined && kindOf(primary) === "native" && nativeJudgmentSupportsBoxes(primary.model);
}

function primaryJudgeCandidate(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): RoleChainCandidate | undefined {
	return allowedJudgeCandidates(judgeRoleChain(settings, registry), settings, sessionModel).find(
		candidate => activeRejection(registry, candidate) === undefined,
	);
}

export function judgeGateOpen(
	mode: "auto" | "on" | "off",
	settings: Settings,
	registry: ModelRegistry | undefined,
	sessionModel?: Model,
): boolean {
	if (mode !== "auto") return mode === "on";
	return registry !== undefined && hasNativeJudge(settings, registry, sessionModel);
}

export function nativeJudgeRejection(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel?: Model,
): string | undefined {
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

export function onJudgeRejection(registry: ModelRegistry, listener: () => void): () => void {
	const listeners = ((registry as RegistryWithRejections)[kRejectionListeners] ??= new Set());
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function allowedJudgeCandidates(
	candidates: RoleChainCandidate[],
	settings: Settings,
	sessionModel?: Model,
): RoleChainCandidate[] {
	if (!cfgNoJudge.get(settings) && !cfgOffline.get(settings)) return candidates;
	const provider = sessionModel?.provider;
	return provider ? candidates.filter(candidate => candidate.model.provider === provider) : [];
}

export function resolveJudge(deps: JudgeDeps): ChainJudge {
	return new ChainJudge(deps);
}

export interface NativeJudgmentDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionModel?: Model;
	sessionId?: string;
	signal?: AbortSignal;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
}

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
	});
	const timeout = AbortSignal.timeout(timeoutMs);
	const options = { signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout };
	return judge.withCandidate((candidate, kind) => {
		if (kind !== "native") throw new Error(`${purpose}: the judge role has no native backend`);
		return candidate.judge(request, options);
	}, options);
}

function describeRequestedModalities(media: readonly JudgmentMedia[]): string {
	const set = new Set(media.map(item => item.type));
	const names: string[] = [];
	if (set.has("image")) names.push("images");
	if (set.has("audio")) names.push("audio");
	if (set.has("video")) names.push("videos");
	if (set.has("document")) names.push("documents");
	return names.join(", ");
}

export class ChainJudge implements Judge {
	readonly label = "judge role chain";
	readonly #deps: JudgeDeps;
	readonly #telemetry: AgentTelemetry | undefined;
	#candidates: { chain: RoleChainCandidate[]; list: RoleChainCandidate[] } | undefined;
	#lead:
		| {
				source: { pool: Model[]; roleChain: RoleChainCandidate[]; list: RoleChainCandidate[] };
				roleChain: RoleChainCandidate[];
				list: RoleChainCandidate[];
		  }
		| undefined;
	#leadWarned = false;
	#anonymousTimeouts: Map<string, number> | undefined;

	constructor(deps: JudgeDeps) {
		this.#deps = deps;
		this.#telemetry = resolveTelemetry(deps.telemetry, deps.sessionId);
	}

	/** Whether at least one resolved candidate supports `request`. */
	canJudge(request: JudgmentRequest): boolean {
		const canonical = normalizeJudgmentRequest(request);
		return this.#resolveCandidates(canonical).length > 0;
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: JudgeOptions = {},
	): Promise<JudgmentResult<Q>> {
		// Malformed input is the caller's error, not a candidate failure: normalize once before trying any candidate.
		const canonical = normalizeJudgmentRequest(request);
		checkBoxQuestions(canonical);
		return this.#withCandidate(
			async (candidateJudge, _kind, _model, prepared, candidateOptions) => {
				const target = (prepared?.canonical ?? canonical) as CanonicalJudgmentRequest<Q>;
				const mergedOptions: JudgeOptions = { ...options, ...candidateOptions };
				const result = candidateJudge.judgeCanonical
					? await candidateJudge.judgeCanonical(target, mergedOptions)
					: await candidateJudge.judge(prepared ? toPublicRequest(target) : request, mergedOptions);
				return prepared?.imageTransforms.length
					? sourceBoxes(request.questions, result, prepared.imageTransforms)
					: result;
			},
			options,
			canonical,
			canonical.media.length === 0
				? undefined
				: (model, kind, signal) => prepareCandidateMedia(model, kind, canonical, signal),
		);
	}

	primaryModel(): Model | undefined {
		return this.#resolveCandidates()[0]?.model;
	}

	async withCandidate<T>(run: (judge: Judge, kind: JudgeKind) => Promise<T>, options: JudgeOptions = {}): Promise<T> {
		return this.#withCandidate((judge, kind) => run(judge, kind), options);
	}

	async #withCandidate<T>(
		run: (
			judge: InternalCanonicalJudge,
			kind: JudgeKind,
			model: Model,
			prepared: PreparedMediaInput | undefined,
			candidateOptions: Partial<JudgeOptions>,
		) => Promise<T>,
		options: JudgeOptions,
		canonical?: CanonicalJudgmentRequest,
		prepare?: (
			model: Model,
			kind: JudgeKind,
			signal: AbortSignal | undefined,
		) => Promise<PreparedMediaInput | undefined>,
	): Promise<T> {
		const hasMedia = (canonical?.media.length ?? 0) > 0;
		const signal = options.signal;
		const timeoutMs = cfgJudgmentAttemptTimeoutMs.get(this.#deps.settings);
		const allowUpload = cfgJudgmentMediaUpload.get(this.#deps.settings);
		let lastFailure: string | undefined;
		let lastUnavailable: string | undefined;
		let compatibleCandidate = false;
		let unsupportedCandidate = false;
		const candidates = this.#resolveCandidates(canonical);
		const rejections = this.#rejections();
		const timeouts = this.#timeouts();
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
			this.#deps.costGate?.admit();
			const kind = kindOf(candidate);
			const applyNativeFallbackTimeout = kind === "native" && configuredFallbackRemains;
			// Phase-scoped deadlines: when an upload transport is available, keep the short fallback timeout
			// strictly on credential setup + inference (`inferenceTimeoutMs`) so Files API uploads use their own budget.
			const candidateCaps = judgeCapabilitiesForModel(candidate.model, { allowUpload });
			const phaseTimeoutOnly =
				applyNativeFallbackTimeout && canonical !== undefined && candidateCaps.upload !== "none";
			let setupTimeout: AbortSignal | undefined;
			let wholeTimeout: AbortSignal | undefined;
			try {
				const prepared = prepare
					? await untilAborted(signal, () => prepare(candidate.model, kind, signal))
					: undefined;
				if (applyNativeFallbackTimeout) {
					if (phaseTimeoutOnly) setupTimeout = AbortSignal.timeout(timeoutMs);
					else wholeTimeout = AbortSignal.timeout(timeoutMs);
				}
				const createSignal =
					(wholeTimeout ?? setupTimeout)
						? signal
							? AbortSignal.any([signal, (wholeTimeout ?? setupTimeout)!])
							: (wholeTimeout ?? setupTimeout)!
						: signal;
				const runSignal = wholeTimeout ? (signal ? AbortSignal.any([signal, wholeTimeout]) : wholeTimeout) : signal;
				const judge = await untilAborted(createSignal, () => this.#createJudge(candidate, runSignal));
				if (!judge) {
					lastUnavailable = `no API key for ${candidate.model.provider}/${candidate.model.id}`;
					continue;
				}
				if (canonical && hasMedia) {
					const activeCanonical = prepared?.canonical ?? canonical;
					const effectiveCaps = judge.capabilities;
					const accepted = effectiveCaps
						? capabilitiesAcceptRequest(activeCanonical, activeCanonical.media, effectiveCaps, { allowUpload })
						: activeCanonical.media.every(item => item.type === "image") && judge.supportsImages === true;
					if (!accepted) {
						unsupportedCandidate = true;
						lastUnavailable = `${identity} does not support the requested media inputs`;
						continue;
					}
				}
				compatibleCandidate = true;
				const candidateOptions: Partial<JudgeOptions> = phaseTimeoutOnly
					? { signal: runSignal, inferenceTimeoutMs: timeoutMs }
					: { signal: runSignal };
				return await untilAborted(runSignal, () => run(judge, kind, candidate.model, prepared, candidateOptions));
			} catch (error) {
				if (signal?.aborted) {
					throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
				}
				const timedOut =
					applyNativeFallbackTimeout &&
					(wholeTimeout?.aborted === true ||
						setupTimeout?.aborted === true ||
						(error instanceof Error && error.name === "TimeoutError"));
				if (!timedOut && isAbortOrTimeout(error)) throw error;
				const rejected = rejectionOf(error, candidate.model);
				if (rejected) {
					const fresh = !rejections.has(identity);
					rejections.set(identity, { until: Date.now() + rejected.cooldownMs, reason: rejected.reason });
					if (fresh) this.#notifyRejection();
				}
				if (timedOut) {
					timeouts.set(timeoutKey, Date.now() + CANDIDATE_TIMEOUT_COOLDOWN_MS);
					timedOutBefore = true;
				}
				lastFailure = error instanceof Error ? error.message : String(error);
				logger.warn("judgment candidate failed", {
					candidate: identity,
					status: AIError.status(error),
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
		if (hasMedia && !compatibleCandidate && unsupportedCandidate) {
			throw new Error(
				`judgment: no compatible judge candidate supports ${describeRequestedModalities(canonical!.media)}`,
			);
		}
		if (candidates.length === 0) {
			if (canonical && asksForBoxes(canonical.questions)) {
				throw new Error("judgment: no judge candidate answers box questions");
			}
			if (hasMedia) {
				throw new Error(
					`judgment: no compatible judge candidate supports ${describeRequestedModalities(canonical!.media)}`,
				);
			}
			throw new Error("judgment: no judge model available");
		}
		throw new Error(`judgment: every judge candidate failed: ${lastFailure ?? lastUnavailable ?? "unknown error"}`);
	}

	#report(attempt: JudgmentAttempt): void {
		const { startedAt, responseModel, questions, cachedQuestions, ...rest } = attempt;
		const usage: JudgmentUsage = { purpose: this.#deps.purpose, ...rest };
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

	#resolveCandidates(canonical?: CanonicalJudgmentRequest): RoleChainCandidate[] {
		const { sessionModel, settings } = this.#deps;
		const resolved = this.#roleChains();
		const restricted = cfgNoJudge.get(settings) || cfgOffline.get(settings);
		if (restricted && !sessionModel?.provider) return [];
		const roleChain = restricted
			? allowedJudgeCandidates(resolved.roleChain, settings, sessionModel)
			: resolved.roleChain;
		const chain = restricted ? textJudgeRoleChain(roleChain) : resolved.list;
		const allowUpload = cfgJudgmentMediaUpload.get(settings);

		if (canonical && asksForBoxes(canonical.questions)) {
			return roleChain.filter(
				candidate =>
					kindOf(candidate) === "native" &&
					nativeJudgmentSupportsBoxes(candidate.model) &&
					modelAcceptsJudgmentRequest(candidate.model, canonical, allowUpload),
			);
		}
		if (canonical && (canonical.media.length > 0 || canonical.state === undefined)) {
			return withSessionFallback(
				compatibleJudgeRoleChain(roleChain, canonical, allowUpload),
				sessionModel,
				canonical,
				allowUpload,
			);
		}
		if (restricted) return withSessionFallback(chain, sessionModel);
		if (chain === this.#candidates?.chain) return this.#candidates.list;
		const list = withSessionFallback(chain, sessionModel);
		this.#candidates = { chain, list };
		return list;
	}

	async #createJudge(
		candidate: RoleChainCandidate,
		signal: AbortSignal | undefined,
	): Promise<InternalCanonicalJudge | undefined> {
		const model = candidate.model;
		if (model.api === "local-inference") {
			return new TextJudge(new LocalTextBackend(model.id, attempt => this.#report(attempt)));
		}
		if (!(await this.#deps.registry.getApiKey(model, this.#deps.sessionId, { signal }))) return undefined;
		const apiKey = this.#deps.registry.resolver(model, this.#deps.sessionId);
		if (isJudgmentApi(model.api)) {
			const headers = await this.#deps.registry.resolveModelHeaders(model, signal);
			const judge = createNativeJudge(model, {
				apiKey,
				headers,
				allowUpload: cfgJudgmentMediaUpload.get(this.#deps.settings),
				uploadTimeoutMs: cfgJudgmentMediaUploadTimeoutMs.get(this.#deps.settings),
				processingTimeoutMs: cfgJudgmentMediaProcessingTimeoutMs.get(this.#deps.settings),
				maxConcurrentUploads: cfgJudgmentMediaUploadConcurrency.get(this.#deps.settings),
			});
			const registry = this.#deps.registry;
			return withCandidateSignal(
				nativeJudge(
					judge,
					model,
					this.#deps.cache,
					attempt => this.#report(attempt),
					route => servedCatalogModel(registry, model, route),
				),
				signal,
			);
		}
		const metadata = this.#deps.metadataResolver?.(model.provider);
		const backend = chatTextBackend(model, {
			apiKey,
			sessionId: this.#deps.sessionId,
			metadata,
			onAttempt: attempt =>
				this.#report({
					role: "judge",
					api: attempt.api,
					provider: attempt.provider,
					model: attempt.model,
					usage: attempt.usage,
					stopReason: attempt.stopReason,
					errorMessage: attempt.errorMessage,
					duration: attempt.duration,
					startedAt: attempt.timestamp,
				}),
		});
		return new TextJudge(backend);
	}
}

class LocalTextBackend implements TextBackend {
	readonly api = "local-inference";
	readonly provider = "local";
	readonly capabilities = LOCAL_TEXT_CAPABILITIES;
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

function withCandidateSignal(judge: InternalCanonicalJudge, parent: AbortSignal | undefined): InternalCanonicalJudge {
	const combine = (options: JudgeOptions | undefined): JudgeOptions => {
		const signal = parent
			? options?.signal && options.signal !== parent
				? AbortSignal.any([parent, options.signal])
				: parent
			: options?.signal;
		return { ...options, signal };
	};
	return {
		label: judge.label,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		...(judge.capabilities === undefined ? {} : { capabilities: judge.capabilities }),
		judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>> {
			return judge.judge(request, combine(options));
		},
		...(judge.judgeCanonical
			? {
					judgeCanonical<Q extends Questions>(
						request: CanonicalJudgmentRequest<Q>,
						options?: JudgeOptions,
					): Promise<JudgmentResult<Q>> {
						return judge.judgeCanonical!(request, combine(options));
					},
				}
			: {}),
	};
}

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

function nativeJudge(
	judge: NativeJudge,
	model: Model,
	cache: JudgmentCache | undefined,
	report: (attempt: JudgmentAttempt) => void,
	servedModel: (route: JudgmentGatewayRoute) => Model | undefined,
): InternalCanonicalJudge {
	const cacheModel = `${model.provider}/${model.id}`;
	const identityOptions = {
		ignoresImageDetail: judge.capabilities.ignoresImageDetail,
		forwardsDocumentFilename: judge.capabilities.forwardsDocumentFilename,
	};

	async function executeCanonical<Q extends Questions>(
		canonical: CanonicalJudgmentRequest<Q>,
		options?: JudgeOptions,
	): Promise<JudgmentResult<Q>> {
		const startedAt = Date.now();
		const lookupOpts = { ...identityOptions, signal: options?.signal };
		const cached = cache ? await cache.lookupAsync(cacheModel, canonical, lookupOpts) : undefined;
		const known = cached?.answers ?? idMap<Answer>();
		const pending: Questions = idMap();
		let questions = 0;
		let pendingCount = 0;
		for (const id in canonical.questions) {
			questions++;
			if (known[id] !== undefined) continue;
			pending[id] = canonical.questions[id];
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
		const stateId = cached?.stateId ?? (await judgmentStateKeyAsync(canonical, lookupOpts)).stateId;
		const judgment: JudgmentRecord = {
			state: stateId,
			answers: {},
			...(pendingCount < questions ? { cached: questions - pendingCount } : {}),
		};
		let fresh: JudgmentResult | undefined;
		let duration = 0;
		if (pendingCount > 0 || questions === 0) {
			let partial = tokenUsage(0, 0);
			const sentAt = Date.now();
			const pendingCanonical: CanonicalJudgmentRequest = { ...canonical, questions: pending };
			try {
				fresh = await judge.judgeCanonical(pendingCanonical, {
					signal: options?.signal,
					mediaSession: options?.mediaSession,
					inferenceTimeoutMs: options?.inferenceTimeoutMs,
					priceUsage: (usage, route) => calculateCost((route && servedModel(route)) ?? model, usage),
					onPartialUsage: usage => {
						partial = usage;
					},
				});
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
		for (const id in canonical.questions) {
			const answer = known[id] ?? fresh?.answers[id];
			if (answer) answers[id] = answer;
		}
		return {
			api: judge.api,
			provider: judge.provider,
			model: fresh?.model ?? model.id,
			answers: answers as JudgmentResult<Q>["answers"],
			usage,
			...(fresh?.gatewayRoute === undefined ? {} : { gatewayRoute: fresh.gatewayRoute }),
		};
	}

	return {
		label: judge.label,
		capabilities: judge.capabilities,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>> {
			return executeCanonical(normalizeJudgmentRequest(request), options);
		},
		judgeCanonical: executeCanonical,
	};
}

interface CandidateRejection {
	until: number;
	reason: string;
}

function rejectionOf(error: unknown, model: Model): { reason: string; cooldownMs: number } | undefined {
	// Files API upload/processing failures belong to the uploaded file, not to the decision model itself.
	if (error instanceof GeminiFilesError) return undefined;
	if (isGatewayCredentialsExhausted(error)) {
		return { reason: "had no usable gateway credentials", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
	}
	const status = AIError.status(error);
	switch (status) {
		case 400:
			return deniesServingModel(error, model)
				? { reason: "did not serve the model (400)", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS }
				: undefined;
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

const MODEL_NOT_SERVED_PATTERN =
	/\bis not a (?:valid |supported )?model\b|\bmodel\b[^\n]{0,80}?\bnot found\b|\bdoes not exist\b|\b(?:unknown|invalid|unsupported) model\b|\bno such model\b|\bmodel_not_found\b/i;

function deniesServingModel(error: unknown, model: Model): boolean {
	const message = error instanceof Error ? error.message : String(error);
	if (!MODEL_NOT_SERVED_PATTERN.test(message)) return false;
	const wire = model.requestModelId ?? model.id;
	const ids = [wire];
	for (let slash = wire.indexOf("/"); slash >= 0; slash = wire.indexOf("/", slash + 1))
		ids.push(wire.slice(slash + 1));
	const named = new RegExp(
		`(?<![\\w.:@/-])(?:${ids.map(id => RegExp.escape(id)).join("|")})(?![\\w:@/-]|\\.[\\w])`,
		"i",
	);
	return named.test(message);
}

function isAbortOrTimeout(error: unknown): boolean {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
	return AIError.is(AIError.classify(error), AIError.Flag.Abort);
}
