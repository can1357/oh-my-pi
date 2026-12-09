import { expect, it } from "bun:test";
import { create, toBinary } from "../src/discovery/protobuf";
import { ChatMessagePromptSchema, ChatMessageSource } from "../src/discovery/devin-proto";

// Regression test for #22223: a JSON round-trip of an outgoing payload (any
// request hook or SDK/RPC embedding that serializes it) turns the bytes field
// default `Uint8Array` into a plain object — `{}` when empty,
// `{ "0": n, ... }` when populated. `toBinary` used to throw
// `Expected Uint8Array` on that shape and killed every Devin request whose
// payload crossed such a boundary. The bytes scalar codec now rebuilds the
// `Uint8Array` on encode.

function prompt(geminiThoughtSignature?: Uint8Array) {
	return create(ChatMessagePromptSchema, {
		messageId: "m-1",
		source: ChatMessageSource.USER,
		prompt: "hi",
		images: [],
		...(geminiThoughtSignature !== undefined ? { geminiThoughtSignature } : {}),
	});
}

it("JSON-round-tripped empty bytes default encodes as the default", () => {
	const original = prompt();
	expect(original.geminiThoughtSignature).toBeInstanceOf(Uint8Array);
	expect(original.geminiThoughtSignature.byteLength).toBe(0);
	const wire = toBinary(ChatMessagePromptSchema, original);

	// What a JSON boundary does to the payload: the 0-length default becomes `{}`.
	const roundTripped = JSON.parse(JSON.stringify(original)) as typeof original;
	expect(roundTripped.geminiThoughtSignature).toEqual({});

	// Before the fix this threw `Expected Uint8Array`; now the default is
	// restored and the wire bytes are identical to the un-mangled encode.
	const rebuilt = toBinary(ChatMessagePromptSchema, roundTripped);
	expect(new Uint8Array(rebuilt)).toEqual(new Uint8Array(wire));
});

it("JSON-round-tripped populated bytes rebuild with identical wire bytes", () => {
	const signature = new Uint8Array([1, 2, 3, 0, 255]);
	const original = prompt(signature);
	const wire = toBinary(ChatMessagePromptSchema, original);

	const roundTripped = JSON.parse(JSON.stringify(original)) as typeof original;
	expect(roundTripped.geminiThoughtSignature).toEqual({ "0": 1, "1": 2, "2": 3, "3": 0, "4": 255 });

	const rebuilt = toBinary(ChatMessagePromptSchema, roundTripped);
	expect(new Uint8Array(rebuilt)).toEqual(new Uint8Array(wire));
});

it("malformed plain objects in a bytes field still fail the encode", () => {
	expect(() => toBinary(ChatMessagePromptSchema, prompt())).not.toThrow();
	expect(() => {
		const bad = prompt();
		(bad as Record<string, unknown>).geminiThoughtSignature = { "0": 999 };
		toBinary(ChatMessagePromptSchema, bad);
	}).toThrow("Expected Uint8Array");
	expect(() => {
		const bad = prompt();
		(bad as Record<string, unknown>).geminiThoughtSignature = { key: 1 };
		toBinary(ChatMessagePromptSchema, bad);
	}).toThrow("Expected Uint8Array");
});
