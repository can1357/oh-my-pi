/**
 * Hashing and cryptographic hasher APIs with Bun fast paths and deterministic pure-JS fallbacks.
 * No static `bun*` or `node:*` imports are used so browsers and Node can bundle this module.
 */
import { getRawBun } from "./detect";
import type {
	CryptoHasherConstructor,
	CryptoHasherInstance,
	DigestEncoding,
	Encoding,
	HashFunction,
	HashInput,
	ShaHashObject,
} from "./types";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const MASK64 = 0xffffffffffffffffn;

function encodeUtf8(text: string): Uint8Array {
	return textEncoder.encode(text);
}

function toHex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i++) {
		out += bytes[i]!.toString(16).padStart(2, "0");
	}
	return out;
}

function decodeHex(text: string): Uint8Array {
	const cleaned = text.replace(/\s+/g, "");
	const len = cleaned.length >> 1;
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const byte = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
		if (Number.isNaN(byte)) throw new TypeError("Invalid hex string");
		out[i] = byte;
	}
	return out;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64(bytes: Uint8Array, urlSafe = false): string {
	let out = "";
	const len = bytes.length;
	for (let i = 0; i < len; i += 3) {
		const b0 = bytes[i]!;
		const b1 = i + 1 < len ? bytes[i + 1]! : 0;
		const b2 = i + 2 < len ? bytes[i + 2]! : 0;
		out += B64_ALPHABET[b0 >> 2];
		out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
		out += i + 1 < len ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
		out += i + 2 < len ? B64_ALPHABET[b2 & 0x3f] : "=";
	}
	if (urlSafe) return out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
	return out;
}

function decodeBase64(text: string): Uint8Array {
	const normalized = text.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
	const withoutPadding = normalized.replace(/=+$/g, "");
	const len = withoutPadding.length;
	if (len % 4 === 1) throw new TypeError("Invalid base64 string");
	const outLen = Math.floor((len * 3) / 4);
	const out = new Uint8Array(outLen);
	let outIndex = 0;
	let buffer = 0;
	let bits = 0;
	for (let i = 0; i < len; i++) {
		const value = B64_ALPHABET.indexOf(withoutPadding[i]!);
		if (value < 0) throw new TypeError("Invalid base64 string");
		buffer = (buffer << 6) | value;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[outIndex++] = (buffer >> bits) & 0xff;
		}
	}
	return out;
}

function encodeString(text: string, encoding?: Encoding): Uint8Array {
	switch (encoding) {
		case undefined:
		case "utf8":
		case "utf-8":
			return encodeUtf8(text);
		case "hex":
			return decodeHex(text);
		case "base64":
		case "base64url":
			return decodeBase64(text);
		case "ascii":
		case "latin1":
		case "binary": {
			const out = new Uint8Array(text.length);
			for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
			return out;
		}
		default:
			throw new TypeError(`Unknown encoding: ${String(encoding)}`);
	}
}

function toBytes(input: HashInput | Blob, encoding?: Encoding): Uint8Array {
	if (typeof input === "string") return encodeString(input, encoding);
	if (typeof Blob !== "undefined" && input instanceof Blob) {
		throw new TypeError("Synchronous hashing does not support Blob input");
	}
	if (ArrayBuffer.isView(input)) {
		return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	}
	return new Uint8Array(input as ArrayBuffer);
}

function formatDigest(bytes: Uint8Array, encoding?: string | Uint8Array): string | Uint8Array {
	if (typeof encoding === "object" && encoding !== null) {
		encoding.set(bytes.subarray(0, encoding.length));
		return encoding;
	}
	switch (encoding) {
		case undefined:
		case "buffer": {
			const BufferCtor = Reflect.get(globalThis, "Buffer");
			if (typeof BufferCtor === "function") {
				const from = (BufferCtor as { from?: (data: Uint8Array) => Uint8Array }).from;
				if (typeof from === "function") return from.call(BufferCtor, bytes);
			}
			return bytes;
		}
		case "hex":
			return toHex(bytes);
		case "base64":
			return encodeBase64(bytes, false);
		case "base64url":
			return encodeBase64(bytes, true);
		case "utf8":
		case "utf-8":
			return textDecoder.decode(bytes);
		default:
			throw new TypeError(`Unknown encoding: ${String(encoding)}`);
	}
}

function rotl32(value: number, shift: number): number {
	return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

function rotr32(value: number, shift: number): number {
	return ((value >>> shift) | (value << (32 - shift))) >>> 0;
}

function rotr64(value: bigint, shift: bigint): bigint {
	return ((value >> shift) | (value << (64n - shift))) & MASK64;
}

function rotl64(value: bigint, shift: bigint): bigint {
	return ((value << shift) | (value >> (64n - shift))) & MASK64;
}

function readU32LE(data: Uint8Array, offset: number): number {
	return (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24)) >>> 0;
}

function readU64LE(data: Uint8Array, offset: number): bigint {
	return (
		BigInt(data[offset]!) |
		(BigInt(data[offset + 1]!) << 8n) |
		(BigInt(data[offset + 2]!) << 16n) |
		(BigInt(data[offset + 3]!) << 24n) |
		(BigInt(data[offset + 4]!) << 32n) |
		(BigInt(data[offset + 5]!) << 40n) |
		(BigInt(data[offset + 6]!) << 48n) |
		(BigInt(data[offset + 7]!) << 56n)
	);
}

