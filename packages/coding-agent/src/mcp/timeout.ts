import { logger, MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";

const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS = 600_000;
/** Hard cap on a default-deadline tool call that keeps reporting progress. */
const DEFAULT_MCP_TOOL_CALL_MAX_TOTAL_MS = 3_600_000;
const MCP_TIMEOUT_ENV = "OMP_MCP_TIMEOUT_MS";
const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 250;
const MCP_STARTUP_TIMEOUT_ENV = "OMP_MCP_STARTUP_TIMEOUT_MS";

let neverAbortController: AbortController | undefined;

/** Which part of the MCP lifecycle a deadline guards. */
export type MCPTimeoutPhase = "connect" | "catalog" | "execution";

/** Per-phase deadlines in milliseconds; `0` disables that phase's deadline. */
export interface MCPTimeoutPhases {
	/** Attaching to the server and its `server/discover` or `initialize` handshake. */
	connect?: number;
	/** Listing tools, prompts, resources and resource templates. */
	catalog?: number;
	/** Tool calls, prompt retrieval, resource reads and every other request. */
	execution?: number;
}

/** A bare number applies to every phase; an object sets phases individually. */
export type MCPTimeoutConfig = number | MCPTimeoutPhases;

export const MCP_TIMEOUT_PHASES: readonly MCPTimeoutPhase[] = ["connect", "catalog", "execution"];

/** Process-wide defaults from the `mcp.timeout.*` settings; a server's own `timeout` wins. */
let globalTimeouts: MCPTimeoutPhases = {};

export function setMCPGlobalTimeouts(timeouts: MCPTimeoutPhases): void {
	globalTimeouts = timeouts;
}

const CATALOG_METHODS: Record<string, true> = {
	"tools/list": true,
	"prompts/list": true,
	"resources/list": true,
	"resources/templates/list": true,
};

const CONNECT_METHODS: Record<string, true> = {
	initialize: true,
	"notifications/initialized": true,
	"server/discover": true,
};

/** Phase whose deadline guards a JSON-RPC request or notification. */
export function mcpTimeoutPhaseForMethod(method: string): MCPTimeoutPhase {
	if (Object.hasOwn(CONNECT_METHODS, method)) return "connect";
	if (Object.hasOwn(CATALOG_METHODS, method)) return "catalog";
	return "execution";
}

/** A non-negative integer of milliseconds that a timer can represent: larger delays overflow to ~1 ms in Bun. */
export function isValidTimeoutMs(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMER_DELAY_MS;
}

/**
 * Parse an MCP `timeout` config value: a non-negative integer (ms, `0` disables) or an object with
 * `connect`/`catalog`/`execution` integers. Invalid values and unknown keys are dropped with a
 * warning that names the key; numeric strings are accepted because env expansion yields strings.
 * `label` prefixes warnings (for example `MCP server "foo"`).
 */
export function parseMCPTimeoutConfig(value: unknown, label: string): MCPTimeoutConfig | undefined {
	if (value === undefined || value === null) return undefined;
	const coerce = (raw: unknown): number | undefined => {
		const candidate = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
		return isValidTimeoutMs(candidate) ? candidate : undefined;
	};
	const expected = `expected a non-negative integer number of milliseconds, at most ${MAX_TIMER_DELAY_MS} (0 disables)`;
	if (typeof value !== "object" || Array.isArray(value)) {
		const parsed = coerce(value);
		if (parsed === undefined)
			logger.warn(`${label}: invalid timeout ${JSON.stringify(value)}, ${expected}; ignoring`);
		return parsed;
	}
	const phases: MCPTimeoutPhases = {};
	for (const [key, raw] of Object.entries(value)) {
		if (!MCP_TIMEOUT_PHASES.includes(key as MCPTimeoutPhase)) {
			logger.warn(`${label}: unknown timeout key "${key}", ignoring (valid keys: ${MCP_TIMEOUT_PHASES.join(", ")})`);
			continue;
		}
		const parsed = coerce(raw);
		if (parsed === undefined) {
			logger.warn(`${label}: invalid timeout.${key} ${JSON.stringify(raw)}, ${expected}; ignoring`);
			continue;
		}
		phases[key as MCPTimeoutPhase] = parsed;
	}
	return Object.keys(phases).length > 0 ? phases : undefined;
}

function envTimeoutMs(): number | undefined {
	const raw = Bun.env[MCP_TIMEOUT_ENV]?.trim();
	if (!raw) return undefined;
	const value = Number(raw);
	if (Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_DELAY_MS) return value;
	logger.warn("Ignoring invalid OMP_MCP_TIMEOUT_MS env value; expected a non-negative number within the timer range", {
		value: raw,
	});
	return undefined;
}

/**
 * The deadline of one phase that the operator configured, or `undefined` when none applies.
 * Precedence: `OMP_MCP_TIMEOUT_MS` (every phase), the server's `timeout` (bare number or its
 * phase key), then the `mcp.timeout.*` global for that phase.
 */
export function configuredMCPTimeoutMs(
	configTimeout: MCPTimeoutConfig | undefined,
	phase: MCPTimeoutPhase,
): number | undefined {
	const env = envTimeoutMs();
	if (env !== undefined) return env;
	const candidate = typeof configTimeout === "number" ? configTimeout : configTimeout?.[phase];
	// SDK callers can pass a typed config that never went through parseMCPTimeoutConfig.
	return (isValidTimeoutMs(candidate) ? candidate : undefined) ?? globalTimeouts[phase];
}

/** One phase's deadline: the configured value, else 30 seconds. */
export function resolveMCPTimeoutMs(configTimeout: MCPTimeoutConfig | undefined, phase: MCPTimeoutPhase): number {
	return configuredMCPTimeoutMs(configTimeout, phase) ?? DEFAULT_MCP_TIMEOUT_MS;
}

/**
 * Print-mode readiness barrier. A server connects and then lists its catalog one after the other,
 * so its worst case is `connect + catalog`; the barrier waits for the slowest server, using each
 * server's own `timeout` when it has one. It is unbounded (`0`) when any server disables either
 * phase. With no servers it falls back to the global deadlines.
 */
export function resolveMCPReadinessTimeoutMs(serverTimeouts: readonly (MCPTimeoutConfig | undefined)[]): number {
	let budget = 0;
	for (const config of serverTimeouts.length > 0 ? serverTimeouts : [undefined]) {
		const connect = resolveMCPTimeoutMs(config, "connect");
		const catalog = resolveMCPTimeoutMs(config, "catalog");
		if (connect === 0 || catalog === 0) return 0;
		budget = Math.max(budget, connect + catalog);
	}
	return budget;
}

/** Headroom over a tool's own requested wait, so its result can still arrive. */
const TOOL_TIMEOUT_ARG_MARGIN_MS = 30_000;
const SECONDS_ARG = /(?:^|_)(?:s|sec|secs|seconds?)$|Seconds?$|Secs?$/;
const MILLISECONDS_ARG = /(?:^|_)ms$|Ms$|_?millis(?:econds)?$/i;
const TIMEOUT_ARG = /^(?:timeout|wait|deadline|max_?wait)/i;

/**
 * The longest wait a `tools/call`'s own arguments ask for (`timeout`, `timeout_ms`,
 * `timeoutInSeconds`, `wait_seconds`, …), in ms. A bare `timeout` reads as seconds
 * up to 1000 and as milliseconds above.
 */
export function requestedToolTimeoutMs(args: unknown): number | undefined {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
	let longest: number | undefined;
	for (const [key, value] of Object.entries(args)) {
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || !TIMEOUT_ARG.test(key)) continue;
		const ms = MILLISECONDS_ARG.test(key) ? value : SECONDS_ARG.test(key) || value <= 1000 ? value * 1000 : value;
		longest = longest === undefined ? ms : Math.max(longest, ms);
	}
	return longest;
}

