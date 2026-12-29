/**
 * Browser-safe ESM shim for the virtual `"bun:ffi"` module.
 * Delegates host calls lazily to `bun.ffi`; `FFIType` constants are static and safe to import anywhere.
 */
import { bun } from "../index";

/** FFI argument/return type constants matching `bun:ffi`. */
export const FFIType = {
	0: 0,
	1: 1,
	2: 2,
	3: 3,
	4: 4,
	5: 5,
	6: 6,
	7: 7,
	8: 8,
	9: 9,
	10: 10,
	11: 11,
	12: 12,
	13: 13,
	14: 14,
	15: 15,
	16: 16,
	17: 17,
	bool: 11,
	c_int: 5,
	c_uint: 6,
	char: 0,
	"char*": 12,
	double: 9,
	f32: 10,
	f64: 9,
	float: 10,
	i16: 3,
	i32: 5,
	i64: 7,
	i8: 1,
	int: 5,
	int16_t: 3,
	int32_t: 5,
	int64_t: 7,
	int8_t: 1,
	isize: 7,
	u16: 4,
	u32: 6,
	u64: 8,
	u8: 2,
	uint16_t: 4,
	uint32_t: 6,
	uint64_t: 8,
	uint8_t: 2,
	usize: 8,
	"void*": 12,
	ptr: 12,
	pointer: 12,
	void: 13,
	cstring: 14,
	i64_fast: 15,
	u64_fast: 16,
	function: 17,
	callback: 17,
	fn: 17,
	napi_env: 18,
	napi_value: 19,
	buffer: 20,
	buffer_length: 21,
	buffer_bytelength: 21,
} as const;

/** Symbol definition accepted by `dlopen`. */
export interface FFIDefinition {
	args?: readonly number[];
	returns?: number;
	[key: string]: unknown;
}

/** Native library handle returned by `dlopen`. */
export interface FFILibrary {
	symbols: Record<string, (...args: unknown[]) => number | bigint | null | undefined>;
	close(): void;
	[key: string]: unknown;
}

/** Open a native library through `bun.ffi.dlopen`. */
export function dlopen(
	path: string | Uint8Array,
	symbols: Record<string, FFIDefinition>,
	options?: Record<string, unknown>,
): FFILibrary {
	const fn = bun.ffi.dlopen as unknown as (
		path: string | Uint8Array,
		symbols: Record<string, FFIDefinition>,
		options?: Record<string, unknown>,
	) => FFILibrary;
	return fn(path, symbols, options);
}

/** Obtain a pointer to a buffer view through `bun.ffi.ptr`. */
export function ptr(value: ArrayBufferView | ArrayBuffer | SharedArrayBuffer | number | bigint): number {
	const fn = bun.ffi.ptr as unknown as (value: unknown) => number;
	return fn(value);
}

/** Null-terminated C string wrapper delegating to `bun.ffi.CString`. */
export class CString {
	#value: { toString(): string };

	constructor(pointer: number | bigint) {
		const Ctor = bun.ffi.CString as unknown as new (pointer: number | bigint) => { toString(): string };
		this.#value = new Ctor(pointer);
	}

	toString(): string {
		return this.#value.toString();
	}
}

/** Copy native memory into an `ArrayBuffer` through `bun.ffi.toArrayBuffer`. */
export function toArrayBuffer(pointer: number | bigint, byteOffset?: number, byteLength?: number): ArrayBuffer {
	const fn = bun.ffi.toArrayBuffer as unknown as (
		pointer: number | bigint,
		byteOffset?: number,
		byteLength?: number,
	) => ArrayBuffer;
	return fn(pointer, byteOffset, byteLength);
}
