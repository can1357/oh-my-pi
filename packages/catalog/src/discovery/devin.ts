import { logger, slugify } from "@oh-my-pi/pi-utils";
import { collapseVariants, type EffortVariantFamily } from "../compat/collapse";
import { Effort, STANDARD_EFFORTS } from "../effort";
import type { DevinCompat, FetchImpl, InputModality, ModelCost, ModelSpec } from "../types";
import { discoveryFetch } from "../utils";
import { DEVIN_DEFAULT_BASE_URL, devinDiscoveryMetadata } from "../wire/devin";
import { decodeDevinUnaryMessage } from "../wire/devin-proto";
import {
	type ClientModelConfig,
	DisplayOption,
	GetCliModelConfigsRequestSchema,
	type GetCliModelConfigsResponse,
	GetCliModelConfigsResponseSchema,
	MetadataSchema,
	ModelDimensionKind,
} from "./devin-proto";
import { create, toBinary } from "./protobuf";

const DEVIN_GET_CLI_MODEL_CONFIGS_PATH = "/exa.api_server_pb.ApiServerService/GetCliModelConfigs";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;

/**
 * `DISPLAY_OPTION_INTERNAL_DEFAULT` — display slot for configs the server only
 * reveals to clients that opt in, used for internal default/eval models.
 *
 * The vendored descriptor predates display options 6-8, so the generated
 * `DisplayOption` enum stops at `QUICK_REVIEW` (4). Wire display options are
 * plain int32, so the extra values decode and re-encode faithfully; casting
 * here keeps the generated code untouched.
 */
const DEVIN_DISPLAY_OPTION_INTERNAL_DEFAULT = 6 as DisplayOption;
/** Unclassified native display slot: requested for parity, never filtered on. */
const DEVIN_DISPLAY_OPTION_UNCLASSIFIED = 7 as DisplayOption;
/** Second visible-model slot, used beside `UNSPECIFIED` (0) for normal models. */
const DEVIN_DISPLAY_OPTION_NORMAL = 8 as DisplayOption;

/**
 * Display slots the native client advertises. `UNSPECIFIED` (0) is implicit —
 * it is the default for configs with no display opinion. Asking for the
 * internal slots is what makes the server return its full catalog; the
 * internal ones are filtered client-side, exactly as native does.
 */
const DEVIN_SUPPORTED_MODEL_DISPLAYS: readonly DisplayOption[] = [
	DisplayOption.MODEL_ROUTER,
	DisplayOption.QUICK_REVIEW,
	DEVIN_DISPLAY_OPTION_INTERNAL_DEFAULT,
	DEVIN_DISPLAY_OPTION_UNCLASSIFIED,
	DEVIN_DISPLAY_OPTION_NORMAL,
];

/** Display slots requested but never surfaced: quick-review and internal defaults. */
const DEVIN_INTERNAL_MODEL_DISPLAYS: ReadonlySet<DisplayOption> = new Set([
	DisplayOption.QUICK_REVIEW,
	DEVIN_DISPLAY_OPTION_INTERNAL_DEFAULT,
]);

/** Best-effort match for labels whose wording implies a thinking / reasoning-effort variant. */
const REASONING_LABEL_PATTERN = /think|thinking|minimal|high|medium|low|xhigh|max|reasoning/i;
const NO_REASONING_LABEL_PATTERN = /\bno thinking\b/i;

/**
 * Server model features are authoritative for reasoning support; the label
 * heuristic only covers configs that ship no `modelFeatures` at all.
 */
function supportsDevinThinking(config: ClientModelConfig): boolean {
	const features = config.modelInfo?.modelFeatures;
	if (features !== undefined) {
		return features.supportsThinking;
	}
	if (NO_REASONING_LABEL_PATTERN.test(config.label)) return false;
	return REASONING_LABEL_PATTERN.test(config.label);
}

/** Cost `modelDimensions` labels, normalized, mapped onto catalog token rates. */
const DEVIN_COST_LABEL_INPUT = "input";
const DEVIN_COST_LABEL_CACHE_READ = "cached input";
const DEVIN_COST_LABEL_OUTPUT = "output";
/** Normalized label of the marker dimension separating composite rate cards. */
const DEVIN_SIDEKICK_LABEL = "sidekick";

