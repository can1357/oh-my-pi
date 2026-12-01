import { ArchiveError } from "../error";

/**
 * Growable decoder output that refuses to pass `limit` bytes, so a decompression bomb fails with an
 * `ArchiveError` naming `format` instead of exhausting memory.
 */
export class BoundedOutput {
	readonly #limit: number;
	readonly #format: string;
	#bytes: Uint8Array;
	#length = 0;

	constructor(limit: number, inputSize: number, format: string) {
		this.#limit = limit;
		this.#format = format;
		this.#bytes = new Uint8Array(Math.min(limit, Math.max(64, Math.min(inputSize * 2, 64 * 1024))));
	}

	push(byte: number): void {
		this.#ensure(1);
		this.#bytes[this.#length++] = byte;
	}

	pushRepeated(byte: number, count: number): void {
		this.#ensure(count);
		this.#bytes.fill(byte, this.#length, this.#length + count);
		this.#length += count;
	}

	/** Appends the first `length` bytes of `stack` in reverse order (LZW emits string suffixes first). */
	appendReversed(stack: Uint8Array, length: number): void {
		this.#ensure(length);
		for (let index = length - 1; index >= 0; index--) {
			this.#bytes[this.#length++] = stack[index]!;
		}
	}

	finish(): Uint8Array {
		return this.#bytes.slice(0, this.#length);
	}

	#ensure(additional: number): void {
		const needed = this.#length + additional;
		if (!Number.isSafeInteger(needed) || needed > this.#limit) {
			throw new ArchiveError(`${this.#format} output exceeds the ${this.#limit}-byte limit`);
		}
		if (needed <= this.#bytes.byteLength) {
			return;
		}
		let capacity = Math.max(needed, Math.min(this.#limit, Math.max(64, this.#bytes.byteLength * 2)));
		if (capacity > this.#limit) {
			capacity = this.#limit;
		}
		const grown = new Uint8Array(capacity);
		grown.set(this.#bytes.subarray(0, this.#length));
		this.#bytes = grown;
	}
}
