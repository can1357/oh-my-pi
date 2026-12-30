import { isRecord } from "@oh-my-pi/pi-utils";
import type { SecretSourceRequest } from "../../extensibility/extensions/types";
import type { ToolSession } from "../registry";
import { throwIfAborted, ToolError } from "../tool-errors";
import type { TabCallStep } from "./tab-call";

/** The source the ai-vault extension registers with `registerSecretSource`. */
export const DEFAULT_SECRET_SOURCE = "ai-vault";

const SECRET_OPTIONS: readonly string[] = ["source", "name", "field", "reason"];

/** Where `tab.fillSecret` types: a CSS selector in the top-level document, or an element handle step. */
export type SecretFillTarget = { kind: "selector"; selector: string } | { kind: "handle"; handle: TabCallStep };

export interface SecretFillPlan {
	source: string;
	name: string;
	field?: string;
	reason?: string;
	target: SecretFillTarget;
}

/** The page location a `SecretSourceRequest` and a post-approval check use. */
export interface SecretTargetInfo {
	url: string;
	origin: string;
}

export interface SecretRunResult {
	displays: unknown;
	returnValue: unknown;
}

export type SecretFillRunRequest =
	| { callChain: readonly TabCallStep[]; timeoutMs: number; onNotice?: (text: string) => void }
	| { code: string; timeoutMs: number; onNotice?: (text: string) => void };

export interface SecretFillRunOptions<T extends SecretRunResult> {
	session: ToolSession;
	tab: string;
	plan: SecretFillPlan;
	timeoutMs: number;
	signal?: AbortSignal;
	onNotice?: (text: string) => void;
	/** Runs a helper chain or code in the target tab (production: `runInTab`). */
	run: (request: SecretFillRunRequest) => Promise<T>;
	/** Clock seam for tests; defaults to `performance.now`. */
	now?: () => number;
}

const REFUSAL_MESSAGES: Readonly<Record<string, string>> = {
	insecure: "tab.fillSecret() requires an HTTPS page (HTTP is allowed only for loopback hosts).",
	origin: "tab.fillSecret() cancelled: the page origin changed while the secret was pending.",
	selector: "tab.fillSecret() selector must be a CSS selector matching the password field.",
	missing: "tab.fillSecret() target must be a visible, editable, top-level password input (no element matched).",
	password: "tab.fillSecret() target must be a visible, editable, top-level password input (not a password input).",
	"top-level":
		"tab.fillSecret() target must be a visible, editable, top-level password input (not in the top-level document).",
	editable: "tab.fillSecret() target must be a visible, editable, top-level password input (disabled or read-only).",
	visible: "tab.fillSecret() target must be a visible, editable, top-level password input (hidden).",
	url: "tab.fillSecret() cancelled: the page URL is not readable.",
};

const TARGET_REFUSAL =
	"tab.fillSecret() target must be a visible, editable, top-level password input on a secure page.";

/** The refusal key the fill script returns when the page changes between approval and typing. */
const REFUSAL_SENTINEL = "__ompSecretFillRefusal";

const PAGE_VALIDATOR_SOURCE = `function (target, expectedOrigin) {
	const loc = globalThis.location;
	const href = loc && typeof loc.href === "string" ? loc.href : "";
	let url;
	try { url = new URL(href); } catch { return { ok: false, code: "url" }; }
	const host = url.hostname.toLowerCase();
	const loopback = host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1" || host === "[::1]";
	const secure = url.protocol === "https:" || (url.protocol === "http:" && loopback);
	const base = { url: href, origin: url.origin };
	if (!secure) return { ...base, ok: false, code: "insecure" };
	if (typeof expectedOrigin === "string" && expectedOrigin.length > 0 && url.origin !== expectedOrigin) {
		return { ...base, ok: false, code: "origin" };
	}
	if (!target || target.namespaceURI !== "http://www.w3.org/1999/xhtml" || String(target.localName || "").toLowerCase() !== "input") {
		return { ...base, ok: false, code: target ? "password" : "missing" };
	}
	if (target.ownerDocument !== document) return { ...base, ok: false, code: "top-level" };
	if (String(target.type || "").toLowerCase() !== "password") return { ...base, ok: false, code: "password" };
	let disabled;
	try { disabled = target.matches(":disabled"); } catch { disabled = Boolean(target.disabled); }
	if (disabled || target.readOnly) return { ...base, ok: false, code: "editable" };
	const style = getComputedStyle(target);
	const rect = target.getBoundingClientRect();
	const visible = !target.hidden && target.isConnected === true && target.getClientRects().length > 0 &&
		rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" &&
		style.visibility !== "collapse" && Number(style.opacity) !== 0;
	if (!visible) return { ...base, ok: false, code: "visible" };
	return { ok: true, code: "ok", url: href, origin: url.origin };
}`;

