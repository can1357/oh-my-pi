import { ToolError } from "./tool-errors";

const NON_SERIALIZABLE_RUN_ARGUMENT = "Run argument is not JSON-serializable; pass plain data";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function hasSoleOwnKey(value: Record<string, unknown>, key: string): boolean {
	const keys = Reflect.ownKeys(value);
	return keys.length === 1 && keys[0] === key;
}

/** Whether `value` contains any nested `{ __omp_fn }` serialized function marker. */
export function containsFnMarker(value: unknown, seen = new Set<object>()): boolean {
	if (value === null || typeof value !== "object") return false;
	if (seen.has(value)) return false;
	if (isPlainObject(value) && hasSoleOwnKey(value, "__omp_fn") && typeof value.__omp_fn === "string") {
		return true;
	}
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.some(item => containsFnMarker(item, seen));
		if (isPlainObject(value)) return Object.values(value).some(item => containsFnMarker(item, seen));
		return false;
	} finally {
		seen.delete(value);
	}
}

function toJson(value: unknown): string {
	let rendered: string | undefined;
	try {
		rendered = JSON.stringify(value);
	} catch {
		throw new ToolError(NON_SERIALIZABLE_RUN_ARGUMENT);
	}
	if (rendered === undefined) throw new ToolError(NON_SERIALIZABLE_RUN_ARGUMENT);
	return rendered;
}

/** Compile a serialized JavaScript function expression into a callable value without touching `globalThis`. */
export function compileRunFunction(source: string): unknown {
	// Trailing newline ensures a single-line comment at the end of `source` does not swallow `)`.
	// oxlint-disable-next-line no-new-func -- materializes a serialized function expression from the eval bridge
	return new Function(`return (${source}\n);`)();
}

/** How {@link foldRunArg} maps each kind of run argument; `hole` is an `undefined` array item (members are dropped). */
interface RunArgFold<T> {
	undefined: T;
	hole: T;
	/** `{__omp_fn: source}` and `{__omp_re: {source, flags?}}` markers. */
	fn(source: string): T;
	re(source: string, flags: string): T;
	array(items: T[]): T;
	object(members: [key: string, value: T][]): T;
	leaf(value: unknown): T;
}

/** Markers nest inside options (`requests({filter: /x/})`), so containers fold member by member. */
function foldRunArg<T>(value: unknown, fold: RunArgFold<T>, seen: Set<object>): T {
	if (value === undefined) return fold.undefined;
	const isObject = isPlainObject(value);
	if (isObject) {
		const keys = Reflect.ownKeys(value);
		if (keys.length === 1 && keys[0] === "__omp_fn" && typeof value.__omp_fn === "string")
			return fold.fn(value.__omp_fn);
		if (keys.length === 1 && keys[0] === "__omp_re") {
			const re = value.__omp_re;
			if (
				isPlainObject(re) &&
				typeof re.source === "string" &&
				(re.flags === undefined || typeof re.flags === "string")
			)
				return fold.re(re.source, re.flags ?? "");
		}
	}
	if (!isObject && !Array.isArray(value)) return fold.leaf(value);
	if (seen.has(value)) throw new ToolError(NON_SERIALIZABLE_RUN_ARGUMENT);
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return fold.array(value.map(item => (item === undefined ? fold.hole : foldRunArg(item, fold, seen))));
		}
		const members: [string, T][] = [];
		for (const key in value) {
			const item = value[key];
			if (item !== undefined) members.push([key, foldRunArg(item, fold, seen)]);
		}
		return fold.object(members);
	} finally {
		seen.delete(value);
	}
}

const MATERIALIZE: RunArgFold<unknown> = {
	undefined: undefined,
	hole: null,
	fn: compileRunFunction,
	re: (source, flags) => new RegExp(source, flags),
	array: items => items,
	object: members => {
		const out: Record<string, unknown> = {};
		// Plain assignment to `__proto__` would set the prototype instead of an own member.
		for (const [key, value] of members) {
			Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
		}
		return out;
	},
	leaf: value => {
		if (value === null || typeof value === "string" || typeof value === "boolean") return value;
		if (typeof value === "number") {
			if (!Number.isFinite(value)) return null;
			return Object.is(value, -0) ? 0 : value;
		}
		return JSON.parse(toJson(value));
	},
};

const RENDER: RunArgFold<string> = {
	undefined: "undefined",
	hole: "null",
	fn: source => `(${source})`,
	re: (source, flags) => `new RegExp(${JSON.stringify(source)}, ${JSON.stringify(flags)})`,
	array: items => `[${items.join(",")}]`,
	// A quoted `"__proto__"` key in a literal sets the prototype; a computed one is an own property.
	object: members =>
		`{${members.map(([key, value]) => `${key === "__proto__" ? `["__proto__"]` : JSON.stringify(key)}:${value}`).join(",")}}`,
	leaf: toJson,
};

/** Materialize one host value for direct execution, matching {@link renderRunArg} without source evaluation. */
export function materializeRunArg(value: unknown): unknown {
	return foldRunArg(value, MATERIALIZE, new Set());
}

/** Renders one host value as a JavaScript argument for an evaluated run. */
export function renderRunArg(value: unknown): string {
	return foldRunArg(value, RENDER, new Set());
}

/** Renders a helper call chain (`id(5).click()`) with arguments as JavaScript literals. */
export function renderCallChain(chain: readonly CallStep[]): string {
	return renderStatusCallChain(chain, () => undefined);
}

/** One step of a helper call chain: `id(5)` in `id(5).click()`. */
export interface CallStep {
	method: string;
	args: readonly unknown[];
}

/**
 * {@link renderCallChain} for a status line (kept in the session file, shown in the terminal), with
 * entered text (often a credential) shown as `<hidden>`. `textStart` gives the index of the first
 * argument carrying entered text (later ones too: Python passes keywords as a trailing object), or
 * `undefined` for a step that enters none.
 */
export function renderStatusCallChain(
	chain: readonly CallStep[],
	textStart: (step: CallStep, index: number) => number | undefined,
): string {
	return chain
		.map((step, index) => {
			const start = textStart(step, index);
			const args = step.args.map((arg, position) =>
				start !== undefined && position >= start ? "<hidden>" : renderRunArg(arg),
			);
			return `${step.method}(${args.join(", ")})`;
		})
		.join(".");
}

/** Renders a function invocation with the requested run scope and positional arguments. */
export function renderFunctionRun(fnSource: string, scopeNames: readonly string[], args: readonly unknown[]): string {
	const renderedArgs = args.map(value => `, ${renderRunArg(value)}`).join("");
	return `return await (${fnSource})({ ${scopeNames.join(", ")} }${renderedArgs});`;
}