/** Deadline for one request: `timeoutMs` restarts on progress, `maxTotalMs` bounds the whole call. */
export interface MCPRequestDeadline {
	timeoutMs: number;
	maxTotalMs: number;
	/** The phase whose deadline this is, for error text. */
	phase: MCPTimeoutPhase;
}

/**
 * Deadline for one request, from the phase its method belongs to. A configured timeout
 * (`OMP_MCP_TIMEOUT_MS`, the server's `timeout` or the `mcp.timeout.*Ms` setting) is a
 * hard cap, as are handshakes and listings. A `tools/call` without one gets
 * {@link DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS}, restarted by progress up to
 * {@link DEFAULT_MCP_TOOL_CALL_MAX_TOTAL_MS}. Neither is ever shorter than the wait the call's own
 * arguments request.
 */
export function resolveMCPRequestDeadline(
	configTimeout: MCPTimeoutConfig | undefined,
	method: string,
	params?: Record<string, unknown>,
): MCPRequestDeadline {
	const phase = mcpTimeoutPhaseForMethod(method);
	const configured = configuredMCPTimeoutMs(configTimeout, phase);
	if (method !== "tools/call") {
		const timeoutMs = configured ?? DEFAULT_MCP_TIMEOUT_MS;
		return { timeoutMs, maxTotalMs: timeoutMs, phase };
	}
	const base = configured ?? DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS;
	if (!isMCPTimeoutEnabled(base)) return { timeoutMs: base, maxTotalMs: base, phase };
	const requested = requestedToolTimeoutMs(params?.arguments);
	const timeoutMs = requested === undefined ? base : Math.max(base, requested + TOOL_TIMEOUT_ARG_MARGIN_MS);
	const maxTotalMs = configured === undefined ? Math.max(timeoutMs, DEFAULT_MCP_TOOL_CALL_MAX_TOTAL_MS) : timeoutMs;
	return { timeoutMs, maxTotalMs, phase };
}

