import type { LimitsMeta } from "./output-meta-format";

/** Apply result and preview limits (non-positive ones are off) while retaining truncation metadata. */
export function applyListLimit<T>(
	items: T[],
	{ limit = 0, headLimit = 0, limitType }: { limit?: number; headLimit?: number; limitType?: "match" | "result" },
): { items: T[]; limitReached?: number; meta: Partial<LimitsMeta> } {
	const meta: Partial<LimitsMeta> = {};
	let limitReached: number | undefined;
	if (limit > 0 && items.length >= limit) {
		items = items.slice(0, limit);
		limitReached = limit;
		meta[limitType === "match" ? "matchLimit" : "resultLimit"] = { reached: limit, suggestion: limit * 2 };
	}
	if (headLimit > 0 && items.length > headLimit) {
		items = items.slice(0, headLimit);
		meta.headLimit = { reached: headLimit, suggestion: headLimit * 2 };
	}
	return { items, limitReached, meta };
}
