import { isRecord } from "@oh-my-pi/pi-utils";
import type { SecretSourceRequest } from "../../extensibility/extensions/types";
import type { ToolSession } from "../registry";
import { throwIfAborted, ToolError } from "../tool-errors";
import type { TabCallStep } from "./tab-call";

/** The source the ai-vault extension registers with `registerSecretSource`. */
export const DEFAULT_SECRET_SOURCE = "ai-vault";

const SECRET_OPTIONS: readonly string[] = ["source", "name", "field", "reason"];

export interface ResolvedSecretCall {
	/** The chain to run: `fillSecret` rewritten to `fill` with the resolved value. */
	chain: readonly TabCallStep[];
	/** The resolved value, kept by the host only to scrub it from any error the fill raises. */
	secret?: string;
}

interface SecretOptions {
	source: string;
	name: string;
	field?: string;
	reason?: string;
}

function parseOptions(raw: unknown, call: string): SecretOptions {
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
 * Rewrite a `tab.fillSecret(selector, options)` or `tab.id(n)/tab.ref(id).fillSecret(options)` call chain
 * into the plain `fill` the tab worker/in-process runner already understands. The value is resolved by
 * the session's extension-registered secret source on the host, so it never enters the eval cell, the
 * tool parameters, or the result. Any other chain is returned unchanged.
 */
export async function resolveSecretCall(
	session: ToolSession,
	tab: string,
	chain: readonly TabCallStep[],
	url: string | undefined,
	signal?: AbortSignal,
): Promise<ResolvedSecretCall> {
	let selector: string | undefined;
	let optionsRaw: unknown;
	let handle: TabCallStep | undefined;
	let call: string;
	const root = chain[0];
	const second = chain[1];
	if (chain.length === 1 && root?.method === "fillSecret") {
		call = "tab.fillSecret()";
		const [rawSelector, rawOptions] = root.args;
		if (typeof rawSelector !== "string" || rawSelector.trim().length === 0) {
			throw new ToolError("tab.fillSecret() expects a non-empty selector string first");
		}
		selector = rawSelector;
		optionsRaw = rawOptions;
	} else if (
		chain.length === 2 &&
		(root?.method === "id" || root?.method === "ref") &&
		second?.method === "fillSecret"
	) {
		call = `tab.${root.method}().fillSecret()`;
		handle = root;
		optionsRaw = second.args[0];
	} else if (chain.some(step => step.method === "fillSecret")) {
		throw new ToolError(
			"tab.fillSecret() is supported on the tab or on tab.id(n)/tab.ref(id) only; use tab.fill() or tab.run() for anything else",
		);
	} else {
		return { chain };
	}

	const options = parseOptions(optionsRaw, call);
	const request: SecretSourceRequest = {
		name: options.name,
		...(options.field !== undefined ? { field: options.field } : {}),
		...(options.reason !== undefined ? { reason: options.reason } : {}),
		tab,
		...(url !== undefined ? { url } : {}),
		...(selector !== undefined ? { selector } : {}),
	};
	const resolver = session.resolveSecret;
	if (!resolver) {
		throw new ToolError(
			`No secret source "${options.source}" is available — install and enable the ai-vault extension (it registers "${DEFAULT_SECRET_SOURCE}")`,
		);
	}
	let secret: string | undefined;
	try {
		secret = await resolver(options.source, request, signal);
	} catch (error) {
		throwIfAborted(signal);
		const detail = error instanceof Error ? error.message : String(error);
		throw new ToolError(`Secret source "${options.source}" failed for "${options.name}": ${detail}`);
	}
	throwIfAborted(signal);
	if (typeof secret !== "string" || secret.length === 0) {
		throw new ToolError(
			`Secret source "${options.source}" returned no value for "${options.name}"${options.field ? ` (field "${options.field}")` : ""}`,
		);
	}
	const fill: TabCallStep = handle ? { method: "fill", args: [secret] } : { method: "fill", args: [selector, secret] };
	return { chain: handle ? [handle, fill] : [fill], secret };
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
