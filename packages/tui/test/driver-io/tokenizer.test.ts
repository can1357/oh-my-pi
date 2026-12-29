import { describe, expect, it } from "bun:test";
import { InputTokenizer, type TokenizerOptions } from "../../src/driver/input/tokenizer";
import { FakeClock } from "./fake-clock";

/** A read to feed, a clock advance in ms, the log expected so far, or an action on the tokenizer. */
type Step = string | number | string[] | ((tokenizer: InputTokenizer) => void);
type Case = [name: string, steps: Step[], options?: TokenizerOptions];

function setup(options: TokenizerOptions = {}) {
	const clock = new FakeClock();
	const log: string[] = [];
	const tokenizer = new InputTokenizer(
		{ sequence: seq => log.push(seq), paste: text => log.push(`<paste:${text}>`) },
		{ clock, ...options },
	);
	const run = (...steps: Step[]) => {
		for (const step of steps) {
			if (typeof step === "string") tokenizer.process(step);
			else if (typeof step === "number") clock.advance(step);
			else if (Array.isArray(step)) expect(log).toEqual(step);
			else step(tokenizer);
		}
	};
	return { clock, tokenizer, log, run };
}

// Rest parameters keep the callback's arity at zero, so bun never mistakes `options` for a done callback.
const cases = (rows: Case[]) => it.each(rows)("%s", (...[, steps, options]: Case) => setup(options).run(...steps));

const ack = (s: number) => `\x1b_tsp;e;{"ev":"ack","sf":"s:1","s":${s}}\x1b\\`;
const CONPTY_ACK = '\x1b]877;tsp;e;{"ev":"ack","sf":"s:1","s":10}\x07';

const FAMILIES: [string, string][] = [
	["CSI arrow", "\x1b[A"],
	["CSI tilde", "\x1b[3;2~"],
	["SS3", "\x1bOP"],
	["kitty CSI u with event type", "\x1b[97;5:3u"],
	["modifyOtherKeys", "\x1b[27;2;13~"],
	["SGR mouse", "\x1b[<35;20;5M"],
	["X10 mouse", "\x1b[M ab"],
	["DA1 reply", "\x1b[?62;4;22;52c"],
	["DECRPM reply", "\x1b[?2026;2$y"],
	["in-band resize", "\x1b[48;40;120;800;1200t"],
	["OSC 11 with BEL", "\x1b]11;rgb:1c1c/1c1c/1c1c\x07"],
	["OSC 11 with ST", "\x1b]11;rgb:ffff/ffff/ffff\x1b\\"],
	["DCS XTVERSION", "\x1bP>|kitty(0.39.1)\x1b\\"],
	["APC kitty graphics", "\x1b_Gi=31;OK\x1b\\"],
	["APC TSP", ack(3)],
	["ConPTY TSP", CONPTY_ACK],
	["meta CSI", "\x1b\x1b[A"],
	["alt chord", "\x1bp"],
];

describe("InputTokenizer reassembly", () => {
	it.each(FAMILIES)("reassembles %s split at every byte and at every two-read boundary", (_name, seq) => {
		const { tokenizer, run } = setup();
		run(...seq, [seq]);
		expect(tokenizer.pending).toBe("");
		for (let cut = 1; cut < seq.length; cut++) setup().run(seq.slice(0, cut), seq.slice(cut), [seq]);
	});

	cases([
		["delivers text per code point, surrogate pairs whole", ["hé🙂世", ["h", "é", "🙂", "世"]]],
		["joins a surrogate pair split across reads", ["🙂".slice(0, 1), "🙂".slice(1), ["🙂"]]],
		[
			"splits batched sequences and text",
			[
				"ab\x1b[A\x1b[97u\x1b[97;1:3u\x1b[<0;1;1mc",
				["a", "b", "\x1b[A", "\x1b[97u", "\x1b[97;1:3u", "\x1b[<0;1;1m", "c"],
			],
		],
		["keeps an X10 mouse report's trailing text separate", ["\x1b[M abc", ["\x1b[M ab", "c"]]],
		["ends an rxvt Shift key at `$`, leaving the next key apart", ["\x1b[2$a", ["\x1b[2$", "a"]]],
		[
			"delivers an rxvt Shift key without waiting for a DECRPM final",
			["\x1b[3$", ["\x1b[3$"], "y", ["\x1b[3$", "y"]],
		],
	]);

	it("decodes UTF-8 split inside a code point across byte reads", () => {
		const { tokenizer, log } = setup();
		for (const byte of new TextEncoder().encode("é🙂")) tokenizer.process(new Uint8Array([byte]));
		expect(log).toEqual(["é", "🙂"]);
	});
});