/** Leading token count of a cost denominator ("1M tokens", "1K tokens"). */
const DEVIN_COST_DENOMINATOR_PATTERN = /(\d+(?:\.\d+)?)\s*([kmb])?/i;
const DEVIN_COST_DENOMINATOR_SCALE: Readonly<Partial<Record<string, number>>> = {
	k: 1_000,
	m: 1_000_000,
	b: 1_000_000_000,
};

/**
 * Tokens covered by one cost dimension. Native prices per `1M tokens`; the
 * scale is parsed instead of assumed so a future `1K` denominator still
 * normalizes to catalog per-million rates.
 */
function devinCostDenominatorTokens(denominator: string): number {
	const match = DEVIN_COST_DENOMINATOR_PATTERN.exec(denominator);
	if (match === null) return 1_000_000;
	const suffix = match[2];
	const scale = suffix === undefined ? 1 : (DEVIN_COST_DENOMINATOR_SCALE[suffix.toLowerCase()] ?? 1);
	const tokens = Number(match[1]) * scale;
	return tokens > 0 ? tokens : 1_000_000;
}

/**
 * Per-million-token rates from the config's cost dimensions. `COST_FUZZY` marks
 * an estimated rate, not a different unit, so both kinds are read. `cacheWrite`
 * has no Cascade dimension and stays 0; the provider's `cache-write-rate` rules
 * supply Devin's published rate.
 *
 * Composite configs (`fusion`) flatten their own rate card plus every
 * dispatched component's card into one `modelDimensions` list. A `Sidekick`
 * marker dimension separates the composite's own card from the component
 * cards, so reading stops there: a headline card may omit dimensions a
 * component includes, which makes repeated-label detection unreliable.
 */
function devinModelCost(config: ClientModelConfig): ModelCost {
	const cost: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const dimension of config.modelDimensions) {
		const label = dimension.label.trim().toLowerCase();
		if (label === DEVIN_SIDEKICK_LABEL) {
			break;
		}
		if (dimension.kind !== ModelDimensionKind.COST && dimension.kind !== ModelDimensionKind.COST_FUZZY) {
			continue;
		}
		// Dimension values arrive as protobuf floats: round off float32 noise
		// (0.1 decodes as 0.10000000149011612) at sub-cent precision.
		const perMillion =
			Math.round(((dimension.value * 1_000_000) / devinCostDenominatorTokens(dimension.denominator)) * 1e6) / 1e6;
		switch (label) {
			case DEVIN_COST_LABEL_INPUT:
				cost.input = perMillion;
				break;
			case DEVIN_COST_LABEL_CACHE_READ:
				cost.cacheRead = perMillion;
				break;
			case DEVIN_COST_LABEL_OUTPUT:
				cost.output = perMillion;
				break;
		}
	}
	return cost;
}

/** `modelFamilyMetadata` entry keys that carry the family's effort axis. */
const DEVIN_FAMILY_EFFORT_KEYS: Readonly<Partial<Record<string, true>>> = { effort: true, "reasoning effort": true };
/** `modelFamilyMetadata` entry key for the service-tier axis; order 1 is the fast lane. */
const DEVIN_FAMILY_FAST_KEY = "fast mode";
const DEVIN_FAMILY_FAST_ORDER = 1;
/** Boolean reasoning axis used by Claude families whose effort name alone is ambiguous. */
const DEVIN_FAMILY_THINKING_KEY = "thinking";
const DEVIN_FAMILY_THINKING_ORDER = 1;
/** Context-window axis; order 1 selects the separate 1M-context lane. */
const DEVIN_FAMILY_CONTEXT_1M_KEY = "1m context";
const DEVIN_FAMILY_CONTEXT_1M_ORDER = 1;