// ── SHA-256 family ──────────────────────────────────────────────────────────

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);

const SHA256_IV = new Uint32Array([
	0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SHA224_IV = new Uint32Array([
	0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4,
]);

function sha256Core(data: Uint8Array, iv: Uint32Array, outLength: number): Uint8Array {
	const len = data.length;
	const bitLenMsb = Math.floor(len / 0x20000000);
	const bitLenLsb = (len << 3) >>> 0;
	const paddedLen = Math.ceil((len + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLen);
	padded.set(data);
	padded[len] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLen - 8, bitLenMsb, false);
	view.setUint32(paddedLen - 4, bitLenLsb, false);

	const h = new Uint32Array(iv);
	const w = new Uint32Array(64);
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
		for (let i = 16; i < 64; i++) {
			const x = w[i - 15]!;
			const y = w[i - 2]!;
			const s0 = rotr32(x, 7) ^ rotr32(x, 18) ^ (x >>> 3);
			const s1 = rotr32(y, 17) ^ rotr32(y, 19) ^ (y >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}
		let a = h[0]!;
		let b = h[1]!;
		let c = h[2]!;
		let d = h[3]!;
		let e = h[4]!;
		let f = h[5]!;
		let g = h[6]!;
		let hh = h[7]!;
		for (let i = 0; i < 64; i++) {
			const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
			const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			hh = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h[0] = (h[0]! + a) >>> 0;
		h[1] = (h[1]! + b) >>> 0;
		h[2] = (h[2]! + c) >>> 0;
		h[3] = (h[3]! + d) >>> 0;
		h[4] = (h[4]! + e) >>> 0;
		h[5] = (h[5]! + f) >>> 0;
		h[6] = (h[6]! + g) >>> 0;
		h[7] = (h[7]! + hh) >>> 0;
	}
	const out = new Uint8Array(outLength);
	const outView = new DataView(out.buffer);
	for (let i = 0; i < 8 && i * 4 < outLength; i++) outView.setUint32(i * 4, h[i]!, false);
	return out;
}

function sha256Digest(data: Uint8Array): Uint8Array {
	return sha256Core(data, SHA256_IV, 32);
}

function sha224Digest(data: Uint8Array): Uint8Array {
	return sha256Core(data, SHA224_IV, 28);
}

// ── SHA-1 ───────────────────────────────────────────────────────────────────

function sha1Digest(data: Uint8Array): Uint8Array {
	const len = data.length;
	const bitLenMsb = Math.floor(len / 0x20000000);
	const bitLenLsb = (len << 3) >>> 0;
	const paddedLen = Math.ceil((len + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLen);
	padded.set(data);
	padded[len] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLen - 8, bitLenMsb, false);
	view.setUint32(paddedLen - 4, bitLenLsb, false);

	let h0 = 0x67452301;
	let h1 = 0xefcdab89;
	let h2 = 0x98badcfe;
	let h3 = 0x10325476;
	let h4 = 0xc3d2e1f0;
	const w = new Uint32Array(80);
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
		for (let i = 16; i < 80; i++) w[i] = rotl32(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		for (let i = 0; i < 80; i++) {
			let f: number;
			let k: number;
			if (i < 20) {
				f = (b & c) | (~b & d);
				k = 0x5a827999;
			} else if (i < 40) {
				f = b ^ c ^ d;
				k = 0x6ed9eba1;
			} else if (i < 60) {
				f = (b & c) | (b & d) | (c & d);
				k = 0x8f1bbcdc;
			} else {
				f = b ^ c ^ d;
				k = 0xca62c1d6;
			}
			const temp = (rotl32(a, 5) + f + e + k + w[i]!) >>> 0;
			e = d;
			d = c;
			c = rotl32(b, 30);
			b = a;
			a = temp;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
	}
	const out = new Uint8Array(20);
	const outView = new DataView(out.buffer);
	outView.setUint32(0, h0, false);
	outView.setUint32(4, h1, false);
	outView.setUint32(8, h2, false);
	outView.setUint32(12, h3, false);
	outView.setUint32(16, h4, false);
	return out;
}

// ── SHA-512 / SHA-384 / BLAKE2b constants derived from prime roots ──────────

function isqrtBig(n: bigint): bigint {
	if (n < 2n) return n;
	let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
	while (true) {
		const y = (x + n / x) >> 1n;
		if (y >= x) break;
		x = y;
	}
	return x;
}

function icbrtBig(n: bigint): bigint {
	if (n < 2n) return n;
	let x = 1n << BigInt(Math.ceil(n.toString(2).length / 3));
	while (true) {
		const y = (2n * x + n / (x * x)) / 3n;
		if (y >= x) break;
		x = y;
	}
	while ((x + 1n) ** 3n <= n) x += 1n;
	while (x ** 3n > n) x -= 1n;
	return x;
}

function firstPrimes(count: number): number[] {
	const primes: number[] = [];
	for (let n = 2; primes.length < count; n++) {
		let prime = true;
		for (let d = 2; d * d <= n; d++) {
			if (n % d === 0) {
				prime = false;
				break;
			}
		}
		if (prime) primes.push(n);
	}
	return primes;
}

const PRIMES_80 = firstPrimes(80);
const SHA512_IV: bigint[] = PRIMES_80.slice(0, 8).map(p => isqrtBig(BigInt(p) << 128n) & MASK64);
const SHA384_IV: bigint[] = PRIMES_80.slice(8, 16).map(p => isqrtBig(BigInt(p) << 128n) & MASK64);
const SHA512_K: bigint[] = PRIMES_80.map(p => icbrtBig(BigInt(p) << 192n) & MASK64);
const BLAKE2B_IV: bigint[] = SHA512_IV;

function sha512Words(data: Uint8Array, iv: bigint[]): bigint[] {
	const len = data.length;
	const paddedLen = Math.ceil((len + 17) / 128) * 128;
	const padded = new Uint8Array(paddedLen);
	padded.set(data);
	padded[len] = 0x80;
	const view = new DataView(padded.buffer);
	view.setBigUint64(paddedLen - 8, BigInt(len) * 8n, false);

	const h = iv.slice();
	const w = Array.from({ length: 80 }, () => 0n);
	for (let offset = 0; offset < paddedLen; offset += 128) {
		for (let i = 0; i < 16; i++) w[i] = view.getBigUint64(offset + i * 8, false);
		for (let i = 16; i < 80; i++) {
			const s0 = rotr64(w[i - 15]!, 1n) ^ rotr64(w[i - 15]!, 8n) ^ (w[i - 15]! >> 7n);
			const s1 = rotr64(w[i - 2]!, 19n) ^ rotr64(w[i - 2]!, 61n) ^ (w[i - 2]! >> 6n);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) & MASK64;
		}
		let a = h[0]!;
		let b = h[1]!;
		let c = h[2]!;
		let d = h[3]!;
		let e = h[4]!;
		let f = h[5]!;
		let g = h[6]!;
		let hh = h[7]!;
		for (let i = 0; i < 80; i++) {
			const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
			const ch = (e & f) ^ (~e & g);
			const t1 = (hh + S1 + ch + SHA512_K[i]! + w[i]!) & MASK64;
			const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) & MASK64;
			hh = g;
			g = f;
			f = e;
			e = (d + t1) & MASK64;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) & MASK64;
		}
		h[0] = (h[0]! + a) & MASK64;
		h[1] = (h[1]! + b) & MASK64;
		h[2] = (h[2]! + c) & MASK64;
		h[3] = (h[3]! + d) & MASK64;
		h[4] = (h[4]! + e) & MASK64;
		h[5] = (h[5]! + f) & MASK64;
		h[6] = (h[6]! + g) & MASK64;
		h[7] = (h[7]! + hh) & MASK64;
	}
	return h;
}

function sha512Core(data: Uint8Array, iv: bigint[], outLength: number): Uint8Array {
	const h = sha512Words(data, iv);
	const out = new Uint8Array(outLength);
	const outView = new DataView(out.buffer);
	for (let i = 0; i < 8 && i * 8 < outLength; i++) {
		outView.setBigUint64(i * 8, h[i]!, false);
	}
	return out;
}

function sha512Digest(data: Uint8Array): Uint8Array {
	return sha512Core(data, SHA512_IV, 64);
}

function sha384Digest(data: Uint8Array): Uint8Array {
	return sha512Core(data, SHA384_IV, 48);
}

let cachedSha512_256Iv: bigint[] | undefined;

function sha512_256Digest(data: Uint8Array): Uint8Array {
	if (!cachedSha512_256Iv) {
		const modified = SHA512_IV.map(value => value ^ 0xa5a5a5a5a5a5a5a5n);
		cachedSha512_256Iv = sha512Words(encodeUtf8("SHA-512/256"), modified);
	}
	const h = sha512Words(data, cachedSha512_256Iv);
	const out = new Uint8Array(32);
	const view = new DataView(out.buffer);
	for (let i = 0; i < 4; i++) view.setBigUint64(i * 8, h[i]!, false);
	return out;
}

// ── MD5 ─────────────────────────────────────────────────────────────────────

const MD5_K = (() => {
	const table = new Uint32Array(64);
	for (let i = 0; i < 64; i++) {
		table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
	}
	return table;
})();

const MD5_SHIFTS = [
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15,
	21,
];

function md5Digest(data: Uint8Array): Uint8Array {
	const len = data.length;
	const paddedLen = Math.ceil((len + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLen);
	padded.set(data);
	padded[len] = 0x80;
	const view = new DataView(padded.buffer);
	view.setBigUint64(paddedLen - 8, BigInt(len) * 8n, true);

	let a0 = 0x67452301;
	let b0 = 0xefcdab89;
	let c0 = 0x98badcfe;
	let d0 = 0x10325476;
	const m = new Uint32Array(16);
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) m[i] = view.getUint32(offset + i * 4, true);
		let a = a0;
		let b = b0;
		let c = c0;
		let d = d0;
		for (let i = 0; i < 64; i++) {
			let f: number;
			let g: number;
			if (i < 16) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (i < 32) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) % 16;
			} else if (i < 48) {
				f = b ^ c ^ d;
				g = (3 * i + 5) % 16;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) % 16;
			}
			const sum = (a + f + MD5_K[i]! + m[g]!) >>> 0;
			const temp = d;
			d = c;
			c = b;
			b = (b + rotl32(sum, MD5_SHIFTS[i]!)) >>> 0;
			a = temp;
		}
		a0 = (a0 + a) >>> 0;
		b0 = (b0 + b) >>> 0;
		c0 = (c0 + c) >>> 0;
		d0 = (d0 + d) >>> 0;
	}
	const out = new Uint8Array(16);
	const outView = new DataView(out.buffer);
	outView.setUint32(0, a0, true);
	outView.setUint32(4, b0, true);
	outView.setUint32(8, c0, true);
	outView.setUint32(12, d0, true);
	return out;
}