describe("InputTokenizer timeouts", () => {
	cases([
		["delivers a lone ESC as Escape after the key timeout", ["\x1b", [], 20, ["\x1b"]], { keyTimeout: 20 }],
		[
			"holds a lone ESC under the kitty protocol and joins the tail",
			[t => (t.kitty = true), "\x1b", 500, [], "[<35;8;16M", ["\x1b[<35;8;16M"]],
			{ keyTimeout: 20, reportTimeout: 1000 },
		],
		["splits ESC ESC into two Escape keys on timeout", ["\x1b\x1b", 100, ["\x1b", "\x1b"]]],
		["keeps an Escape and a following Alt chord apart", ["\x1b\x1bd", ["\x1b", "\x1bd"]]],
		["separates an Escape from a following mouse report", ["\x1b", "\x1b[<35;22;17M", ["\x1b", "\x1b[<35;22;17M"]]],
		[
			"flushes a partial key sequence after the sequence timeout",
			["\x1b[1;5", 99, [], 1, ["\x1b[1;5"]],
			{ sequenceTimeout: 100 },
		],
		["holds a split SGR mouse report past the key timeouts", ["\x1b[<35;8;16", 500, [], "M", ["\x1b[<35;8;16M"]]],
		[
			"holds a split private report (DA1) past the key timeouts",
			["\x1b[?62", 200, ...";6;7;14;21;22;23;24;28;32;42;52c", ["\x1b[?62;6;7;14;21;22;23;24;28;32;42;52c"]],
		],
		["abandons a partial report when a new escape interrupts it", ["\x1b[?62", "\x1b[A", ["\x1b[?62", "\x1b[A"]]],
		["flushes ESC [ alone as an Alt chord head", ["\x1b[", 20, ["\x1b["]]],
		["resolves an Alt+] chord plus typing when no reply follows", ["\x1b]a", 100, ["\x1b]", "a"]]],
		["resolves Alt+_ diverging from a TSP opener as a chord plus typing", ["\x1b_t", "x", 200, ["\x1b_", "t", "x"]]],
	]);
});

describe("InputTokenizer pending-input observation", () => {
	it.each([
		["a lone Escape", "\x1b", 19, 1, ["\x1b"]],
		["an Enter burst", "\r", 9, 1, ["\r"]],
		["a partial key sequence", "\x1b[1;5", 99, 1, ["\x1b[1;5"]],
		["an unfinished paste", "\x1b[200~hello", 499, 1, ["<paste:hello>"]],
	] as const)("keeps %s pending until its input is delivered", (_name, input, before, last, expected) => {
		let pending = () => false;
		const { tokenizer, clock, log } = setup({
			observePending: probe => {
				pending = probe;
			},
		});
		tokenizer.process(input);
		clock.advance(before);
		expect(log).toEqual([]);
		expect(pending()).toBe(true);
		clock.advance(last);
		expect(log).toEqual([...expected]);
		expect(pending()).toBe(false);
	});

	it("keeps keys queued behind Enter pending until the next turn delivers them", () => {
		let pending = () => false;
		let resume: (() => void) | undefined;
		const clock = new FakeClock();
		const log: string[] = [];
		const tokenizer = new InputTokenizer(
			{ sequence: key => log.push(key), paste: text => log.push(text) },
			{
				observePending: probe => {
					pending = probe;
				},
				clock: {
					now: () => clock.now(),
					schedule(ms, fn) {
						if (ms !== 0) return clock.schedule(ms, fn);
						resume = fn;
						return () => {
							resume = undefined;
						};
					},
				},
			},
		);
		tokenizer.process("\rnext");
		clock.advance(10);
		expect(log).toEqual(["\r"]);
		tokenizer.process("!");
		expect(pending()).toBe(true);
		resume?.();
		expect(log).toEqual(["\r", "n", "e", "x", "t", "!"]);
		expect(pending()).toBe(false);
	});
});

describe("InputTokenizer kitty duplicate printable", () => {
	cases([
		["swallows the bare duplicate of a kitty printable in the same read", ["\x1b[97ua", ["\x1b[97u"]]],
		["keeps a real keystroke after the window", ["\x1b[97u", 50, "a", ["\x1b[97u", "a"]], { dedupWindow: 10 }],
	]);
});

