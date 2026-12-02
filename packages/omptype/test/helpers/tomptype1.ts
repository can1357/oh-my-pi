import { expect } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

/** Asserts `T.allows` accepts every `accepted` value and rejects every `rejected` one, reporting offenders. */
export function expectAllows(T: { allows(data: unknown): boolean }, accepted: unknown[], rejected: unknown[] = []) {
	expect(accepted.filter(data => !T.allows(data))).toEqual([]);
	expect(rejected.filter(data => T.allows(data))).toEqual([]);
}

/** Runs `T` on `input`, mapping validation failures to `{ error: message }` so outputs and errors share one table. */
export function outcome(T: (data: unknown) => unknown, input: unknown): unknown {
	const out = T(input);
	return out instanceof type.errors ? { error: String(out) } : out;
}

/** Expected `outcome` of a failed validation. */
export const err = (error: string) => ({ error });

/** Asserts the string definition `def` maps `input` to `expected` (an output or `err(message)`). */
export function expectOutcome(def: string, input: unknown, expected: unknown) {
	expect(outcome(type.raw(def) as (data: unknown) => unknown, input)).toEqual(expected);
}
