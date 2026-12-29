import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Most questions one System One judgment request to this model may carry
 * (`judgment-questions-max` axis), or `undefined` when the endpoint takes any
 * batch size.
 */
export function resolveJudgmentQuestionsMax(model: Model): number | undefined {
	const value = resolveCatalogPolicy(model).judgmentQuestionsMax;
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Path the model's deployment serves its judgment API under, below the request
 * base URL (`judgment-base-path` axis), or `undefined` when the wire's route
 * sits directly under it.
 */
export function resolveJudgmentBasePath(model: Model): string | undefined {
	const value = resolveCatalogPolicy(model).judgmentBasePath;
	return typeof value === "string" ? value : undefined;
}