describe("InputTokenizer bracketed paste", () => {
	const escapes = "before\x1b[31mred\x1b[0m\x1b[201after\x1b";
	cases([
		[
			"delivers a paste whole, with input around it",
			["a", "\x1b[200~line1\nline2\x1b[201~", "b", ["a", "<paste:line1\nline2>", "b"]],
		],
		["assembles a paste whose markers arrive one byte at a time", [..."\x1b[200~ab\x1b[201~x", ["<paste:ab>", "x"]]],
		[
			"keeps escapes and partial end markers inside paste content",
			[`\x1b[200~${escapes}`, "\x1b[201~", [`<paste:${escapes}>`]],
		],
		[
			"routes TSP messages out of an open paste, even split at every byte",
			["\x1b[200~before", ...ack(9), ...CONPTY_ACK, "after\x1b[201~", [ack(9), CONPTY_ACK, "<paste:beforeafter>"]],
		],
		["consumes a doubled start marker", ["\x1b[200~\x1b[200~text\x1b[201~", ["<paste:text>"]]],
		[
			"delivers what it has when the end marker is lost",
			["\x1b[200~lost marker", 499, [], 1, "x", ["<paste:lost marker>", "x"]],
			{ pasteTimeout: 500 },
		],
		[
			"does not let terminal messages keep a lost paste alive",
			[
				"\x1b[200~pasted",
				...[1, 2, 3, 4].flatMap(() => [200, ack(1)]),
				[ack(1), ack(1), "<paste:pasted>", ack(1), ack(1)],
			],
			{ pasteTimeout: 500 },
		],
		[
			"keeps an unfinished TSP message on the report path when the watchdog fires",
			[`\x1b[200~pasted${ack(2).slice(0, -1)}`, 1000, "\\x", ["<paste:pasted>", ack(2), "x"]],
			{ pasteTimeout: 500 },
		],
		[
			"drops the body past the UTF-8 byte cap until the end marker",
			[`\x1b[200~${"é".repeat(5)}`, "x\x1b[201~y", [`<paste:${"é".repeat(5)}>`, "y"]],
			{ pasteByteLimit: 8 },
		],
	]);

	it("reconstructs a large paste from many small reads", () => {
		const { run } = setup();
		const content = "0123456789abcdef".repeat(4096);
		const reads = Array.from({ length: content.length / 64 }, (_, i) => content.slice(i * 64, i * 64 + 64));
		run("\x1b[200~", ...reads, "\x1b[201~", [`<paste:${content}>`]);
	});
});

describe("InputTokenizer raw multi-line bursts", () => {
	cases([
		["coalesces a three-line burst into one paste", ["line 1\rline 2\rline 3", ["<paste:line 1\rline 2\rline 3>"]]],
		[
			"coalesces a burst split over adjacent reads",
			["line 1\r", "line 2\rline 3", ["<paste:line 1\rline 2\rline 3>"]],
		],
		["submits a CR that follows LF-delimited text", ["a\nb\nc\r", ["<paste:a\nb\nc>", "\r"]]],
		["keeps a single Enter with a following key as typing", ["a\rb", [], 10, ["a", "\r", "b"]]],
		["does not coalesce a run of bare Enters", ["\r\r", 10, ["\r", "\r"]]],
		// The window is not restarted by the later read: what Enter opened is there for the next key.
		[
			"delivers a typed Enter when the window from its read ends, however many keys follow it",
			["\r", 6, "a", 4, ["\r", "a"], "b", ["\r", "a", "b"]],
		],
		[
			"keeps a command, its Enter and an answer typed ahead with its own Enter as keys",
			["/pick\r", "on 2", "\r", 10, [..."/pick\ron 2\r"]],
		],
		[
			"releases a held Enter ahead of an arrow key that arrives inside the window",
			["\r", "\x1b[A", ["\r"], 0, ["\r", "\x1b[A"]],
		],
		[
			"takes text after two breaks as a paste, a CR closing CR-delimited lines included",
			["a\rb\rc\r", ["<paste:a\rb\rc\r>"]],
		],
		[
			"types a burst drained after an event-loop stall",
			[t => (t.isStalled = () => true), "aa\rbb\rcc", 0, [..."aa\rbb\rcc"]],
		],
		["never treats an escape-bearing read as a burst", ["\x1b[A\rx", 0, ["\x1b[A", "\r", "x"]]],
	]);
});

