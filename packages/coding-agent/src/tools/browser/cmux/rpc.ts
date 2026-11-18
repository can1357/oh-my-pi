import { parseFlag } from "@oh-my-pi/pi-utils";
import { ToolError } from "../../tool-errors";
import type { Observation, ObservationEntry } from "../tab-protocol";

/** cmux could not host a browser here: its socket refused the connection, or it opened no browser split. */
export class CmuxUnavailableError extends ToolError {}

export interface CmuxKind {
	kind: "cmux";
	socketPath: string;
	password?: string;
	surface?: string;
}

export interface CmuxSnapshotResult {
	snapshot?: unknown;
	refs?: Record<string, { role?: unknown; name?: unknown }>;
	page?: { title?: unknown; url?: unknown; ready_state?: unknown; text?: unknown; html?: unknown };
	url?: unknown;
	title?: unknown;
	ready_state?: unknown;
	surface_id?: unknown;
}

export interface CmuxEvalResult {
	value?: unknown;
	surface_id?: unknown;
	content_world?: unknown;
}

export interface CmuxUrlGetResult {
	url?: unknown;
	surface_id?: unknown;
	workspace_id?: unknown;
}

export interface CmuxScreenshotResult {
	png_base64?: unknown;
	path?: unknown;
	url?: unknown;
	surface_id?: unknown;
	width?: unknown;
	height?: unknown;
}

export interface CmuxGeometry {
	innerWidth: number;
	innerHeight: number;
	dpr: number;
	scrollX: number;
	scrollY: number;
	scrollWidth: number;
	scrollHeight: number;
}

export const GEOMETRY_SCRIPT =
	"(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio||1, scrollX: window.scrollX, scrollY: window.scrollY, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight }))()";

/** `value` when it is a non-empty string. */
function nonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function cmuxSnapshotToObservation(
	result: CmuxSnapshotResult,
	viewport: Observation["viewport"],
	geometry: CmuxGeometry,
): Observation {
	const elements: ObservationEntry[] = [];
	for (const [ref, value] of Object.entries(result.refs ?? {})) {
		if (!value) continue;
		const id = Number.parseInt(ref.replace(/^@?e/, ""), 10);
		if (Number.isNaN(id)) continue;
		elements.push({ id, role: nonEmpty(value.role) ?? "generic", name: nonEmpty(value.name), states: [] });
	}
	elements.sort((a, b) => a.id - b.id);
	const url = nonEmpty(result.url) ?? nonEmpty(result.page?.url) ?? "about:blank";
	const title = nonEmpty(result.title) ?? nonEmpty(result.page?.title);
	return {
		url,
		title,
		viewport,
		scroll: {
			x: geometry.scrollX,
			y: geometry.scrollY,
			width: geometry.innerWidth,
			height: geometry.innerHeight,
			scrollWidth: geometry.scrollWidth,
			scrollHeight: geometry.scrollHeight,
		},
		elements,
	};
}

export function serializeEval(fn: string | ((...args: unknown[]) => unknown), args: unknown[]): string {
	if (typeof fn === "string") return fn;
	return `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(",")})`;
}

/**
 * Like {@link serializeEval}, but wraps the expression in a page-side try/catch envelope so a throwing script surfaces
 * its message + stack instead of the daemon's opaque `js_error`, and a Promise return (which the daemon cannot
 * serialize) is flagged explicitly. String scripts run through indirect eval to keep global-scope semantics;
 * `undefined` comes back as `null`. Decode with {@link unwrapEvalEnvelope}.
 */
export function serializeEvalWithEnvelope(fn: string | ((...args: unknown[]) => unknown), args: unknown[]): string {
	const inner = serializeEval(fn, args);
	return wrapEvalEnvelope(typeof fn === "string" ? `(0, eval)(${JSON.stringify(inner)})` : inner);
}

/** Wrap an expression, evaluated as written, in the {@link serializeEvalWithEnvelope} envelope. */
export function wrapEvalEnvelope(expression: string): string {
	return `(() => {
		try {
			const __v = (${expression});
			if (__v && typeof __v.then === "function") return { __ompPromise: true };
			return { __ompOk: __v === undefined ? null : __v };
		} catch (e) {
			return { __ompErr: (e && (e.stack || e.message)) || String(e) };
		}
	})()`;
}

/**
 * Decode a {@link serializeEvalWithEnvelope} result: rethrow page-side exceptions as {@link ToolError}s, reject Promise
 * returns, and pass through values from daemons that did not run the wrapper.
 */
export function unwrapEvalEnvelope<R>(value: unknown, label: string): R {
	if (value && typeof value === "object") {
		if ("__ompErr" in value && typeof value.__ompErr === "string") {
			throw new ToolError(`${label} threw a JavaScript exception:\n${value.__ompErr}`);
		}
		if ("__ompPromise" in value && value.__ompPromise === true) {
			throw new ToolError(
				`${label} returned a Promise, but this surface evaluates synchronously and cannot await it — return a plain value (poll with waitForFunction for async state instead)`,
			);
		}
		if ("__ompOk" in value) return value.__ompOk as R;
	}
	return value as R;
}

export function mapWaitUntil(waitUntil: string | undefined): "interactive" | "complete" {
	return waitUntil === "domcontentloaded" ? "interactive" : "complete";
}

export function resolveCmuxKind(
	options?: { surface?: string; settingEnabled?: boolean } | null,
	env: Record<string, string | undefined> = process.env,
): CmuxKind | null {
	const socketPath = env.CMUX_SOCKET_PATH;
	if (!parseFlag(env.PI_BROWSER_CMUX, options?.settingEnabled ?? true) || !socketPath) return null;
	return { kind: "cmux", socketPath, password: env.CMUX_SOCKET_PASSWORD || undefined, surface: options?.surface };
}
