/**
 * Tool details that cannot change once published, such as the records of a live
 * shell trace: each update carries every earlier record again. The secret
 * boundary scans a clean sealed record once per registry state instead of once per update.
 */

import { isRecord } from "@oh-my-pi/pi-utils";

/** Slot holding what the secret boundary learned about a sealed record. */
export const kSeal = Symbol("sealedDetail");

/** A detail object that {@link sealDetail} may have sealed. */
export interface SealableDetail {
	readonly [kSeal]?: {
		/** The obfuscator `projectionKey` the record last scanned clean under. */
		cleanUnder?: object;
	};
}

function freezeDeep(value: unknown): void {
	if (Array.isArray(value)) for (const item of value) freezeDeep(item);
	else if (isRecord(value)) for (const key in value) freezeDeep(value[key]);
	else return;
	Object.freeze(value);
}

/** Freeze parsed JSON for good, so a clean secret scan of it stays valid. Not for data with accessors. */
export function sealDetail(record: object): void {
	const { [kSeal]: seal }: SealableDetail = record;
	if (seal) return;
	// Not enumerable: a spread copy can hold other data and must not inherit the seal.
	Object.defineProperty(record, kSeal, { value: {} });
	freezeDeep(record);
}
