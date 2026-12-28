import type { ContextBreakdown } from "./context-usage";

interface ContextCategoryDescriptor {
	readonly id: string;
	readonly label: string;
	/** Overview row label when the Overview weight differs from the category's content. */
	readonly overviewLabel?: string;
	/** Listed with its weight but never opened. */
	readonly openable?: false;
}

/** Context categories in display order. */
export const CONTEXT_CATEGORIES = [
	{ id: "system-prompt", label: "System Prompt" },
	{ id: "instruction-files", label: "Instruction Files" },
	{ id: "skills", label: "Skills" },
	{ id: "built-in-tools", label: "Built-in Tools" },
	{ id: "custom-tools", label: "Custom Tools" },
	{ id: "user-messages", label: "User / Developer Messages" },
	{ id: "assistant-messages", label: "Assistant Messages" },
	{ id: "assistant-thinking", label: "Assistant Thinking" },
	{ id: "tool-calls", label: "Tool Calls" },
	{ id: "tool-output", label: "Tool Output" },
] as const satisfies readonly ContextCategoryDescriptor[];

export type ContextCategoryId = (typeof CONTEXT_CATEGORIES)[number]["id"];

export interface ContextThinkingGroup {
	readonly id: string;
	readonly label: string;
	readonly tokens: number;
	readonly interrupted?: boolean;
}

/** UTF-16 offsets into entry text of a viewer-only marker standing in for content shown in another category. */
export interface ContextViewSourceMarker {
	readonly start: number;
	readonly end: number;
	readonly category: ContextCategoryId;
}

export interface ContextViewEntry {
	readonly id: string;
	readonly label: string;
	readonly text: string;
	/** Aggregation weight for the unscaled replay estimate; shared blocks contribute through their group. */
	readonly tokens: number;
	readonly interrupted?: boolean;
	readonly thinkingGroup?: ContextThinkingGroup;
	readonly path?: string;
	readonly info?: string;
	readonly timestamp?: number;
	readonly callId?: string;
	/** Sorted, non-overlapping markers in `text`, drawn in their category's color. */
	readonly sourceMarkers?: readonly ContextViewSourceMarker[];
}

export interface ContextViewCategory {
	id: ContextCategoryId;
	key?: string;
	label: string;
	/** Overview attribution weight, not reported usage. */
	tokens: number;
	entries: ContextViewEntry[];
	children?: ContextViewCategory[];
}

export interface ContextViewData {
	readonly breakdown: ContextBreakdown;
	readonly categories: readonly ContextViewCategory[];
	/** Snapshot caveats shown under the Overview legend. */
	readonly notices?: readonly string[];
}

/** One category's share of the current usage. */
export interface ContextCategoryUsage {
	readonly id: ContextCategoryId;
	readonly label: string;
	readonly tokens: number;
}

/** What fills the context window, by the categories of the `/context` panel, without their entries. All counts are integers. */
export interface ContextCategoryBreakdown extends Pick<
	ContextBreakdown,
	"contextWindow" | "usedTokens" | "autoCompactBufferTokens" | "freeTokens" | "thresholdTokens"
> {
	readonly categories: readonly ContextCategoryUsage[];
}

/** Largest-remainder split of `total` by `weights`. */
function allocateTokens(weights: readonly number[], total: number): number[] | undefined {
	const sum = weights.reduce((value, weight) => value + weight, 0);
	if (!(sum > 0) || !Number.isFinite(sum)) return undefined;
	const shares = weights.map((weight, index) => {
		const exact = (total * weight) / sum;
		return { index, tokens: Math.floor(exact), remainder: exact - Math.floor(exact) };
	});
	const remaining = total - shares.reduce((value, share) => value + share.tokens, 0);
	const ranked = shares.toSorted((a, b) => b.remainder - a.remainder || a.index - b.index);
	for (let index = 0; index < remaining; index++) ranked[index]!.tokens++;
	return shares.map(share => share.tokens);
}

/** Current usage attributed to categories by weight, then each share to its children. */
export function allocateUsage(
	categories: readonly ContextViewCategory[],
	usage: number,
): Map<ContextViewCategory, number> | undefined {
	const allocation = new Map<ContextViewCategory, number>();
	const allocate = (siblings: readonly ContextViewCategory[], total: number): boolean => {
		const shares = allocateTokens(
			siblings.map(category => category.tokens),
			total,
		);
		if (!shares) return false;
		siblings.forEach((category, index) => {
			allocation.set(category, shares[index]!);
			if (category.children) allocate(category.children, shares[index]!);
		});
		return true;
	};
	return allocate(categories, usage) ? allocation : undefined;
}