/** Effort-entry display names, normalized to a space-free token, mapped onto pi efforts. */
const DEVIN_FAMILY_EFFORT_BY_NAME: Readonly<Partial<Record<string, Effort | "off">>> = {
	none: "off",
	nothinking: "off",
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

/**
 * One server-declared family lane. Fast service and 1M context are separate
 * logical models; reasoning effort remains the lane's only selectable axis.
 */
interface DevinFamilyLane {
	/** Logical id: normalized family label plus optional `-1m` / `-fast` suffixes. */
	id: string;
	name: string;
	/** Member wire uids in server order. */
	members: string[];
	/** Wire uid the server marks as the family default, when it declares one. */
	defaultMember?: string;
	/** Effort (or `"off"`) -> member wire uid; first claim wins. */
	routing: Partial<Record<Effort | "off", string>>;
}

/**
 * File `config` under its server-declared family lane. Configs with no family
 * metadata, or whose family carries no effort axis, are left alone and stay
 * standalone specs.
 */
function collectDevinFamilyLane(lanes: Map<string, DevinFamilyLane>, config: ClientModelConfig, uid: string): void {
	const metadata = config.modelFamilyMetadata;
	if (metadata === undefined) return;
	const label = metadata.modelFamilyLabel.trim();
	if (!label) return;

	let effort: Effort | "off" | undefined;
	let thinking: boolean | undefined;
	let fast = false;
	let oneMillionContext = false;
	for (const entry of metadata.entries) {
		const value = entry.value;
		if (value === undefined) continue;
		// Keys collapse punctuation to spaces ("Reasoning Effort" -> "reasoning
		// effort"); effort names drop it entirely ("X High" and "XHigh" -> "xhigh").
		const key = entry.key
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, " ")
			.trim();
		if (key === DEVIN_FAMILY_FAST_KEY) {
			fast = value.order === DEVIN_FAMILY_FAST_ORDER;
			continue;
		}
		if (key === DEVIN_FAMILY_THINKING_KEY) {
			thinking = value.order === DEVIN_FAMILY_THINKING_ORDER;
			continue;
		}
		if (key === DEVIN_FAMILY_CONTEXT_1M_KEY) {
			oneMillionContext = value.order === DEVIN_FAMILY_CONTEXT_1M_ORDER;
			continue;
		}
		if (DEVIN_FAMILY_EFFORT_KEYS[key]) {
			effort = DEVIN_FAMILY_EFFORT_BY_NAME[value.name.toLowerCase().replace(/[^a-z0-9]+/g, "")];
		}
	}
	// Claude's paired non-thinking and thinking configs share the same "High"
	// effort label; its explicit Thinking axis decides whether the route is off.
	if (thinking === false) effort = "off";

	// Family label as an OMP id: "GPT-5.6 Sol" -> "gpt-5-6-sol".
	const baseId = slugify(label);
	if (!baseId) return;
	const laneId = `${baseId}${oneMillionContext ? "-1m" : ""}${fast ? "-fast" : ""}`;
	let lane = lanes.get(laneId);
	if (lane === undefined) {
		const name = `${label}${oneMillionContext ? " 1M" : ""}${fast ? " Fast" : ""}`;
		lane = { id: laneId, name, members: [], routing: {} };
		lanes.set(laneId, lane);
	}
	lane.members.push(uid);
	if (lane.defaultMember === undefined && (config.isDefaultModelInFamily || metadata.isDefaultModelInFamily)) {
		lane.defaultMember = uid;
	}
	if (effort !== undefined && lane.routing[effort] === undefined) {
		lane.routing[effort] = uid;
	}
}

/**
 * Collapse families for the lanes that declare an effort ladder. The server
 * default wire uid is hoisted to the front of `members` so collapsing adopts it
 * as the logical model's default `requestModelId`.
 *
 * A lane with no non-`off` effort route has nothing to route: its members stay
 * standalone rather than collapsing into a family with an empty effort list.
 */
