import { types } from "node:util";
import { ToolError } from "../tool-errors";
import type { ReadableExtractOptions, ReadableFormat } from "./readable";
import type { Observation } from "./tab-protocol";

export interface ObserveOptions {
	includeAll?: boolean;
	viewportOnly?: boolean;
	selector?: string;
	compact?: boolean;
	filter?: string | RegExp;
}

/** Filter the finished observation, after paths and the id registry have been assigned. */
export function filterObservation(observation: Observation, filter?: string | RegExp): Observation {
	if (filter === undefined) return observation;
	const total = observation.elements.length;
	if (typeof filter === "string") {
		const match = filter.toLowerCase();
		observation.elements = observation.elements.filter(
			({ role, name, path, value }) =>
				role.toLowerCase().includes(match) ||
				(name?.toLowerCase().includes(match) ?? false) ||
				(path?.toLowerCase().includes(match) ?? false) ||
				(value !== undefined && String(value).toLowerCase().includes(match)),
		);
		observation.filter = { label: JSON.stringify(filter), total };
	} else {
		if (!types.isRegExp(filter)) throw new ToolError("tab.observe() filter must be a string or RegExp");
		// Treat each entry independently without modifying the caller's regexp, even for g/y.
		const match = new RegExp(filter);
		observation.elements = observation.elements.filter(({ role, name, path }) => {
			match.lastIndex = 0;
			return match.test(`${role} ${name} ${path ?? ""}`);
		});
		observation.filter = { label: String(match), total };
	}
	return observation;
}

/** `tab.press(key, {selector})`; a `press(selector, key)` call (a string second argument) means the same. */
export function pressArgs<S>(
	key: string,
	options?: { selector?: S } | string,
): { key: string; opts?: { selector?: S } } {
	if (typeof options === "string") return { key: options, opts: { selector: key as S } };
	return { key, opts: options };
}

/**
 * An element lookup that can be used before it settles: every method call waits for the handle, then calls it, so
 * `tab.id(n).click()` works inside `tab.run` the way it does in the cell, and `(await tab.id(n)).click()` still does.
 *
 * It is a thenable, not a `Promise`: `bindRunFacade` collapses a native promise to its settled value, which would
 * strip the element methods from the `tab` a run receives.
 */