const SELECTOR_VALIDATOR_SOURCE = `function (selector, expectedOrigin) {
	let target;
	try { target = document.querySelector(selector); } catch { return { ok: false, code: "selector" }; }
	return (${PAGE_VALIDATOR_SOURCE})(target, expectedOrigin);
}`;

function parseOptions(raw: unknown, call: string): Pick<SecretFillPlan, "source" | "name" | "field" | "reason"> {
	if (!isRecord(raw)) {
		throw new ToolError(`${call} expects an options object { name, field?, reason?, source? }`);
	}
	const unknown = Object.keys(raw).filter(key => !SECRET_OPTIONS.includes(key));
	if (unknown.length > 0) {
		throw new ToolError(
			`${call} has no option ${unknown.map(key => JSON.stringify(key)).join(", ")}; it takes name, field, reason, source`,
		);
	}
	const name = raw.name;
	if (typeof name !== "string" || name.trim().length === 0) {
		throw new ToolError(`${call} needs a non-empty "name" (the vault entry)`);
	}
	const source = raw.source === undefined ? DEFAULT_SECRET_SOURCE : raw.source;
	if (typeof source !== "string" || source.trim().length === 0) {
		throw new ToolError(`${call} "source" must be a non-empty string`);
	}
	for (const key of ["field", "reason"] as const) {
		const value = raw[key];
		if (value !== undefined && typeof value !== "string") {
			throw new ToolError(`${call} "${key}" must be a string`);
		}
	}
	return {
		source: source.trim(),
		name,
		...(typeof raw.field === "string" && raw.field.trim().length > 0 ? { field: raw.field.trim() } : {}),
		...(typeof raw.reason === "string" && raw.reason.length > 0 ? { reason: raw.reason } : {}),
	};
}

/**
 * Read a `tab.fillSecret(selector, options)` or `tab.id(n)/tab.ref(id).fillSecret(options)` chain into a
 * fill plan. Ordinary chains return `null`; a malformed fillSecret throws a fixed `ToolError`.
 */
export function planSecretFill(chain: readonly TabCallStep[]): SecretFillPlan | null {
	if (!chain.some(step => step.method === "fillSecret")) return null;
	const root = chain[0];
	const second = chain[1];
	if (chain.length === 1 && root?.method === "fillSecret") {
		const [rawSelector, rawOptions] = root.args;
		if (typeof rawSelector !== "string" || rawSelector.trim().length === 0) {
			throw new ToolError("tab.fillSecret() expects a non-empty CSS selector string first");
		}
		return {
			...parseOptions(rawOptions, "tab.fillSecret()"),
			target: { kind: "selector", selector: rawSelector },
		};
	}
	if (chain.length === 2 && (root?.method === "id" || root?.method === "ref") && second?.method === "fillSecret") {
		const handleArg = root.args[0];
		if (
			root.args.length !== 1 ||
			(root.method === "id" ? typeof handleArg !== "number" : typeof handleArg !== "string")
		) {
			throw new ToolError(
				`tab.${root.method}().fillSecret() needs a valid ${root.method === "id" ? "number" : "string"} handle`,
			);
		}
		return {
			...parseOptions(second.args[0], `tab.${root.method}().fillSecret()`),
			target: { kind: "handle", handle: root },
		};
	}
	throw new ToolError(
		"tab.fillSecret() is supported on the tab or on tab.id(n)/tab.ref(id) only; use tab.fill() or tab.run() for anything else",
	);
}