function devinDynamicFamilies(lanes: Iterable<DevinFamilyLane>): EffortVariantFamily[] {
	const families: EffortVariantFamily[] = [];
	for (const lane of lanes) {
		const efforts = STANDARD_EFFORTS.filter(effort => lane.routing[effort] !== undefined);
		if (efforts.length === 0) continue;
		const defaultMember = lane.defaultMember;
		const members =
			defaultMember === undefined
				? lane.members
				: [defaultMember, ...lane.members.filter(uid => uid !== defaultMember)];
		// The tier the native client selects when the family is picked without an
		// explicit effort, recovered from whichever effort routes to the default
		// member. An `off`-only default has no effort to name.
		const defaultLevel =
			defaultMember === undefined ? undefined : efforts.find(effort => lane.routing[effort] === defaultMember);
		families.push({
			id: lane.id,
			name: lane.name,
			members,
			routing: lane.routing,
			...(defaultMember !== undefined ? { defaultMember } : {}),
			thinking: {
				mode: "effort",
				efforts,
				...(defaultLevel !== undefined ? { defaultLevel } : {}),
				// No `None` tier upstream: there is no wire id that serves this
				// family with thinking disabled, so effort is mandatory.
				...(lane.routing.off === undefined ? { requiresEffort: true } : {}),
			},
		});
	}
	return families;
}

/**
 * Options for fetching dynamic Devin (Codeium Cascade) models from `GetCliModelConfigs`.
 */
export interface DevinModelDiscoveryOptions {
	/** Stored Devin credential; encoded into protobuf `Metadata.apiKey` by shape. */
	apiKey?: string;
	/** Optional Codeium API base URL override. */
	baseUrl?: string;
	/** Optional request timeout in milliseconds (default 15000). */
	timeoutMs?: number;
	/** Optional caller abort signal, combined with the internal timeout. */
	signal?: AbortSignal;
	/** Optional fetch implementation for request-debug/proxy/test transports. */
	fetch?: FetchImpl;
}

/**
 * Fetches Devin models through the `GetCliModelConfigs` unary Connect RPC and
 * normalizes them into canonical model entries.
 *
 * Returns `null` on request/decode failures.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchDevinModels(
	options: DevinModelDiscoveryOptions,
): Promise<ModelSpec<"devin-agent">[] | null> {
	// `GetCliModelConfigs` returns the full per-account catalog (600+ configs)
	// and often takes 7-15s to send headers; 5s silently fell back to the seed.
	// 15s matches coding-agent's runtime discovery bound.
	const timeoutMs = options.timeoutMs ?? 15_000;
	const resolvedBaseUrl = options.baseUrl ?? DEVIN_DEFAULT_BASE_URL;
	const requestUrl = `${resolvedBaseUrl.replace(/\/+$/, "")}${DEVIN_GET_CLI_MODEL_CONFIGS_PATH}`;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

	const request = create(GetCliModelConfigsRequestSchema, {
		metadata: create(MetadataSchema, {
			...devinDiscoveryMetadata(options.apiKey),
			supportedModelDisplays: [...DEVIN_SUPPORTED_MODEL_DISPLAYS],
		}),
	});
	let payload: Uint8Array;
	try {
		const response = await discoveryFetch(options.fetch)(requestUrl, {
			method: "POST",
			headers: {
				"content-type": "application/proto",
				"connect-protocol-version": "1",
				accept: "*/*",
			},
			body: toBinary(GetCliModelConfigsRequestSchema, request),
			signal,
		});
		if (!response.ok) return null;
		payload = new Uint8Array(await response.arrayBuffer());
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}

	const decoded = decodeDevinUnaryMessage(GetCliModelConfigsResponseSchema, payload);
	if (!decoded) return null;
	const models = normalizeDevinModels(decoded, options.baseUrl);
	if (models.length === 0) {
		// The backend gates the native catalog on the pinned client identity;
		// an empty-but-200 response is the failure signature of a stale pin.
		logger.warn("Devin returned an empty model catalog; the pinned client identity may be stale", {
			metadata: devinDiscoveryMetadata(undefined),
		});
		return null;
	}
	return models;
}

/**
 * Wire uids whose configs advertise `supports_images` but whose backend
 * silently drops the `ChatMessagePrompt.images` field. Verified live
 * (2026-08-14, native CLI identity): SWE-1.6 and SWE-1.6 Fast answer as if no
 * image was attached, while SWE-1.7, SWE-1.7 Lightning, and every proxied
 * frontier model (Claude/Gemini/GPT/Kimi) read the same field correctly.
 * Declaring text-only lets clients use their image fallback path instead of
 * silently losing attachments ([#6072](https://github.com/can1357/oh-my-pi/issues/6072)).
 * Remove entries if Devin ever wires SWE-1.6 vision up. SWE-1.6 Fast is gone
 * from Devin's own catalog but stays here for a Cascade host that still lists it.
 */
