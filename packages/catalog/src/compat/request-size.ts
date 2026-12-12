import { toModelSpec } from "../provider-models/bundled-references";
import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";
import { onCascadeRulesChange } from "./cascade";
import { resolveCatalogAxes } from "./resolve";

const imageBudgetCache = new Map<string, number | null>();
const IMAGE_BUDGET_CACHE_MAX = 8192;
onCascadeRulesChange(() => imageBudgetCache.clear());

/**
 * Maximum encoded inline-image bytes retained per request for a deployment with a documented body-size limit.
 * The axis is a host contract: a rerouted endpoint (proxy, gateway) imposes its own limit, so the budget applies
 * only when `budgetedHost` says the request reaches the host the rules describe: pi-ai's `reachesBudgetedHost`
 * (the model's official endpoint, following request-time reroutes).
 */
export function resolveInlineImageByteBudget(model: Model, budgetedHost: boolean): number | undefined {
	if (!budgetedHost) return undefined;
	const key = `${model.provider} ${model.id} ${model.api}`;
	let budget = imageBudgetCache.get(key);
	if (budget === undefined) {
		const value = resolveCatalogAxes(toModelSpec(model)).inlineImageByteBudget;
		budget = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
		if (imageBudgetCache.size >= IMAGE_BUDGET_CACHE_MAX) imageBudgetCache.clear();
		imageBudgetCache.set(key, budget);
	}
	return budget ?? undefined;
}

/**
 * Most inline audio and video base64 characters the deployment accepts in one request (`inline-media-byte-budget`),
 * or `undefined` when no rule names it. Same gate as {@link resolveInlineImageByteBudget}.
 */
export function resolveInlineMediaByteBudget(model: Model, budgetedHost: boolean): number | undefined {
	if (!budgetedHost) return undefined;
	const value = resolveCatalogPolicy(model).inlineMediaByteBudget;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Largest audio or video file uploaded to the deployment's file store (`media-upload-byte-limit`), or `undefined`
 * when no rule names it. Same gate as {@link resolveInlineImageByteBudget}.
 */
export function resolveMediaUploadByteLimit(model: Model, budgetedHost: boolean): number | undefined {
	if (!budgetedHost) return undefined;
	const value = resolveCatalogPolicy(model).mediaUploadByteLimit;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Largest request body the deployment accepts (`request-body-byte-limit`), or `undefined` when no rule names it.
 * Same gate as {@link resolveInlineImageByteBudget}.
 */
export function resolveRequestBodyByteLimit(model: Model, budgetedHost: boolean): number | undefined {
	if (!budgetedHost) return undefined;
	const value = resolveCatalogPolicy(model).requestBodyByteLimit;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Most images one request to this deployment may carry, or `undefined` when no rule names the host. A configured
 * `model.imageCountBudget` wins: the user knows the host behind a custom gateway. Otherwise the
 * `official-image-count-budget` axis replaces `image-count-budget` only when `budgetedHost` says the request
 * reaches the host the rules describe (see {@link resolveInlineImageByteBudget}); a rerouted endpoint keeps the
 * provider's generic budget.
 */
export function resolveImageCountBudget(model: Model, budgetedHost: boolean): number | undefined {
	if (model.imageCountBudget !== undefined) return model.imageCountBudget;
	const policy = resolveCatalogPolicy(model);
	const value = (budgetedHost && policy.officialImageCountBudget) || policy.imageCountBudget;
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A model line's decoded-audio budget per request ({@link resolveDecodedAudioBudget}). */
export interface DecodedAudioBudget {
	/** Most decoded audio bytes one request may carry (`decoded-audio-byte-budget`). */
	byteBudget: number;
	/** Decoded bytes one second of audio costs (`decoded-audio-bytes-per-second`). */
	bytesPerSecond: number;
}

/**
 * The model line's decoded-audio budget, or `undefined` when no rule names both axes. Not gated on the host: the
 * model's audio decoder sets it, so a proxy in front of the same model reaches the same limit.
 */
export function resolveDecodedAudioBudget(model: Model): DecodedAudioBudget | undefined {
	const policy = resolveCatalogPolicy(model);
	const byteBudget = policy.decodedAudioByteBudget;
	const bytesPerSecond = policy.decodedAudioBytesPerSecond;
	if (typeof byteBudget !== "number" || !Number.isFinite(byteBudget) || byteBudget <= 0) return undefined;
	if (typeof bytesPerSecond !== "number" || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return undefined;
	return { byteBudget, bytesPerSecond };
}