function preflightChain(plan: SecretFillPlan): readonly TabCallStep[] {
	if (plan.target.kind === "selector") {
		return [
			{
				method: "evaluate",
				args: [{ __omp_fn: SELECTOR_VALIDATOR_SOURCE }, plan.target.selector, null],
			},
		];
	}
	return [plan.target.handle, { method: "evaluate", args: [{ __omp_fn: PAGE_VALIDATOR_SOURCE }, null] }];
}

function fillCode(plan: SecretFillPlan, secret: string, expectedOrigin: string): string {
	const refused = `return { ${REFUSAL_SENTINEL}: check && typeof check.code === "string" ? check.code : "unknown" };`;
	if (plan.target.kind === "selector") {
		const selector = JSON.stringify(plan.target.selector);
		const origin = JSON.stringify(expectedOrigin);
		return [
			`const check = await tab.evaluate((${SELECTOR_VALIDATOR_SOURCE}), ${selector}, ${origin});`,
			`if (!check || check.ok !== true) { ${refused} }`,
			`return await tab.fill(${selector}, ${JSON.stringify(secret)});`,
		].join("\n");
	}
	const handle = plan.target.handle;
	const handleArgs = handle.args.map(value => JSON.stringify(value)).join(", ");
	return [
		`const element = await tab.${handle.method}(${handleArgs});`,
		`const check = await element.evaluate((${PAGE_VALIDATOR_SOURCE}), ${JSON.stringify(expectedOrigin)});`,
		`if (!check || check.ok !== true) { ${refused} }`,
		`return await element.fill(${JSON.stringify(secret)});`,
	].join("\n");
}

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	return (
		host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1" || host === "[::1]"
	);
}

function isSecurePageUrl(raw: string): boolean {
	try {
		const url = new URL(raw);
		if (url.protocol === "https:") return true;
		return url.protocol === "http:" && isLoopbackHost(url.hostname);
	} catch {
		return false;
	}
}

function refusalError(code: string | undefined): ToolError {
	const message = code !== undefined ? REFUSAL_MESSAGES[code] : undefined;
	return new ToolError(message ?? TARGET_REFUSAL);
}

/** Validate one pre- or post-approval in-page result; throws a fixed refusal on failure. */
export function expectSecretTarget(result: unknown): SecretTargetInfo {
	if (!isRecord(result)) throw new ToolError(TARGET_REFUSAL);
	if (result.ok !== true) {
		throw refusalError(typeof result.code === "string" ? result.code : undefined);
	}
	if (typeof result.url !== "string" || typeof result.origin !== "string" || !isSecurePageUrl(result.url)) {
		throw new ToolError(REFUSAL_MESSAGES.insecure);
	}
	let actualOrigin: string;
	try {
		actualOrigin = new URL(result.url).origin;
	} catch {
		throw new ToolError(REFUSAL_MESSAGES.url);
	}
	if (actualOrigin !== result.origin) throw new ToolError(TARGET_REFUSAL);
	return { url: result.url, origin: result.origin };
}

function secretFillRefusal(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	const code = value[REFUSAL_SENTINEL];
	return typeof code === "string" ? code : undefined;
}

function requestFor(plan: SecretFillPlan, tab: string, url: string): SecretSourceRequest {
	return {
		name: plan.name,
		...(plan.field !== undefined ? { field: plan.field } : {}),
		...(plan.reason !== undefined ? { reason: plan.reason } : {}),
		tab,
		url,
		...(plan.target.kind === "selector" ? { selector: plan.target.selector } : {}),
	};
}

