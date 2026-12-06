import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

const isSafeCap = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * Most questions one System One judgment request to this model may carry
 * (`model.maxQuestions` when a positive integer, else the `judgment-questions-max` axis), or `undefined` when the endpoint takes any
 * batch size.
 */
export function resolveJudgmentQuestionsMax(model: Model): number | undefined {
	const own = model.maxQuestions;
	if (isSafeCap(own)) return own;
	const catalog = resolveCatalogPolicy(model).judgmentQuestionsMax;
	return isSafeCap(catalog) ? catalog : undefined;
}
