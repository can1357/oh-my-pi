export interface ToolTimeoutConfig {
	/** Seconds used when the agent omits the field; `min`/`max` bound any value. */
	default: number;
	min: number;
	max: number;
}

export const TOOL_TIMEOUTS = {
	bash: { default: 300, min: 1, max: 3600 },
	eval: { default: 30, min: 1, max: 3600 },
	browser: { default: 30, min: 1, max: 300 },
	computer: { default: 120, min: 1, max: 300 },
	ssh: { default: 60, min: 1, max: 3600 },
	fetch: { default: 20, min: 1, max: 45 },
	lsp: { default: 20, min: 5, max: 300 },
	debug: { default: 30, min: 5, max: 300 },
	dsm: { default: 120, min: 1, max: 3600 },
} as const satisfies Record<string, ToolTimeoutConfig>;

export type ToolWithTimeout = keyof typeof TOOL_TIMEOUTS;

/**
 * Clamp a timeout (the tool default when omitted) to the tool's range. A positive `maxTimeout`
 * (`tools.maxTimeout`) caps the resolved value, default included, before `min`/`max` apply.
 */
export function clampTimeout(tool: ToolWithTimeout, rawTimeout?: number, maxTimeout?: number): number {
	const config = TOOL_TIMEOUTS[tool];
	const timeout = rawTimeout ?? config.default;
	const capped = maxTimeout !== undefined && maxTimeout > 0 ? Math.min(timeout, maxTimeout) : timeout;
	return Math.max(config.min, Math.min(config.max, capped));
}

/** Budgets for one `lsp` tool call, in seconds. */
export interface LspTimeouts {
	/** Wall-clock deadline for the whole call. */
	call: number;
	/** How long to wait for a server that computes its answer on demand (project-aware diagnostics). */
	wait: number;
	/**
	 * The agent's explicit `timeout` when `lsp.minTimeout` raised it — the value the
	 * call asked for, before the floor applied. Absent otherwise.
	 */
	floorRaisedFrom?: number;
}

/**
 * The `lsp.minTimeout` floor, clamped into the tool's own range. Like the per-tool
 * minimum it wins over a lower `tools.maxTimeout` cap; `0`/undefined disables it.
 */
function lspFloorSeconds(minTimeout: number | undefined): number {
	return minTimeout !== undefined && minTimeout > 0
		? Math.min(Math.max(minTimeout, TOOL_TIMEOUTS.lsp.min), TOOL_TIMEOUTS.lsp.max)
		: 0;
}

/**
 * An `lsp` call's budgets, clamped like {@link clampTimeout}: an explicit `timeout` sets both;
 * otherwise the wait is `lsp.requestTimeout` and the deadline the tool default raised to it,
 * so the call never cuts a slow server off first. A positive `minTimeout` (`lsp.minTimeout`)
 * floors every budget — agent overrides and the configured default alike — and, like the
 * tool's own minimum, beats a lower global cap.
 */
export function resolveLspTimeouts(
	requested: number | undefined,
	requestTimeout: number,
	maxTimeout?: number,
	minTimeout?: number,
): LspTimeouts {
	const floor = lspFloorSeconds(minTimeout);
	if (requested !== undefined) {
		const seconds = clampTimeout("lsp", requested, maxTimeout);
		if (floor > seconds) return { call: floor, wait: floor, floorRaisedFrom: requested };
		return { call: seconds, wait: seconds };
	}
	return {
		call: Math.max(floor, clampTimeout("lsp", Math.max(TOOL_TIMEOUTS.lsp.default, requestTimeout), maxTimeout)),
		wait: Math.max(floor, clampTimeout("lsp", requestTimeout, maxTimeout)),
	};
}

/**
 * A note for `lsp` timeout errors naming where the budget came from: empty when the
 * agent passed no `timeout` (the configured default speaks for itself), the configured
 * default when an explicit agent override is in effect, and requested/effective values
 * when `lsp.minTimeout` raised an override.
 */
export function lspTimeoutSource(
	requested: number | undefined,
	requestTimeoutSec: number,
	budget: LspTimeouts,
): string {
	if (requested === undefined) return "";
	if (budget.floorRaisedFrom !== undefined) {
		return `(agent requested ${budget.floorRaisedFrom}s; raised to the lsp.minTimeout floor of ${budget.call}s)`;
	}
	return `(agent override; configured default: ${requestTimeoutSec}s)`;
}