const DEVIN_IMAGE_BLIND_UIDS = new Set(["swe-1-6", "swe-1-6-fast"]);

/** One config as a raw (pre-collapse) spec keyed on its wire uid. */
function devinModelSpec(
	config: ClientModelConfig,
	uid: string,
	baseUrl: string,
	isAssignModelRouter: boolean,
): ModelSpec<"devin-agent"> {
	const features = config.modelInfo?.modelFeatures;
	const supportsImages =
		(features !== undefined ? features.supportsImages : config.supportsImages) && !DEVIN_IMAGE_BLIND_UIDS.has(uid);
	const input: InputModality[] = supportsImages ? ["text", "image"] : ["text"];
	const compat: DevinCompat = {};
	if (isAssignModelRouter) compat.modelRouter = true;
	if (features?.supportsParallelToolCalls === true) compat.supportsParallelToolCalls = true;
	const maxOutputTokens = config.modelInfo?.maxOutputTokens ?? 0;
	// Current catalogs leave `ClientModelConfig.maxTokens` unset and carry each
	// lane's context window on `ModelInfo.maxTokens` (200K vs 1M lanes differ there).
	const contextWindow = config.maxTokens > 0 ? config.maxTokens : (config.modelInfo?.maxTokens ?? 0);
	const spec: ModelSpec<"devin-agent"> = {
		id: uid,
		name: config.label.trim() || uid,
		api: "devin-agent",
		provider: "devin",
		baseUrl,
		reasoning: supportsDevinThinking(config),
		input,
		// Router configs ship no model features — the model they route to decides
		// tool use. Cascade only serves tool-calling models, so absent features
		// mean tools are available.
		supportsTools: features !== undefined ? features.supportsToolCalls : true,
		cost: devinModelCost(config),
		contextWindow: contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW,
		maxTokens: maxOutputTokens > 0 ? maxOutputTokens : DEFAULT_MAX_TOKENS,
		...(Object.keys(compat).length > 0 ? { compat } : {}),
	};
	// Presentation metadata the server already ships, kept sparse: only the
	// flags upstream actually set reach the catalog.
	const description = config.description?.trim();
	if (description) spec.description = description;
	if (config.isNew) spec.isNew = true;
	if (config.isBeta) spec.isBeta = true;
	if (config.isRecommended) spec.isRecommended = true;
	return spec;
}

/**
 * Whether `uid` is a Fusion pairing `fusion-<lead>-sidekick-<sidekick>`. The
 * native client runs the lead as an ordinary chat uid and pairs the sidekick
 * locally; omp runs no sidekick, so a pairing only re-lists its lead pinned to
 * one effort. Accounts receive every lead × sidekick combination (1000+ rows),
 * all duplicates of the lead families. The bare `fusion` composite and
 * `fusion-sidekick-*` uids name no lead and are not pairings.
 */
function isDevinFusionPairing(uid: string): boolean {
	return uid.startsWith("fusion-") && uid.indexOf("-sidekick-") > "fusion-".length;
}

