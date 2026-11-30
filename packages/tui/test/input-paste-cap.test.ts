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

	it("finds an end marker split across the read that crosses the cap", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17) + "\x1b[20");
		tokenizer.process("1~x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "x"]);
	});

	it("drops a TSP message open at the cap up to the end marker", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17) + "\x1b_tsp;pay");
		tokenizer.process("load\x1b\\\x1b[201~x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "x"]);
	});

	it("finds an end marker inside a TSP head open at the cap", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17) + "\x1b_tsp;x\x1b[201~y");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "y"]);
	});

	it("delivers the keys after the end marker without a burst delay", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		tokenizer.process("\x1b[201~\r");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "\r"]);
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
