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

	it("routes a TSP message open at the cap out of the paste, then drops to the end marker", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17) + "\x1b_tsp;pay");
		tokenizer.process("load\x1b\\\x1b[201~x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "\x1b_tsp;payload\x1b\\", "x"]);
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

	it("delivers keys after an end marker that sits inside a TSP head open at the cap", () => {
		const { log, tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17) + "\x1b_tsp;x\x1b[201~y\x1b\\");
		tokenizer.process("z");
		expect(log[0]).toBe(`<paste:${"A".repeat(17)}>`);
		expect(log.at(-1)).toBe("z");
	});

	it("routes a terminal message that arrives after the cap out of the drop", () => {
		const { log, tokenizer } = setup(16);
		const ack = "\x1b_tsp;e;{\"ev\":\"ack\"}\x1b\\";
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		tokenizer.process(ack);
		tokenizer.process("\x1b[201~x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, ack, "x"]);
	});

	it("does not let terminal messages after the cap keep a lost paste alive", () => {
		const clock = new FakeClock();
		const log: string[] = [];
		const tokenizer = new InputTokenizer(
			{ sequence: seq => log.push(seq), paste: text => log.push(`<paste:${text}>`) },
			{ clock, pasteByteLimit: 16, pasteTimeout: 500 },
		);
		const ack = "\x1b_tsp;e;{\"ev\":\"ack\"}\x1b\\";
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		clock.advance(200);
		tokenizer.process(ack);
		clock.advance(200);
		tokenizer.process(ack);
		clock.advance(200);
		tokenizer.process("x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, ack, ack, "x"]);
	});

	it("keeps keys typed after the cap when the paste sink clears the tokenizer", () => {
		const log: string[] = [];
		let tokenizer: InputTokenizer | undefined;
		tokenizer = new InputTokenizer(
			{
				sequence: seq => log.push(seq),
				paste: text => {
					log.push(`<paste:${text}>`);
					tokenizer?.clear();
				},
			},
			{ clock: new FakeClock(), pasteByteLimit: 16 },
		);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		tokenizer.process("x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "x"]);
	});

	it("reports a paste open while its capped body is dropped", () => {
		const { tokenizer } = setup(16);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		expect(tokenizer.inPaste).toBe(true);
		tokenizer.process("\x1b[201~");
		expect(tokenizer.inPaste).toBe(false);
	});

	it("keeps a lost paste's watchdog armed when the paste sink throws at the cap", () => {
		const clock = new FakeClock();
		const log: string[] = [];
		let throwOnce = true;
		const tokenizer = new InputTokenizer(
			{
				sequence: seq => log.push(seq),
				paste: text => {
					log.push(`<paste:${text}>`);
					if (throwOnce) {
						throwOnce = false;
						throw new Error("sink");
					}
				},
			},
			{ clock, pasteByteLimit: 16, pasteTimeout: 500 },
		);
		tokenizer.process("\x1b[200~");
		expect(() => tokenizer.process("A".repeat(17))).toThrow("sink");
		clock.advance(600);
		tokenizer.process("x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "x"]);
	});

	it("keeps an open terminal message on the report path when a capped drop's watchdog fires", () => {
		const clock = new FakeClock();
		const log: string[] = [];
		const tokenizer = new InputTokenizer(
			{ sequence: seq => log.push(seq), paste: text => log.push(`<paste:${text}>`) },
			{ clock, pasteByteLimit: 16, pasteTimeout: 500 },
		);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		clock.advance(100);
		tokenizer.process("\x1b_tsp;BBBB");
		clock.advance(200);
		tokenizer.process("CCCC");
		clock.advance(200);
		tokenizer.process("DDDDD\x1b[201~x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "\x1b_tsp;BBBBCCCCDDDDD", "\x1b[201~", "x"]);
	});

	it("bounds an unterminated terminal message held while a paste is dropped", () => {
		const clock = new FakeClock();
		const log: string[] = [];
		const tokenizer = new InputTokenizer(
			{ sequence: seq => log.push(seq), paste: text => log.push(`<paste:${text}>`) },
			{ clock, pasteByteLimit: 16, maxStringBytes: 64, pasteTimeout: 500 },
		);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		tokenizer.process("\x1b_tsp;");
		for (let i = 0; i < 1000; i++) tokenizer.process("B".repeat(100));
		clock.advance(600);
		tokenizer.process("x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "x"]);
	});

	it("keeps a split end marker at the tail of an oversized terminal message held by a drop", () => {
		const clock = new FakeClock();
		const log: string[] = [];
		const tokenizer = new InputTokenizer(
			{ sequence: seq => log.push(seq), paste: text => log.push(`<paste:${text}>`) },
			{ clock, pasteByteLimit: 16, maxStringBytes: 64, pasteTimeout: 500 },
		);
		tokenizer.process("\x1b[200~");
		tokenizer.process("A".repeat(17));
		tokenizer.process(`\x1b_tsp;${"B".repeat(40)}`);
		tokenizer.process(`${"B".repeat(20)}\x1b[2`);
		tokenizer.process("01~x");
		expect(log).toEqual([`<paste:${"A".repeat(17)}>`, "x"]);
	});
});
