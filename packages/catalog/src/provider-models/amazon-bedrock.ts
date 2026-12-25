/**
 * Amazon Bedrock Runtime model discovery. The `bedrock` control plane lists
 * the region's foundation models (`ListFoundationModels`) and system-defined
 * cross-region inference profiles (`ListInferenceProfiles`); each streaming
 * text model becomes a Converse row under its on-demand id and under every
 * profile id that routes to it. Neither listing reports limits, prices, or
 * reasoning, so rows borrow them from the bundled row of the same foundation
 * model ({@link bedrockRuntimeReference}).
 *
 * Discovery is additive: bundled rows for other geos stay listed. The
 * control-plane endpoint and its authenticated fetch come from the
 * `amazon-bedrock` transport's `prepareModelDiscovery` in `@oh-my-pi/pi-ai`.
 */
import { isExcludedModel } from "../compat/behavior";
import type { ModelManagerOptions } from "../model-manager";
import { getBundledModels } from "../models";
import type { Api, FetchImpl, Model, ModelSpec } from "../types";
import { discoveryFetch, isRecord } from "../utils";
import {
	bedrockFoundationKey,
	bedrockFoundationName,
	bedrockProfileName,
	bedrockProfileRank,
} from "./bedrock-profiles";
import type { ModelManagerConfig } from "./descriptor-types";

/** Converse origin of bundled rows; the transport re-points AWS's host at the request region. */
const BEDROCK_RUNTIME_BASE_URL = "https://bedrock-runtime.us-east-1.amazonaws.com";
const FOUNDATION_MODEL_ARN = /:foundation-model\/(.+)$/;

/** The `FoundationModelSummary` facts discovery reads. */
interface FoundationModel {
	id: string;
	name: string | undefined;
	input: readonly string[];
	output: readonly string[];
	streaming: boolean;
	onDemand: boolean;
	legacy: boolean;
}

/** A system-defined inference profile and the foundation model it routes to. */
interface InferenceProfile {
	id: string;
	foundationId: string;
}

let runtimeIndex: { byId: Map<string, Model<Api>>; byKey: Map<string, Model<Api>> } | undefined;

/**
 * The bundled Bedrock Runtime row describing a model id: the exact id, else
 * the preferred row sharing its {@link bedrockFoundationKey} (foundation id,
 * then `global.`, then any geo). Bedrock Mantle discovery borrows the same
 * intrinsic facts.
 */
export function bedrockRuntimeReference(id: string): Model<Api> | undefined {
	if (!runtimeIndex) {
		const byId = new Map<string, Model<Api>>();
		const byKey = new Map<string, Model<Api>>();
		for (const model of getBundledModels("amazon-bedrock")) {
			byId.set(model.id, model);
			const key = bedrockFoundationKey(model.id);
			const held = byKey.get(key);
			if (!held || bedrockProfileRank(model.id) < bedrockProfileRank(held.id)) byKey.set(key, model);
		}
		runtimeIndex = { byId, byKey };
	}
	return runtimeIndex.byId.get(id) ?? runtimeIndex.byKey.get(bedrockFoundationKey(id));
}

function strings(value: unknown): readonly string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** GET one control-plane listing; AWS error bodies carry their reason in `message`. */
async function getJson(fetchImpl: FetchImpl, url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const response = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" }, signal });
	const payload: unknown = await response.json().catch(() => undefined);
	const path = new URL(url).pathname;
	if (!response.ok) {
		const reason = isRecord(payload) && typeof payload.message === "string" ? `: ${payload.message}` : "";
		throw new Error(`GET ${path} returned HTTP ${response.status}${reason}`);
	}
	if (!isRecord(payload)) throw new Error(`GET ${path} returned invalid JSON`);
	return payload;
}

async function listFoundationModels(
	fetchImpl: FetchImpl,
	baseUrl: string,
	signal?: AbortSignal,
): Promise<Map<string, FoundationModel>> {
	const payload = await getJson(fetchImpl, `${baseUrl}/foundation-models?byOutputModality=TEXT`, signal);
	if (!Array.isArray(payload.modelSummaries)) throw new Error("GET /foundation-models returned no modelSummaries");
	const models = new Map<string, FoundationModel>();
	for (const summary of payload.modelSummaries) {
		if (!isRecord(summary) || typeof summary.modelId !== "string") continue;
		const lifecycle = isRecord(summary.modelLifecycle) ? summary.modelLifecycle.status : undefined;
		models.set(summary.modelId, {
			id: summary.modelId,
			name: typeof summary.modelName === "string" ? summary.modelName : undefined,
			input: strings(summary.inputModalities),
			output: strings(summary.outputModalities),
			streaming: summary.responseStreamingSupported === true,
			onDemand: strings(summary.inferenceTypesSupported).includes("ON_DEMAND"),
			legacy: lifecycle === "LEGACY",
		});
	}
	return models;
}