/**
 * Run one `tab.fillSecret()` call:
 * 1. validate the target page and password field before asking a source (no approval prompt for an ineligible page);
 * 2. resolve the value through the registered source (approval wait time is not charged to the call budget);
 * 3. re-check the page origin and target in the page immediately before typing, then fill in the same run;
 * 4. scrub the value from returned displays/return values and from any error the fill raises.
 */
export async function runSecretFill<T extends SecretRunResult>(options: SecretFillRunOptions<T>): Promise<T> {
	const { session, tab, plan, timeoutMs, signal, onNotice, run } = options;
	const now = options.now ?? (() => performance.now());
	throwIfAborted(signal);
	const resolver = session.resolveSecret;
	if (!resolver || (session.hasSecretSource !== undefined && !session.hasSecretSource(plan.source))) {
		throw new ToolError(
			`No secret source "${plan.source}" is registered — install and enable the ai-vault extension (it registers "${DEFAULT_SECRET_SOURCE}")`,
		);
	}
	const preflightStarted = now();
	const preflight = await run({ callChain: preflightChain(plan), timeoutMs, ...(onNotice ? { onNotice } : {}) });
	const spentMs = Math.max(0, now() - preflightStarted);
	const before = expectSecretTarget(preflight.returnValue);
	let secret: string | undefined;
	try {
		secret = await resolver(plan.source, requestFor(plan, tab, before.url), signal);
	} catch {
		throwIfAborted(signal);
		throw new ToolError(`Secret source "${plan.source}" failed to provide "${plan.name}".`);
	}
	throwIfAborted(signal);
	if (typeof secret !== "string" || secret.length === 0) {
		throw new ToolError(
			`Secret source "${plan.source}" returned no value for "${plan.name}"${plan.field ? ` (field "${plan.field}")` : ""}`,
		);
	}
	const value = secret;
	const noticed = onNotice ? (text: string) => onNotice(scrubSecretFromValue(text, value)) : undefined;
	const remainingMs = Math.max(1, timeoutMs - spentMs);
	let result: T;
	try {
		result = await run({
			code: fillCode(plan, value, before.origin),
			timeoutMs: remainingMs,
			...(noticed ? { onNotice: noticed } : {}),
		});
	} catch (error) {
		throwIfAborted(signal);
		throw scrubSecretFromError(error, value);
	}
	const refusal = secretFillRefusal(result.returnValue);
	if (refusal !== undefined) throw refusalError(refusal);
	return {
		...result,
		displays: scrubSecretFromValue(result.displays, value) as T["displays"],
		returnValue: scrubSecretFromValue(result.returnValue, value) as T["returnValue"],
	};
}

/** Replace every occurrence of `secret` in strings nested in `value` (fill returns a warning string). */
export function scrubSecretFromValue<T>(value: T, secret: string): T {
	if (!secret) return value;
	if (typeof value === "string") {
		return (value.includes(secret) ? value.split(secret).join("[secret]") : value) as T;
	}
	if (Array.isArray(value)) return value.map(item => scrubSecretFromValue(item, secret)) as T;
	if (value !== null && typeof value === "object") {
		let changed = false;
		const copy: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const clean = scrubSecretFromValue(item, secret);
			if (clean !== item) changed = true;
			copy[key] = clean;
		}
		if (!changed) return value;
		return Object.assign(Object.create(Object.getPrototypeOf(value)), copy) as T;
	}
	return value;
}

/** Replace every occurrence of `secret` in an error's message and stack, keeping the error's class. */
export function scrubSecretFromError(error: unknown, secret: string): unknown {
	if (!secret || !(error instanceof Error)) return error;
	if (!error.message.includes(secret) && !error.stack?.includes(secret)) return error;
	const redact = (text: string) => text.split(secret).join("[secret]");
	const message = redact(error.message);
	const stack = error.stack ? redact(error.stack) : undefined;
	if (error instanceof ToolError) {
		const clean = new ToolError(message, error.context);
		if (stack) clean.stack = stack;
		return clean;
	}
	const clean = new Error(message, { cause: error.cause });
	clean.name = error.name;
	if (stack) clean.stack = stack;
	return clean;
}
