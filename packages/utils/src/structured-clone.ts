import { isStackOverflow } from "./nested-walk";
import { isJsonRecord } from "./type-guards";

/**
 * `structuredClone(value)`, also for a value nested deeper than its recursion
 * allows: Bun's `structuredClone` throws `Maximum call stack size exceeded`
 * near 40,000 levels, and sooner on a deep call stack or a worker thread.
 * Every value `structuredClone` copies is copied by it. On that stack overflow
 * ({@link isStackOverflow}) the value is copied again on a stack of the copy's
 * own ({@link structuredCloneIteratively}), which copies its arrays and plain
 * objects itself: among them a shared object stays shared and a cycle stays a
 * cycle, and a function throws its `DataCloneError`. It hands every other
 * object (a `Map`, `Set`, `Date`, typed array or class instance) to a
 * `structuredClone` call of its own, which keeps its type, with two limits:
 * - Each of those calls copies apart from the rest: an object both inside one
 *   (a `Map` key or value, a `Set` member, a class instance's field) and
 *   elsewhere in the value becomes two copies, and two typed arrays over one
 *   buffer get a buffer each.
 * - A branch inside one nested past that call's reach, or a cycle through one
 *   back into the deep part, still throws `Maximum call stack size exceeded`.
 *
 * Only data parsed from JSON nests that deep (a tool call's arguments, a
 * session entry read from a transcript line), and it holds none of those
 * objects. The getters ahead of the overflow run twice on that path. Any other
 * error is its own, a `RangeError` a getter throws included. That failed
 * attempt costs tens of milliseconds, and a shallow value pays no depth check.
 */
export function structuredCloneDeep<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch (error) {
		if (!isStackOverflow(error)) throw error;
		return structuredCloneIteratively(value) as T;
	}
}

/** An array or record {@link structuredCloneIteratively} made, and the source it copies the keys of into it. */
type UnfilledCopy = readonly [source: object, copy: Record<string, unknown>];

/**
 * `structuredClone(value)` without recursion. It copies each array, and each
 * object whose prototype is `Object.prototype` or `null`, itself, as
 * `structuredClone` copies them: an array keeps its length, its holes and its
 * other own enumerable keys, an object becomes a plain object with its own
 * enumerable string keys, and each value is read once (a getter's included).
 * Any other value is copied by `structuredClone` itself, so a `Map`, `Set`,
 * `Date`, `RegExp`, typed array or `ArrayBuffer` keeps its type, a class
 * instance becomes a plain object, and a function or symbol throws its
 * `DataCloneError`. An object met twice is copied once, so a shared object
 * stays shared and a cycle stays a cycle. Each of those `structuredClone`
 * calls copies apart from the rest: an object both inside one and elsewhere
 * (a buffer two typed arrays view, say) is copied twice, and a value nested
 * past its reach inside one still overflows.
 */
function structuredCloneIteratively(root: unknown): unknown {
	const copies = new Map<object, unknown>();
	const unfilled: UnfilledCopy[] = [];
	const copyOf = (value: unknown): unknown => {
		if (typeof value !== "object" || value === null) {
			return typeof value === "function" || typeof value === "symbol" ? structuredClone(value) : value;
		}
		if (copies.has(value)) return copies.get(value);
		let copy: unknown;
		if (Array.isArray(value)) {
			const array: unknown[] = [];
			array.length = value.length;
			unfilled.push([value, array as unknown as Record<string, unknown>]);
			copy = array;
		} else if (isJsonRecord(value)) {
			const record: Record<string, unknown> = {};
			unfilled.push([value, record]);
			copy = record;
		} else {
			copy = structuredClone(value);
		}
		copies.set(value, copy);
		return copy;
	};
	const copy = copyOf(root);
	for (let next = unfilled.pop(); next !== undefined; next = unfilled.pop()) {
		const [source, target] = next;
		for (const key of Object.keys(source)) {
			const item = copyOf((source as Record<string, unknown>)[key]);
			// Assigning `__proto__` would swap the copy's prototype instead of creating the own key.
			if (key === "__proto__") {
				Object.defineProperty(target, key, { value: item, enumerable: true, writable: true, configurable: true });
			} else {
				target[key] = item;
			}
		}
	}
	return copy;
}