async function listInferenceProfiles(
	fetchImpl: FetchImpl,
	baseUrl: string,
	signal?: AbortSignal,
): Promise<InferenceProfile[]> {
	const profiles: InferenceProfile[] = [];
	let nextToken: string | undefined;
	do {
		const query = new URLSearchParams({ type: "SYSTEM_DEFINED", maxResults: "1000" });
		if (nextToken) query.set("nextToken", nextToken);
		const payload = await getJson(fetchImpl, `${baseUrl}/inference-profiles?${query}`, signal);
		if (!Array.isArray(payload.inferenceProfileSummaries)) {
			throw new Error("GET /inference-profiles returned no inferenceProfileSummaries");
		}
		for (const summary of payload.inferenceProfileSummaries) {
			if (!isRecord(summary) || typeof summary.inferenceProfileId !== "string") continue;
			// Every ARN names the same foundation model in a different source region.
			const arn =
				Array.isArray(summary.models) && isRecord(summary.models[0]) ? summary.models[0].modelArn : undefined;
			const foundationId = typeof arn === "string" ? FOUNDATION_MODEL_ARN.exec(arn)?.[1] : undefined;
			if (foundationId) profiles.push({ id: summary.inferenceProfileId, foundationId });
		}
		nextToken = typeof payload.nextToken === "string" && payload.nextToken ? payload.nextToken : undefined;
	} while (nextToken);
	return profiles;
}

/**
 * Whether Converse can stream text from the model. Text-only output drops
 * speech-to-speech SKUs (Nova Sonic, bidirectional-stream only) besides
 * embedding and image models; retired (`LEGACY`) SKUs drop out too.
 */
function isConversational(model: FoundationModel): boolean {
	return (
		model.streaming &&
		!model.legacy &&
		model.input.includes("TEXT") &&
		model.output.length === 1 &&
		model.output[0] === "TEXT"
	);
}

function discoveredModel(id: string, foundation: FoundationModel): ModelSpec<"bedrock-converse-stream"> {
	const row: ModelSpec<"bedrock-converse-stream"> = {
		id,
		name: bedrockProfileName(id, foundation.name ?? foundation.id),
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: BEDROCK_RUNTIME_BASE_URL,
		input: foundation.input.includes("IMAGE") ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	};
	const reference = bedrockRuntimeReference(id);
	if (!reference) return row;
	return {
		...row,
		name: bedrockProfileName(id, bedrockFoundationName(reference.name)),
		reasoning: reference.reasoning,
		cost: reference.cost,
		contextWindow: reference.contextWindow,
		maxTokens: reference.maxTokens,
	};
}

/** The region's Converse roster: on-demand foundation ids plus every inference profile id. */
async function fetchBedrockModels(
	fetchImpl: FetchImpl,
	baseUrl: string,
	signal?: AbortSignal,
): Promise<ModelSpec<"bedrock-converse-stream">[]> {
	const [foundations, profiles] = await Promise.all([
		listFoundationModels(fetchImpl, baseUrl, signal),
		listInferenceProfiles(fetchImpl, baseUrl, signal),
	]);
	const rows = new Map<string, ModelSpec<"bedrock-converse-stream">>();
	const add = (id: string, foundation: FoundationModel) => {
		// Undrivable SKUs are rule-owned (`runtime/behavior.kdl` exclude-models), keyed by foundation id.
		if (isExcludedModel("amazon-bedrock", id) || isExcludedModel("amazon-bedrock", foundation.id)) return;
		rows.set(id, discoveredModel(id, foundation));
	};
	for (const foundation of foundations.values()) {
		if (foundation.onDemand && isConversational(foundation)) add(foundation.id, foundation);
	}
	for (const profile of profiles) {
		const foundation = foundations.get(profile.foundationId);
		if (foundation && isConversational(foundation)) add(profile.id, foundation);
	}
	return [...rows.values()].sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Bedrock Runtime model manager. Without an authenticated control-plane
 * endpoint (no AWS credentials, a gateway `baseUrl`) only the bundled roster
 * is served.
 */
export function amazonBedrockModelManagerOptions(
	config: ModelManagerConfig = {},
): ModelManagerOptions<"bedrock-converse-stream"> {
	const { authenticated, baseUrl } = config;
	if (!authenticated || !baseUrl) return { providerId: "amazon-bedrock" };
	const fetchImpl = discoveryFetch(config.fetch);
	return {
		providerId: "amazon-bedrock",
		fetchDynamicModels: signal => fetchBedrockModels(fetchImpl, baseUrl, signal),
	};
}
