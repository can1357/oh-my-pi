import { expect, test } from "bun:test";
import { markRealm } from "./realm-mark";
import { countOneMessage, makeCounter } from "./use-addon";

markRealm();

// Module state keeps the counter, as a cached tokenizer does, so the realm and the counter's hooks hold each other.
const counter = makeCounter();

test("counts one message", () => {
	expect(countOneMessage(counter)).toBeGreaterThan(0);
});