export type PendingElement<T extends object> = Pick<Promise<T>, "then" | "catch" | "finally"> & {
	[K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

/** Wrap a pending element lookup as a {@link PendingElement}. */
export function pendingElement<T extends object>(pending: Promise<T>): PendingElement<T> {
	// A rejection surfaces where the caller awaits a method or the lookup; an unused lookup must not crash the run.
	pending.catch(() => undefined);
	const settlement: Record<PropertyKey, unknown> = {
		// oxlint-disable-next-line unicorn/no-thenable -- the lookup is awaitable by design: `await tab.id(n)` resolves the handle.
		then: pending.then.bind(pending),
		catch: pending.catch.bind(pending),
		finally: pending.finally.bind(pending),
	};
	return new Proxy(settlement, {
		get(target, property) {
			if (typeof property === "symbol" || Object.hasOwn(target, property)) return target[property];
			return async (...args: unknown[]) => {
				const handle = (await pending) as Record<string, unknown>;
				const method = handle[property];
				if (typeof method !== "function") throw new ToolError(`element.${property} is not a function`);
				return await method.apply(handle, args);
			};
		},
	}) as PendingElement<T>;
}

/** Whether `value` is a plain options object (`{…}` or a Python kwargs dict), not a selector or handle. */
function isPlainOptions(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Split the arguments of a helper whose selector is optional (`ariaSnapshot(selector?, opts?)`): a plain object in
 * the selector position is the options, as Python keyword arguments and `ariaSnapshot({compact: true})` pass it.
 */
export function optionalSelectorArgs<O extends object>(
	selector: unknown,
	opts: O | undefined,
): { selector: unknown; opts: O | undefined } {
	if (opts === undefined && isPlainOptions(selector)) return { selector: undefined, opts: selector as O };
	// A null selector (Python `ariaSnapshot(None, interactive=True)`) is an omitted one.
	return { selector: selector ?? undefined, opts };
}

/** `tab.extract` options; `format` names the format when no positional one is given. */
export interface ExtractOptions extends ReadableExtractOptions {
	format?: ReadableFormat;
}

/**
 * Split the arguments of `tab.extract(format?, opts?)` the way {@link optionalSelectorArgs} splits a selector: a plain
 * object alone is the options, as Python keyword arguments pass it. A positional format wins over the options'
 * `format`; a format other than `"markdown"` (the default) or `"text"` is refused.
 */
export function extractArgs(
	formatArg: unknown,
	optsArg: ExtractOptions | undefined,
): { format: ReadableFormat; opts: ReadableExtractOptions } {
	const { selector, opts } = optionalSelectorArgs(formatArg, optsArg);
	const { format: optionsFormat, ...readable } = opts ?? {};
	const format = selector ?? optionsFormat ?? "markdown";
	if (format !== "markdown" && format !== "text") {
		const got = typeof format === "string" ? JSON.stringify(format) : typeof format;
		throw new ToolError(
			`tab.extract() format must be "markdown" or "text", got ${got}; selector, outline and filter are options: extract(format?, {selector?, outline?, filter?})`,
		);
	}
	return { format, opts: readable };
}

/** The delta keys `scroll({…})`/`wheel({…})` reads; an object with none of them names no scroll. */
const SCROLL_DELTA_KEYS = ["deltaX", "deltaY", "x", "y"] as const;

/** How far each direction of the `{direction, amount}` shape scrolls, as the `(dx, dy)` pair that does it. */
const SCROLL_DIRECTIONS: Record<string, (amount: number) => [number, number]> = {
	down: amount => [0, amount],
	up: amount => [0, -amount],
	right: amount => [amount, 0],
	left: amount => [-amount, 0],
};

/**
 * The call that does what a `{direction, amount}` object meant (`tab.scroll(0, 600)`), for the error of a scroll
 * object that names no delta; empty when the object is some other shape.
 */
function scrollCallHint(label: string, options: Record<string, unknown>): string {
	const key = typeof options.direction === "string" ? options.direction.toLowerCase() : undefined;
	const direction = key !== undefined && Object.hasOwn(SCROLL_DIRECTIONS, key) ? SCROLL_DIRECTIONS[key] : undefined;
	const amount = options.amount;
	if (!direction || typeof amount !== "number" || !Number.isFinite(amount)) return "";
	const [dx, dy] = direction(amount);
	return ` Did you mean ${label.replace(/\(\)$/, "")}(${dx}, ${dy})?`;
}

/**
 * The wheel deltas of `scroll(dx, dy)`/`wheel(dx, dy)` as numbers. An object first argument (`scroll({y: 500})`,
 * `{deltaX, deltaY}`) gives its deltas; one that names no delta (`scroll({direction: "down", amount: 600})`) is a
 * misuse that would otherwise scroll nothing, so it is rejected with the signature and the call it meant.
 */
export function scrollDeltas(label: string, deltaX: unknown, deltaY: unknown): { deltaX: number; deltaY: number } {
	if (isPlainOptions(deltaX)) {
		if (!SCROLL_DELTA_KEYS.some(key => deltaX[key] !== undefined)) {
			throw new ToolError(
				`${label} takes pixel deltas as numbers: (dx, dy) or ({x, y}); got ${JSON.stringify(deltaX)}.${scrollCallHint(label, deltaX)}`,
			);
		}
		const x = deltaX.deltaX ?? deltaX.x ?? 0;
		const y = deltaX.deltaY ?? deltaX.y ?? 0;
		return scrollDeltas(label, x, y);
	}
	const x = deltaX ?? 0;
	const y = deltaY ?? 0;
	if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
		throw new ToolError(
			`${label} takes pixel deltas as numbers: (dx, dy) or ({x, y}); got (${String(deltaX)}, ${String(deltaY)})`,
		);
	}
	return { deltaX: x, deltaY: y };
}

/** `tab.scroll(dx, dy, opts?)` and `tab.scroll({x, y}, opts?)` as deltas and options; the object form takes its options second. */
export function scrollArgs(
	dxArg: unknown,
	dyArg: unknown,
	scrollOpts: { selector?: string } | undefined,
): { dx: number; dy: number; opts: { selector?: string } | undefined } {
	const objectForm = typeof dxArg === "object" && dxArg !== null;
	const { deltaX: dx, deltaY: dy } = scrollDeltas("tab.scroll()", dxArg, objectForm ? undefined : dyArg);
	const opts = objectForm ? (dyArg as { selector?: string } | undefined) : scrollOpts;
	return { dx, dy, opts };
}