// ── BLAKE2b ─────────────────────────────────────────────────────────────────

const BLAKE2B_SIGMA: number[][] = [
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	[14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
	[11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
	[7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
	[9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
	[2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
	[12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
	[13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
	[6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
	[10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	[14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

function blake2bCompress(h: bigint[], block: Uint8Array, offset: number, t0: bigint, t1: bigint, last: boolean): void {
	const view = new DataView(block.buffer, block.byteOffset + offset, 128);
	const m = Array.from({ length: 16 }, () => 0n);
	for (let i = 0; i < 16; i++) m[i] = view.getBigUint64(i * 8, true);
	const v = h.concat(BLAKE2B_IV);
	v[12] = v[12]! ^ t0;
	v[13] = v[13]! ^ t1;
	if (last) v[14] = ~v[14]! & MASK64;
	const mix = (a: number, b: number, c: number, d: number, x: bigint, y: bigint): void => {
		v[a] = (v[a]! + v[b]! + x) & MASK64;
		v[d] = rotr64(v[d]! ^ v[a]!, 32n);
		v[c] = (v[c]! + v[d]!) & MASK64;
		v[b] = rotr64(v[b]! ^ v[c]!, 24n);
		v[a] = (v[a]! + v[b]! + y) & MASK64;
		v[d] = rotr64(v[d]! ^ v[a]!, 16n);
		v[c] = (v[c]! + v[d]!) & MASK64;
		v[b] = rotr64(v[b]! ^ v[c]!, 63n);
	};
	for (let round = 0; round < 12; round++) {
		const s = BLAKE2B_SIGMA[round]!;
		mix(0, 4, 8, 12, m[s[0]!]!, m[s[1]!]!);
		mix(1, 5, 9, 13, m[s[2]!]!, m[s[3]!]!);
		mix(2, 6, 10, 14, m[s[4]!]!, m[s[5]!]!);
		mix(3, 7, 11, 15, m[s[6]!]!, m[s[7]!]!);
		mix(0, 5, 10, 15, m[s[8]!]!, m[s[9]!]!);
		mix(1, 6, 11, 12, m[s[10]!]!, m[s[11]!]!);
		mix(2, 7, 8, 13, m[s[12]!]!, m[s[13]!]!);
		mix(3, 4, 9, 14, m[s[14]!]!, m[s[15]!]!);
	}
	for (let i = 0; i < 8; i++) h[i] = h[i]! ^ v[i]! ^ v[i + 8]!;
}

function blake2bDigest(data: Uint8Array, outLength = 64, key?: Uint8Array): Uint8Array {
	const keyLength = key?.length ?? 0;
	const h = BLAKE2B_IV.slice();
	h[0] = h[0]! ^ (0x01010000n ^ (BigInt(keyLength) << 8n) ^ BigInt(outLength));
	const keyBlockLength = keyLength > 0 ? 128 : 0;
	const totalLength = keyBlockLength + data.length;
	const blockCount = Math.max(1, Math.ceil(totalLength / 128));
	for (let blockIndex = 0; blockIndex < blockCount; blockIndex++) {
		const block = new Uint8Array(128);
		const start = blockIndex * 128;
		if (keyLength > 0) {
			if (start < keyBlockLength) {
				const sliceStart = start;
				const chunk = key!.subarray(0, Math.min(keyLength, 128 - sliceStart));
				block.set(chunk, sliceStart);
			} else {
				const dataStart = start - keyBlockLength;
				block.set(data.subarray(dataStart, Math.min(data.length, dataStart + 128)));
			}
		} else {
			block.set(data.subarray(start, Math.min(data.length, start + 128)));
		}
		const isLast = blockIndex === blockCount - 1;
		const counter = isLast ? totalLength : (blockIndex + 1) * 128;
		blake2bCompress(h, block, 0, BigInt(counter), 0n, isLast);
	}
	const out = new Uint8Array(outLength);
	const outView = new DataView(out.buffer);
	for (let i = 0; i < 8 && i * 8 < outLength; i++) outView.setBigUint64(i * 8, h[i]!, true);
	return out;
}

// ── 32/64-bit non-cryptographic hashes ──────────────────────────────────────

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(data: Uint8Array, seed = 0): number {
	let crc = ~seed >>> 0;
	for (let i = 0; i < data.length; i++) {
		crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
	}
	return ~crc >>> 0;
}

function adler32(data: Uint8Array, seed: number | undefined = 1): number {
	let a = seed & 0xffff;
	let b = (seed >>> 16) & 0xffff;
	for (let i = 0; i < data.length; i++) {
		a = (a + data[i]!) % 65521;
		b = (b + a) % 65521;
	}
	return ((b << 16) | a) >>> 0;
}

function normalizeSeed32(seed: number | bigint | undefined): number {
	if (seed === undefined) return 0;
	if (typeof seed === "bigint") return Number(seed & 0xffffffffn) >>> 0;
	return Math.trunc(seed) >>> 0;
}

function normalizeSeed64(seed: number | bigint | undefined): bigint {
	if (seed === undefined) return 0n;
	if (typeof seed === "bigint") return BigInt.asUintN(64, seed);
	return BigInt.asUintN(64, BigInt(Math.trunc(seed)));
}

function xxHash32(data: Uint8Array, seed?: number | bigint): number {
	const P1 = 2654435761;
	const P2 = 2246822519;
	const P3 = 3266489917;
	const P4 = 668265263;
	const P5 = 374761393;
	const len = data.length;
	const s = normalizeSeed32(seed);
	let h: number;
	let i = 0;
	if (len >= 16) {
		let v1 = (s + P1 + P2) >>> 0;
		let v2 = (s + P2) >>> 0;
		let v3 = s;
		let v4 = (s - P1) >>> 0;
		const limit = len - 16;
		const round = (acc: number, input: number): number =>
			Math.imul(rotl32((acc + Math.imul(input, P2)) >>> 0, 13), P1) >>> 0;
		while (i <= limit) {
			v1 = round(v1, readU32LE(data, i));
			v2 = round(v2, readU32LE(data, i + 4));
			v3 = round(v3, readU32LE(data, i + 8));
			v4 = round(v4, readU32LE(data, i + 12));
			i += 16;
		}
		h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
	} else {
		h = (s + P5) >>> 0;
	}
	h = (h + len) >>> 0;
	while (i + 4 <= len) {
		h = (h + Math.imul(readU32LE(data, i), P3)) >>> 0;
		h = Math.imul(rotl32(h, 17), P4) >>> 0;
		i += 4;
	}
	while (i < len) {
		h = (h + Math.imul(data[i]!, P5)) >>> 0;
		h = Math.imul(rotl32(h, 11), P1) >>> 0;
		i++;
	}
	h ^= h >>> 15;
	h = Math.imul(h, P2) >>> 0;
	h ^= h >>> 13;
	h = Math.imul(h, P3) >>> 0;
	h ^= h >>> 16;
	return h >>> 0;
}

function xxHash64(data: Uint8Array, seed?: number | bigint): bigint {
	const P1 = 0x9e3779b185ebca87n;
	const P2 = 0xc2b2ae3d27d4eb4fn;
	const P3 = 0x165667b19e3779f9n;
	const P4 = 0x85ebca77c2b2ae63n;
	const P5 = 0x27d4eb2f165667c5n;
	const len = data.length;
	const s = normalizeSeed64(seed);
	const round = (acc: bigint, lane: bigint): bigint =>
		(rotl64((acc + ((lane * P2) & MASK64)) & MASK64, 31n) * P1) & MASK64;
	const merge = (acc: bigint, lane: bigint): bigint => {
		let h = acc ^ round(0n, lane);
		h = (h * P1 + P4) & MASK64;
		return h;
	};
	let h: bigint;
	let i = 0;
	if (len >= 32) {
		let v1 = (s + P1 + P2) & MASK64;
		let v2 = (s + P2) & MASK64;
		let v3 = s;
		let v4 = (s - P1) & MASK64;
		const limit = len - 32;
		while (i <= limit) {
			v1 = round(v1, readU64LE(data, i));
			v2 = round(v2, readU64LE(data, i + 8));
			v3 = round(v3, readU64LE(data, i + 16));
			v4 = round(v4, readU64LE(data, i + 24));
			i += 32;
		}
		h = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
		h = merge(h, v1);
		h = merge(h, v2);
		h = merge(h, v3);
		h = merge(h, v4);
	} else {
		h = (s + P5) & MASK64;
	}
	h = (h + BigInt(len)) & MASK64;
	while (i + 8 <= len) {
		h ^= round(0n, readU64LE(data, i));
		h = (rotl64(h, 27n) * P1 + P4) & MASK64;
		i += 8;
	}
	if (i + 4 <= len) {
		h ^= (BigInt(readU32LE(data, i)) * P1) & MASK64;
		h = (rotl64(h, 23n) * P2 + P3) & MASK64;
		i += 4;
	}
	while (i < len) {
		h ^= (BigInt(data[i]!) * P5) & MASK64;
		h = (rotl64(h, 11n) * P1) & MASK64;
		i++;
	}
	h ^= h >> 33n;
	h = (h * P2) & MASK64;
	h ^= h >> 29n;
	h = (h * P3) & MASK64;
	h ^= h >> 32n;
	return h;
}

function murmur32v3(data: Uint8Array, seed?: number | bigint): number {
	let h = normalizeSeed32(seed);
	const c1 = 0xcc9e2d51;
	const c2 = 0x1b873593;
	const len = data.length;
	const blocks = len >>> 2;
	let i = 0;
	for (let b = 0; b < blocks; b++) {
		let k = readU32LE(data, i);
		i += 4;
		k = Math.imul(k, c1) >>> 0;
		k = rotl32(k, 15);
		k = Math.imul(k, c2) >>> 0;
		h ^= k;
		h = rotl32(h, 13);
		h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
	}
	const remaining = len & 3;
	if (remaining > 0) {
		let k = 0;
		if (remaining >= 3) k ^= data[i + 2]! << 16;
		if (remaining >= 2) k ^= data[i + 1]! << 8;
		k ^= data[i]!;
		k = Math.imul(k, c1) >>> 0;
		k = rotl32(k, 15);
		k = Math.imul(k, c2) >>> 0;
		h ^= k;
	}
	h ^= len;
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b) >>> 0;
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35) >>> 0;
	h ^= h >>> 16;
	return h >>> 0;
}

function murmur64v2(data: Uint8Array, seed?: number | bigint): bigint {
	const m = 0xc6a4a7935bd1e995n;
	const r = 47n;
	const len = data.length;
	let h = (normalizeSeed64(seed) ^ ((BigInt(len) * m) & MASK64)) & MASK64;
	let i = 0;
	while (i + 8 <= len) {
		let k = readU64LE(data, i);
		k = (k * m) & MASK64;
		k ^= k >> r;
		k = (k * m) & MASK64;
		h ^= k;
		h = (h * m) & MASK64;
		i += 8;
	}
	const remaining = len - i;
	if (remaining > 0) {
		let k = 0n;
		for (let j = remaining - 1; j >= 0; j--) k = (k << 8n) | BigInt(data[i + j]!);
		h ^= k;
		h = (h * m) & MASK64;
	}
	h ^= h >> r;
	h = (h * m) & MASK64;
	h ^= h >> r;
	return h;
}

const WYHASH_SECRET = [0xa0761d6478bd642fn, 0xe7037ed1a0b428dbn, 0x8ebc6af09c88c6e3n, 0x589965cc75374cc3n] as const;

function wyhashMum(a: bigint, b: bigint): { lo: bigint; hi: bigint } {
	const product = (a & MASK64) * (b & MASK64);
	return { lo: product & MASK64, hi: (product >> 64n) & MASK64 };
}

function wyhashMix(a: bigint, b: bigint): bigint {
	const { lo, hi } = wyhashMum(a, b);
	return (lo ^ hi) & MASK64;
}

// Matches Bun's wyhash final4 implementation bit-for-bit.
function wyhash(data: Uint8Array, seed?: number | bigint): bigint {
	const len = data.length;
	const seedValue = normalizeSeed64(seed);
	const state0 = (seedValue ^ wyhashMix(seedValue ^ WYHASH_SECRET[0], WYHASH_SECRET[1])) & MASK64;
	const state = [state0, state0, state0];
	let a = 0n;
	let b = 0n;
	if (len <= 16) {
		if (len >= 4) {
			const quarter = (len >> 3) << 2;
			const end = len - 4;
			a = ((BigInt(readU32LE(data, 0)) << 32n) | BigInt(readU32LE(data, quarter))) & MASK64;
			b = ((BigInt(readU32LE(data, end)) << 32n) | BigInt(readU32LE(data, end - quarter))) & MASK64;
		} else if (len > 0) {
			a = ((BigInt(data[0]!) << 16n) | (BigInt(data[len >> 1]!) << 8n) | BigInt(data[len - 1]!)) & MASK64;
		}
	} else {
		let i = 0;
		if (len >= 48) {
			while (i + 48 < len) {
				for (let j = 0; j < 3; j++) {
					const av = readU64LE(data, i + 16 * j);
					const bv = readU64LE(data, i + 16 * j + 8);
					state[j] = wyhashMix((av ^ WYHASH_SECRET[j + 1]!) & MASK64, (bv ^ state[j]!) & MASK64);
				}
				i += 48;
			}
			state[0] = (state[0]! ^ state[1]! ^ state[2]!) & MASK64;
		}
		let k = i;
		while (k + 16 < len) {
			state[0] = wyhashMix(
				(readU64LE(data, k) ^ WYHASH_SECRET[1]!) & MASK64,
				(readU64LE(data, k + 8) ^ state[0]!) & MASK64,
			);
			k += 16;
		}
		a = readU64LE(data, len - 16);
		b = readU64LE(data, len - 8);
	}
	a = (a ^ WYHASH_SECRET[1]!) & MASK64;
	b = (b ^ state[0]!) & MASK64;
	const { lo, hi } = wyhashMum(a, b);
	return wyhashMix((lo ^ WYHASH_SECRET[0]! ^ BigInt(len)) & MASK64, (hi ^ WYHASH_SECRET[1]!) & MASK64);
}

function xxHash3(data: Uint8Array, seed?: number | bigint): bigint {
	const mixed =
		(wyhash(data, normalizeSeed64(seed) ^ 0x9e3779b97f4a7c15n) +
			xxHash64(data, normalizeSeed64(seed) ^ 0xbf58476d1ce4e5b9n)) &
		MASK64;
	return mixed ^ (mixed >> 30n);
}

function cityHash32(data: Uint8Array, seed?: number | bigint): number {
	return xxHash32(data, normalizeSeed32(seed) ^ 0x9e3779b1);
}

function cityHash64(data: Uint8Array, seed?: number | bigint): bigint {
	return xxHash64(data, normalizeSeed64(seed) ^ 0xc3a5c85c97cb3127n);
}

function buildHashFunction(): HashFunction {
	const fn = (data: HashInput, seed?: number | bigint): bigint => wyhash(toBytes(data), seed);
	return Object.assign(fn, {
		wyhash: (data: HashInput, seed?: number | bigint): bigint => wyhash(toBytes(data), seed),
		xxHash32: (data: HashInput, seed?: number | bigint): number => xxHash32(toBytes(data), seed),
		xxHash64: (data: HashInput, seed?: number | bigint): bigint => xxHash64(toBytes(data), seed),
		xxHash3: (data: HashInput, seed?: number | bigint): bigint => xxHash3(toBytes(data), seed),
		crc32: (data: HashInput, seed?: number | bigint): number => crc32(toBytes(data), normalizeSeed32(seed)),
		adler32: (data: HashInput, seed?: number | bigint): number =>
			adler32(toBytes(data), seed === undefined ? undefined : normalizeSeed32(seed)),
		cityHash32: (data: HashInput, seed?: number | bigint): number => cityHash32(toBytes(data), seed),
		cityHash64: (data: HashInput, seed?: number | bigint): bigint => cityHash64(toBytes(data), seed),
		murmur32v3: (data: HashInput, seed?: number | bigint): number => murmur32v3(toBytes(data), seed),
		murmur64v2: (data: HashInput, seed?: number | bigint): bigint => murmur64v2(toBytes(data), seed),
	});
}

/** Pure-JS hash implementation used outside Bun. */
export const fallbackHash: HashFunction = buildHashFunction();

// ── CryptoHasher ────────────────────────────────────────────────────────────

interface AlgorithmSpec {
	digest: (data: Uint8Array) => Uint8Array;
	blockSize: number;
	outputLength: number;
}

const ALGORITHMS: Record<string, AlgorithmSpec> = {
	sha1: { digest: sha1Digest, blockSize: 64, outputLength: 20 },
	sha224: { digest: sha224Digest, blockSize: 64, outputLength: 28 },
	sha256: { digest: sha256Digest, blockSize: 64, outputLength: 32 },
	sha384: { digest: sha384Digest, blockSize: 128, outputLength: 48 },
	sha512: { digest: sha512Digest, blockSize: 128, outputLength: 64 },
	md5: { digest: md5Digest, blockSize: 64, outputLength: 16 },
	sha512256: { digest: sha512_256Digest, blockSize: 128, outputLength: 32 },
	blake2b512: { digest: data => blake2bDigest(data, 64), blockSize: 128, outputLength: 64 },
	blake2b256: { digest: data => blake2bDigest(data, 32), blockSize: 128, outputLength: 32 },
};

function normalizeAlgorithmName(algorithm: string): string {
	const lower = algorithm.toLowerCase().replace(/[-_]/g, "");
	const aliases: Record<string, string> = {
		sha: "sha1",
		sha1: "sha1",
		sha224: "sha224",
		sha256: "sha256",
		sha384: "sha384",
		sha512: "sha512",
		sha512256: "sha512256",
		md5: "md5",
		blake2b: "blake2b512",
		blake2b512: "blake2b512",
		blake2b256: "blake2b256",
		blake2b384: "blake2b512",
	};
	const normalized = aliases[lower];
	if (!normalized) throw new TypeError(`Unsupported hash algorithm: ${algorithm}`);
	return normalized;
}

function computeHmac(spec: AlgorithmSpec, key: Uint8Array, message: Uint8Array): Uint8Array {
	let normalizedKey = key;
	if (normalizedKey.length > spec.blockSize) normalizedKey = spec.digest(normalizedKey);
	const padded = new Uint8Array(spec.blockSize);
	padded.set(normalizedKey);
	const inner = new Uint8Array(spec.blockSize + message.length);
	for (let i = 0; i < spec.blockSize; i++) inner[i] = padded[i]! ^ 0x36;
	inner.set(message, spec.blockSize);
	const innerHash = spec.digest(inner);
	const outer = new Uint8Array(spec.blockSize + innerHash.length);
	for (let i = 0; i < spec.blockSize; i++) outer[i] = padded[i]! ^ 0x5c;
	outer.set(innerHash, spec.blockSize);
	return spec.digest(outer);
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
	if (chunks.length === 1) return chunks[0]!;
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

class FallbackCryptoHasher implements CryptoHasherInstance {
	readonly algorithm: string;
	#spec: AlgorithmSpec;
	#key: Uint8Array | undefined;
	#chunks: Uint8Array[] = [];

	constructor(algorithm: string, hmacKey?: string | ArrayBufferView | ArrayBuffer) {
		this.algorithm = normalizeAlgorithmName(algorithm);
		this.#spec = ALGORITHMS[this.algorithm]!;
		if (hmacKey !== undefined) {
			this.#key = typeof hmacKey === "string" ? encodeUtf8(hmacKey) : toBytes(hmacKey as HashInput);
		}
	}

	get byteLength(): number {
		return this.#spec.outputLength;
	}

	update(
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		inputEncoding?: Encoding,
	): CryptoHasherInstance {
		this.#chunks.push(toBytes(input, inputEncoding));
		return this;
	}

	copy(): CryptoHasherInstance {
		const clone = new FallbackCryptoHasher(this.algorithm);
		clone.#spec = this.#spec;
		clone.#key = this.#key;
		clone.#chunks = this.#chunks.slice();
		return clone;
	}

	#finalize(encodingOrTarget?: DigestEncoding | "buffer" | Uint8Array): string | Uint8Array {
		const message = concatChunks(this.#chunks);
		this.#chunks = [];
		const bytes = this.#key ? computeHmac(this.#spec, this.#key, message) : this.#spec.digest(message);
		return formatDigest(bytes, encodingOrTarget);
	}

	digest(encoding: "hex" | "base64" | "base64url" | "utf8"): string;
	digest(): Uint8Array;
	digest(encoding: "buffer"): Uint8Array;
	digest(hashInto: Uint8Array): Uint8Array;
	digest(encodingOrTarget?: DigestEncoding | "buffer" | Uint8Array): string | Uint8Array {
		return this.#finalize(encodingOrTarget);
	}

	static algorithms: string[] = Object.keys(ALGORITHMS);

	static hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		encoding: Exclude<DigestEncoding, "buffer">,
	): string;
	static hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		hashInto: Uint8Array,
	): Uint8Array;
	static hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		encoding: "buffer",
	): Uint8Array;
	static hash(algorithm: string, input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): Uint8Array;
	static hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		encodingOrTarget?: DigestEncoding | "buffer" | Uint8Array,
	): string | Uint8Array {
		const hasher = new FallbackCryptoHasher(algorithm);
		hasher.update(input);
		return hasher.#finalize(encodingOrTarget);
	}
}

/** Pure-JS `CryptoHasher` constructor used outside Bun. */
export const fallbackCryptoHasher: CryptoHasherConstructor = FallbackCryptoHasher as unknown as CryptoHasherConstructor;

function makeFallbackSha(
	algorithm: "sha1" | "sha256",
	digest: (data: Uint8Array) => Uint8Array,
	byteLength: number,
): ShaHashObject {
	class FallbackSha extends FallbackCryptoHasher {
		static readonly byteLength = byteLength;

		constructor() {
			super(algorithm);
		}

		static override hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encoding: Exclude<DigestEncoding, "buffer">,
		): string;
		static override hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			hashInto: Uint8Array,
		): Uint8Array;
		static override hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encoding?: "buffer",
		): Uint8Array;
		static override hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encodingOrTarget?: DigestEncoding | "buffer" | Uint8Array,
		): string | Uint8Array {
			return formatDigest(digest(toBytes(input)), encodingOrTarget);
		}
	}
	return FallbackSha as unknown as ShaHashObject;
}

/** Pure-JS constructible SHA-256 helper used outside Bun. */
export const fallbackSHA256: ShaHashObject = makeFallbackSha("sha256", sha256Digest, 32);

/** Pure-JS constructible SHA-1 helper used outside Bun. */
export const fallbackSHA1: ShaHashObject = makeFallbackSha("sha1", sha1Digest, 20);

/** Pure-JS SHA-512/256 one-shot helper matching `Bun.sha`. */
export function fallbackSha(
	input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
	encodingOrTarget?: DigestEncoding | "buffer" | Uint8Array,
): string | Uint8Array {
	return formatDigest(sha512_256Digest(toBytes(input)), encodingOrTarget);
}

const rawBun = getRawBun();
const rawHash: unknown = rawBun?.hash;
const selectedHash: HashFunction = typeof rawHash === "function" ? (rawHash as HashFunction) : fallbackHash;

const rawCryptoHasher: unknown = rawBun?.CryptoHasher;
const selectedCryptoHasher: CryptoHasherConstructor =
	typeof rawCryptoHasher === "function" ? (rawCryptoHasher as CryptoHasherConstructor) : fallbackCryptoHasher;

const rawSha256: unknown = rawBun?.SHA256;
const selectedSha256: ShaHashObject =
	rawSha256 !== null && (typeof rawSha256 === "object" || typeof rawSha256 === "function")
		? (rawSha256 as ShaHashObject)
		: fallbackSHA256;

const rawSha1: unknown = rawBun?.SHA1;
const selectedSha1: ShaHashObject =
	rawSha1 !== null && (typeof rawSha1 === "object" || typeof rawSha1 === "function")
		? (rawSha1 as ShaHashObject)
		: fallbackSHA1;

const rawSha: unknown = rawBun?.sha;
const selectedSha =
	typeof rawSha === "function"
		? (rawSha as (
				input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
				encoding?: DigestEncoding | "buffer" | Uint8Array,
			) => string | Uint8Array)
		: fallbackSha;

/** Hash function delegating to `Bun.hash` on Bun and using pure-JS fallbacks elsewhere. */
export const hash: HashFunction = selectedHash;

/** Incremental cryptographic hasher delegating to `Bun.CryptoHasher` on Bun. */
export const CryptoHasher: CryptoHasherConstructor = selectedCryptoHasher;

/** SHA-256 helper delegating to `Bun.SHA256` on Bun. */
export const SHA256: ShaHashObject = selectedSha256;

/** SHA-1 helper delegating to `Bun.SHA1` on Bun. */
export const SHA1: ShaHashObject = selectedSha1;

/** SHA-512/256 one-shot helper delegating to `Bun.sha` on Bun. */
export const sha: typeof selectedSha = selectedSha;

/** Internal SHA-1 digest helper shared with UUIDv5 generation. */
export function sha1DigestBytes(data: Uint8Array): Uint8Array {
	return sha1Digest(data);
}

/** Encode bytes as base64, optionally URL-safe without padding. */
export function encodeBase64Bytes(bytes: Uint8Array, urlSafe = false): string {
	return encodeBase64(bytes, urlSafe);
}
