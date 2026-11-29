import { ContainerPairPath, isNonNullObject, type NestedWalk, runNested } from "@oh-my-pi/pi-utils";
import type { JsonObject } from "./types";
import { isJsonObject } from "./types";

/**
 * Whether two JSON values are equal (`const`, `enum` and `uniqueItems` compare
 * a tool call's arguments by it): primitives as `Object.is` compares them,
 * arrays of one length element by element, and objects with as many
 * `for...in` keys, each of the left's a key of the right holding an equal
 * value; an array never equals an object. A value JSON does not hold compares
 * by those rules too: two `Date`s are equal (neither has a key), a key holding
 * `undefined` is a key, a symbol key is none, and `[1]` differs from
 * `[1, undefined]`. It walks on its own stack ({@link runNested}), so it
 * compares values as deep as `JSON.parse` reads, where a recursive comparison
 * ran out of stack. A pair of objects met again inside itself, a cycle, which
 * JSON cannot hold, is answered as {@link ContainerPairPath} answers it.
 */
export function areJsonValuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	return (
		isNonNullObject(left) && isNonNullObject(right) && runNested(equalObjects(left, right, new ContainerPairPath()))
	);
}

/** {@link areJsonValuesEqual} of two objects that are not the same, a pair `path` is inside of; each pair of objects they hold is a nested step. */
function* equalObjects(left: object, right: object, path: ContainerPairPath): NestedWalk<boolean> {
	const isArray = Array.isArray(left);
	if (isArray !== Array.isArray(right)) return false;
	if (isArray && (left as readonly unknown[]).length !== (right as readonly unknown[]).length) return false;
	const metAgain = path.enter(left, right);
	if (metAgain !== undefined) return metAgain;
	if (isArray) {
		const a = left as readonly unknown[];
		const b = right as readonly unknown[];
		for (let index = 0; index < a.length; index++) {
			const x = a[index];
			const y = b[index];
			if (Object.is(x, y)) continue;
			if (!isNonNullObject(x) || !isNonNullObject(y) || !(yield equalObjects(x, y, path))) return false;
		}
	} else {
		const a = left as JsonObject;
		const b = right as JsonObject;
		let rightKeys = 0;
		for (const _ in b) rightKeys++;
		let leftKeys = 0;
		for (const key in a) {
			leftKeys++;
			if (!hasKey(b, key)) return false;
			const x = a[key];
			const y = b[key];
			if (Object.is(x, y)) continue;
			if (!isNonNullObject(x) || !isNonNullObject(y) || !(yield equalObjects(x, y, path))) return false;
		}
		if (leftKeys !== rightKeys) return false;
	}
	path.leave(left, right);
	return true;
}

/**
 * Whether `key`, a `for...in` key of the other object, is a key of `object` as
 * {@link areJsonValuesEqual} reads keys (`in`). `in` also finds
 * `Object.prototype`'s `__proto__` accessor, through which an object without a
 * `__proto__` key reads its prototype, so `{"__proto__":{}}` (`JSON.parse`
 * makes the key its own) equalled every plain object with one key: there
 * `__proto__` is a key only where the property found first is enumerable, as
 * `for...in` finds keys.
 */
function hasKey(object: object, key: string): boolean {
	if (key !== "__proto__") return key in object;
	for (let holder: object | null = object; holder !== null; holder = Object.getPrototypeOf(holder)) {
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (descriptor !== undefined) return descriptor.enumerable === true;
	}
	return false;
}

export function mergeCompatibleEnumSchemas(existing: unknown, incoming: unknown): JsonObject | null {
	if (!isJsonObject(existing) || !isJsonObject(incoming)) {
		return null;
	}
	const existingEnum = Array.isArray(existing.enum) ? existing.enum : null;
	const incomingEnum = Array.isArray(incoming.enum) ? incoming.enum : null;
	if (!existingEnum || !incomingEnum) {
		return null;
	}
	if (!areJsonValuesEqual(existing.type, incoming.type)) {
		return null;
	}
	let existingNonEnumCount = 0;
	for (const key in existing) {
		if (key !== "enum") existingNonEnumCount++;
	}
	let incomingNonEnumCount = 0;
	for (const key in incoming) {
		if (key !== "enum") incomingNonEnumCount++;
	}
	if (existingNonEnumCount !== incomingNonEnumCount) {
		return null;
	}
	for (const key in existing) {
		if (key === "enum") continue;
		if (!(key in incoming) || !areJsonValuesEqual(existing[key], incoming[key])) {
			return null;
		}
	}

	const mergedEnum = [...existingEnum];
	for (const enumValue of incomingEnum) {
		if (!mergedEnum.some(existingValue => areJsonValuesEqual(existingValue, enumValue))) {
			mergedEnum.push(enumValue);
		}
	}
	return {
		...existing,
		enum: mergedEnum,
	};
}

function getAnyOfVariants(schema: unknown): unknown[] {
	if (isJsonObject(schema) && Array.isArray(schema.anyOf)) {
		return schema.anyOf;
	}
	return [schema];
}

export function mergePropertySchemas(existing: unknown, incoming: unknown): unknown {
	if (areJsonValuesEqual(existing, incoming)) {
		return existing;
	}
	const mergedEnumSchema = mergeCompatibleEnumSchemas(existing, incoming);
	if (mergedEnumSchema !== null) {
		return mergedEnumSchema;
	}

	const mergedAnyOf = [...getAnyOfVariants(existing)];
	for (const variant of getAnyOfVariants(incoming)) {
		if (!mergedAnyOf.some(existingVariant => areJsonValuesEqual(existingVariant, variant))) {
			mergedAnyOf.push(variant);
		}
	}
	return mergedAnyOf.length === 1 ? mergedAnyOf[0] : { anyOf: mergedAnyOf };
}
