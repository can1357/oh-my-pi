import { describe, expect, it } from "bun:test";
import { InputTokenizer } from "../src/driver/input/tokenizer";
import { FakeClock } from "./driver-io/fake-clock";

function setup(pasteByteLimit: number) {
	const log: string[] = [];
	const tokenizer = new InputTokenizer(
		{ sequence: seq => log.push(seq), paste: text => log.push(`<paste:${text}>`) },
		{ clock: new FakeClock(), pasteByteLimit },
	);
	return { log, tokenizer };
}

describe("bracketed paste over its byte cap", () => {
	it("drops the rest of the body until the end marker", () => {
		const { log, tokenizer } = setup(16);
		const body = "A".repeat(40);
		tokenizer.process("\x1b[200~");
		tokenizer.process(body);
		tokenizer.process("BBBB");
		tokenizer.process("\r");
		tokenizer.process("\x1b[201~");
		tokenizer.process("x");
		expect(log).toEqual([`<paste:${body}>`, "x"]);
	});

	it("finds an end marker split across reads", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(40));
		tokenizer.process("BB\x1b[2");
		tokenizer.process("01~x");
		expect(log).toEqual([`<paste:${"A".repeat(40)}>`, "x"]);
	});

	it("still delivers a paste under the cap as a paste", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("short");
		tokenizer.process("\x1b[201~");
		tokenizer.process("x");
		expect(log).toEqual(["<paste:short>", "x"]);
	});
});
