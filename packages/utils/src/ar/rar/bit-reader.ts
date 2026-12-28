import { ArchiveError } from "../error";

/**
 * MSB-first bit reader over a padded copy of a compressed RAR payload, shared by the RAR4 and RAR5
 * decoders, which differ only in how much padding follows the data and how errors are labelled.
 */
export class RarBits {
	readonly bytes: Uint8Array;
	/** Offset of the first padding byte; reading at or past it means the payload was truncated. */
	readonly end: number;
	pos = 0;
	bit = 0;
	readonly #format: "RAR4" | "RAR5";

	constructor(packed: Uint8Array, padding: number, paddingByte: number, format: "RAR4" | "RAR5") {
		this.bytes = new Uint8Array(packed.byteLength + padding);
		this.bytes.set(packed);
		if (paddingByte !== 0) this.bytes.fill(paddingByte, packed.byteLength);
		this.end = packed.byteLength;
		this.#format = format;
	}

	read(count: number): number {
		if (count === 0) return 0;
		if (count < 0 || count > 31) this.#fail("invalid bit count");
		let value = 0;
		for (let left = count; left > 0;) {
			if (this.pos >= this.end) this.#fail("truncated compressed data");
			const take = Math.min(left, 8 - this.bit);
			value = value * 2 ** take + ((this.bytes[this.pos]! >>> (8 - this.bit - take)) & (2 ** take - 1));
			this.bit += take;
			left -= take;
			if (this.bit === 8) {
				this.bit = 0;
				this.pos++;
			}
		}
		return value;
	}

	align(): void {
		if (this.bit !== 0) {
			this.pos++;
			this.bit = 0;
		}
	}

	#fail(reason: string): never {
		throw new ArchiveError(`Invalid ${this.#format} archive: ${reason}`);
	}
}