describe("InputTokenizer keys behind an Enter", () => {
	cases([
		// Enter's handler continues before the keys typed after it arrive.
		[
			"delivers the rest of a read on the next turn, so what Enter opens takes it",
			["\x1b[B\r\x1b[A\x1b[A", ["\x1b[B", "\r"], 0, ["\x1b[B", "\r", "\x1b[A", "\x1b[A"]],
		],
		[
			"keeps reads that arrive meanwhile behind the waiting keys, in order",
			["\x1b[B\r\x1b[A", "x", "\x1b[C", ["\x1b[B", "\r"], 0, ["\x1b[B", "\r", "\x1b[A", "x", "\x1b[C"]],
		],
		// One turn apart: the Enter when its window ended, the text after it.
		[
			"gives an answer typed inside the hold window to what the Enter opened",
			["\r", " more", 9, [], 1, [..."\r more"]],
		],
		[
			"delivers an Enter that ends its read at once, and the next read with it",
			["\x1b[A\r", "\x1b[B", ["\x1b[A", "\r", "\x1b[B"]],
		],
		[
			"lets the terminal's own messages through and starts the wait at the next key",
			[
				`\x1b[B\r${ack(3)}${ack(3)}\x1b[A${ack(3)}`,
				["\x1b[B", "\r", ack(3), ack(3)],
				0,
				["\x1b[B", "\r", ack(3), ack(3), "\x1b[A", ack(3)],
			],
		],
		["flush delivers everything that waited", ["\x1b[A\rab", "c", t => t.flush(), ["\x1b[A", "\r", "a", "b", "c"]]],
		["clear drops what waited", ["\x1b[A\rab", t => t.clear(), 0, ["\x1b[A", "\r"]]],
	]);

	it("waits again at every further Enter", () => {
		const { log, clock, run } = setup();
		const turns: number[] = [];
		const schedule = clock.schedule.bind(clock);
		clock.schedule = (ms, fn) =>
			schedule(ms, () => {
				turns.push(log.length);
				fn();
			});
		run("\x1b[A\ra\x1b[13ub", "c", ["\x1b[A", "\r"], 0, ["\x1b[A", "\r", "a", "\x1b[13u", "b", "c"]);
		// Two turns: one after the first Enter, one after the kitty-encoded second.
		expect(turns).toEqual([2, 4]);
	});
});

describe("InputTokenizer stalled reply strings", () => {
	const head = "\x1b]5522;type=read:status=DATA;SGVsbG8s";
	const whole = `${head}IHdvcmxk\x1b\\`;
	cases([
		["completes a string whose payload stalls for seconds", [head, 4000, "IHdvcmxk\x1b", "\\", [whole]]],
		["drops the head when a key interrupts it and delivers the key", [head, "\x1b[Aa", ["\x1b[A", "a"]]],
		["replays single keys typed into a stalled head", [head, 200, "h", 200, "i", "\r", ["h", "i", "\r"]]],
		[
			"abandons a silent head, replays typed keys, and still completes a late tail",
			[head, 200, "h", 4999, [], 1, ["h"], "IHdvcmxk\x1b\\", ["h", whole]],
			{ stringAbandonMs: 5000 },
		],
		["abandons on a space typed after a stall", [head, 200, " ", [" "]]],
		["keeps spaces of a streaming reply", [..."\x1bP>|WezTerm 2024\x1b\\", ["\x1bP>|WezTerm 2024\x1b\\"]]],
		[
			"keeps CR/LF format effectors of a DCS reply split across reads",
			[..."\x1bP1+r544e\r\n=787465726d\x1b\\", ["\x1bP1+r544e\r\n=787465726d\x1b\\"]],
		],
		["never types multi-byte payload of a dead transfer", [head, 200, "QUJDREVG", 6000, []]],
		["lets an abandoned head expire so later typing is delivered", [head, 15_001, "hello", [..."hello"]]],
		[
			"discards an oversized unterminated string up to its own terminator",
			[`\x1b]5522;${"a".repeat(100)}`, "zzzz", "tail\x1b\\\x1b]z\x07abc", ["\x1b]z\x07", "a", "b", "c"]],
			{ maxStringBytes: 64 },
		],
	]);
});

describe("InputTokenizer bounds", () => {
	it("cuts a malformed CSI run so one read stays bounded", () => {
		const { log, tokenizer } = setup({ maxCsiBytes: 4096 });
		tokenizer.process(`\x1b[${";".repeat(20_000)}`);
		expect(log[0]!.length).toBeLessThanOrEqual(4097);
		expect(tokenizer.pending).toBe("");
	});

	it("resumes the terminator search across chunks of a long string", () => {
		const { log, run } = setup();
		run("\x1b]5522;type=read;", ...Array<string>(64).fill("a".repeat(4096)), "\x07");
		expect(log).toHaveLength(1);
		expect(log[0]!.endsWith("\x07")).toBe(true);
	});
});