function normalizeDevinModels(
	response: GetCliModelConfigsResponse,
	baseUrlOverride: string | undefined,
): ModelSpec<"devin-agent">[] {
	const configs = response.clientModelConfigs;
	// The model the native client starts this account on (plan-dependent).
	const accountDefaultUid = response.defaultOverrideModelConfig?.modelUid.trim();
	const baseUrl = baseUrlOverride ?? DEVIN_DEFAULT_BASE_URL;
	const specs: ModelSpec<"devin-agent">[] = [];
	const seen = new Set<string>();
	const lanes = new Map<string, DevinFamilyLane>();

	for (const config of configs) {
		if (config.disabled) {
			continue;
		}
		const displayOption = config.modelInfo?.displayOption ?? DisplayOption.UNSPECIFIED;
		if (DEVIN_INTERNAL_MODEL_DISPLAYS.has(displayOption)) {
			continue;
		}
		const uid = config.modelUid.trim();
		if (!uid || seen.has(uid) || isDevinFusionPairing(uid)) {
			continue;
		}
		seen.add(uid);
		const isRouter = displayOption === DisplayOption.MODEL_ROUTER || config.modelInfo?.isModelRouter === true;
		// `isModelRouter` marks two different things: harness-less routing slots
		// (`adaptive`, `subagent-default`) that `AssignModel` resolves into a
		// concrete model, and harness-backed composites (`fusion`,
		// `fusion-sidekick-*`) that are themselves valid chat uids. Only the
		// former take the `AssignModel` path — sending a composite uid there 404s.
		const isAssignModelRouter = isRouter && (config.modelInfo?.harnessUids.length ?? 0) === 0;
		const spec = devinModelSpec(config, uid, baseUrl, isAssignModelRouter);
		if (uid === accountDefaultUid) spec.isProviderDefault = true;
		specs.push(spec);
		// A router is a server-side dispatcher, not an effort tier: it stays a
		// standalone model even when upstream files it under a family.
		if (!isRouter) {
			collectDevinFamilyLane(lanes, config, uid);
		}
	}

	// Server-declared families first — they are live truth for wire uids, per
	// effort routes, and the native default. The static table then collapses
	// whatever upstream served without family metadata; families already
	// collapsed above pass through it untouched.
	const families = devinDynamicFamilies(lanes.values());
	const dynamic = families.length > 0 ? collapseVariants(specs, { table: { families } }) : specs;
	const collapsed = collapseVariants(dynamic);
	// The account default outranks its family's own default lane when an effort
	// routes to it, from server metadata or the static table: the family starts
	// on that wire uid and effort. Other lanes (a no-thinking `off` default) keep
	// the family's own default.
	const accountFamily = collapsed.find(spec => spec.isProviderDefault && spec.thinking?.effortRouting);
	const accountEffort = STANDARD_EFFORTS.find(
		effort => accountFamily?.thinking?.effortRouting?.[effort] === accountDefaultUid,
	);
	if (accountFamily?.thinking && accountEffort !== undefined) {
		accountFamily.thinking = { ...accountFamily.thinking, defaultLevel: accountEffort };
		if (accountFamily.id === accountDefaultUid) delete accountFamily.requestModelId;
		else accountFamily.requestModelId = accountDefaultUid;
	}
	return foldDevinFastLanes(collapsed).sort((a, b) => a.id.localeCompare(b.id));
}

/** Logical-id suffix of a fast lane, from family metadata (`Fast Mode`) and the static families alike. */
const DEVIN_FAST_LANE_SUFFIX = "-fast";
const DEVIN_ROUTE_LEVELS: readonly (Effort | "off")[] = ["off", ...STANDARD_EFFORTS];

/**
 * Fold each `<id>-fast` lane into `<id>` as its {@link ModelSpec.priorityLane},
 * so `/fast` selects the lane instead of a duplicate row. Each standard wire id
 * routes to the fast uid serving the same effort; the default wire ids pair for
 * efforts outside the routing table. A lane without its standard row stays
 * listed on its own.
 */
function foldDevinFastLanes(specs: ModelSpec<"devin-agent">[]): ModelSpec<"devin-agent">[] {
	const byId = new Map(specs.map(spec => [spec.id, spec]));
	const folded = new Set<ModelSpec<"devin-agent">>();
	for (const fast of specs) {
		if (!fast.id.endsWith(DEVIN_FAST_LANE_SUFFIX)) continue;
		const standard = byId.get(fast.id.slice(0, -DEVIN_FAST_LANE_SUFFIX.length));
		if (standard === undefined) continue;
		const routes: Record<string, string> = {};
		const standardRouting = standard.thinking?.effortRouting;
		const fastRouting = fast.thinking?.effortRouting;
		for (const level of DEVIN_ROUTE_LEVELS) {
			const wireId = standardRouting?.[level];
			const fastWireId = fastRouting?.[level];
			if (wireId !== undefined && fastWireId !== undefined) routes[wireId] ??= fastWireId;
		}
		routes[standard.requestModelId ?? standard.id] ??= fast.requestModelId ?? fast.id;
		standard.priorityLane = { id: fast.id, routes, cost: fast.cost };
		if (fast.isProviderDefault) standard.isProviderDefault = true;
		folded.add(fast);
	}
	return specs.filter(spec => !folded.has(spec));
}