/** Resolve the non-blocking discovery window; zero waits for initial connections to settle. */
export function resolveMCPStartupTimeoutMs(configTimeout?: number): number {
	const raw = Bun.env[MCP_STARTUP_TIMEOUT_ENV]?.trim();
	if (raw) {
		const value = Number(raw);
		if (Number.isFinite(value) && value >= 0) return value;
		logger.warn("Ignoring invalid OMP_MCP_STARTUP_TIMEOUT_MS env value; expected a non-negative number", {
			value: raw,
		});
	}
	return configTimeout ?? DEFAULT_MCP_STARTUP_TIMEOUT_MS;
}

export function isMCPTimeoutEnabled(timeoutMs: number): boolean {
	return timeoutMs > 0;
}

export function describeMCPTimeout(timeoutMs: number): string {
	return isMCPTimeoutEnabled(timeoutMs) ? `${timeoutMs}ms` : "disabled";
}

export function getNeverAbortSignal(): AbortSignal {
	neverAbortController ??= new AbortController();
	return neverAbortController.signal;
}

/** Tracks a request deadline separately from caller and transport cancellation. */
export interface MCPTimeoutOperation {
	signal?: AbortSignal;
	/** Clear the deadline while preserving cancellation of any still-open response stream. */
	clear: () => void;
	isTimeoutAbort: (error: unknown) => boolean;
	/** True when this operation's own timer fired (regardless of what error a consumer saw). */
	timedOut: () => boolean;
	/** Restart the deadline (the server reported progress), never past the hard cap. No-op once it fired or was cleared. */
	refresh: () => void;
}

/** Apply a deadline without allowing a later abort source to overwrite the first one. */
export function createMCPTimeout(
	timeoutMs: number,
	signal?: AbortSignal,
	maxTotalMs: number = timeoutMs,
): MCPTimeoutOperation {
	if (!isMCPTimeoutEnabled(timeoutMs)) {
		return {
			signal,
			clear: () => {},
			isTimeoutAbort: () => false,
			timedOut: () => false,
			refresh: () => {},
		};
	}

	const abortController = new AbortController();
	// Track which abort source fired first so neither a later caller abort nor
	// a later timer can overwrite the earlier one. Without this:
	// - Timer fires during response.json(), caller aborts before catch →
	//   both signals aborted, old `!signal?.aborted` was false → timeout
	//   leaked as SyntaxError ("Unexpected end of JSON input").
	// - Caller aborts first, body-read rejects after timeoutMs → timer still
	//   fires → caller cancellation misreported as timeout.
	let timerFired = false;
	let callerAborted = false;
	let timeoutId: NodeJS.Timeout | undefined;
	let cleared = false;
	const startedAt = Date.now();
	function onDeadline(): void {
		if (callerAborted) return;
		timerFired = true;
		abortController.abort();
	}
	const onCallerAbort = (): void => {
		callerAborted = true;
		clearTimeout(timeoutId);
	};
	if (signal?.aborted) {
		callerAborted = true;
		abortController.abort(signal.reason);
	} else {
		timeoutId = setTimeout(onDeadline, timeoutMs);
		signal?.addEventListener("abort", onCallerAbort, { once: true });
	}
	const operationSignal = signal ? AbortSignal.any([signal, abortController.signal]) : abortController.signal;

	return {
		signal: operationSignal,
		clear: () => {
			cleared = true;
			clearTimeout(timeoutId);
			signal?.removeEventListener("abort", onCallerAbort);
		},
		refresh: () => {
			if (cleared || timerFired || callerAborted || timeoutId === undefined) return;
			const delay = Math.min(timeoutMs, startedAt + maxTotalMs - Date.now());
			if (delay <= 0) return;
			clearTimeout(timeoutId);
			timeoutId = setTimeout(onDeadline, delay);
		},
		isTimeoutAbort: error =>
			timerFired &&
			(error instanceof Error
				? error.name === "AbortError" || (error.name === "SyntaxError" && operationSignal.aborted)
				: false),
		timedOut: () => timerFired,
	};
}
