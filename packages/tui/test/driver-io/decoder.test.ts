import { describe, expect, it } from "bun:test";
import type { InputEvent, MouseEvent } from "../../src/driver/contract";
import { decodeInput, InputDecoder, type InputDecoderOptions } from "../../src/driver/input/decoder";
import { decodeKey, type KeyDecodeContext } from "../../src/driver/input/keys";
import type { TerminalReply } from "../../src/driver/input/replies";
import { FakeClock } from "./fake-clock";

const legacy: KeyDecodeContext = { kitty: false, backspaceIsCtrl: false };
const kitty: KeyDecodeContext = { kitty: true, backspaceIsCtrl: false };

describe("decodeKey: legacy encodings", () => {
	it.each([
		["\r", "enter"],
		["\n", "enter"],
		["\t", "tab"],
		["\x7f", "backspace"],
		["\x08", "backspace"],
		["\x00", "ctrl+space"],
		["\x03", "ctrl+c"],
		["\x1c", "ctrl+\\"],
		["\x1f", "ctrl+_"],
		["\x1b", "escape"],
		[" ", "space"],
		["a", "a"],
		["A", "shift+a"],
		["é", "é"],
		["\x1b[Z", "shift+tab"],
		["\x1b[A", "up"],
		["\x1bOA", "up"],
		["\x1b[1;5C", "ctrl+right"],
		["\x1b[1;2H", "shift+home"],
		["\x1b[6;5~", "ctrl+pageDown"],
		["\x1b[3~", "delete"],
		["\x1b[15~", "f5"],
		["\x1b[13~", "f3"],
		// The legacy modified-Enter form (Shift+Enter in some terminals); bare `CSI 13 ~` stays F3.
		["\x1b[13;2~", "shift+enter"],
		["\x1b[13;5~", "ctrl+enter"],
		["\x1bOP", "f1"],
		["\x1b[[A", "f1"],
		["\x1b[a", "shift+up"],
		["\x1bOa", "ctrl+up"],
		["\x1b[5$", "shift+pageUp"],
		["\x1b[8^", "ctrl+end"],
		["\x1bp", "alt+p"],
		["\x1bP", "alt+shift+p"],
		["\x1b\x7f", "alt+backspace"],
		["\x1b\r", "alt+enter"],
		["\x1b\x01", "ctrl+alt+a"],
		["\x1bB", "alt+left"],
		["\x1bF", "alt+right"],
		["\x1b\x1b[A", "alt+up"],
		["\x1b\x1b[1;5A", "ctrl+alt+up"],
		["\x1b[", "alt+["],
		["\x1bO", "alt+shift+o"],
	])("%j → %s", (seq, expected) => {
		expect(decodeKey(seq, legacy)?.id).toBe(expected);
	});

	it("keeps ESC+B/F as Alt chords under kitty and reads 0x08 as Ctrl+Backspace where configured", () => {
		expect(decodeKey("\x1bB", kitty)?.id).toBe("alt+shift+b");
		expect(decodeKey("\x1bf", kitty)?.id).toBe("alt+f");
		const ctrlBackspace = { kitty: false, backspaceIsCtrl: true };
		expect(decodeKey("\x08", ctrlBackspace)?.id).toBe("ctrl+backspace");
		expect(decodeKey("\x7f", ctrlBackspace)?.id).toBe("backspace");
	});

	it("carries printable text only for unmodified keys", () => {
		expect(decodeKey("A", legacy)).toEqual({ id: "shift+a", kind: "press", raw: "A", text: "A" });
		expect(decodeKey(" ", legacy)?.text).toBe(" ");
		expect(decodeKey("\x1bp", legacy)?.text).toBeUndefined();
		expect(decodeKey("\r", legacy)?.text).toBeUndefined();
	});
});

describe("decodeKey: kitty keyboard protocol and modifyOtherKeys", () => {
	it.each([
		["\x1b[99;5u", "ctrl+c"],
		["\x1b[27u", "escape"],
		["\x1b[13;2u", "shift+enter"],
		["\x1b[9;2u", "shift+tab"],
		["\x1b[127;3u", "alt+backspace"],
		["\x1b[127;11u", "alt+super+backspace"],
		["\x1b[32;5u", "ctrl+space"],
		["\x1b[97:65;2u", "shift+a"],
		["\x1b[112;7u", "ctrl+alt+p"],
		["\x1b[107::118;5u", "ctrl+k"],
		["\x1b[47::91;5u", "ctrl+/"],
		["\x1b[1089::99;5u", "ctrl+c"],
		["\x1b[1057::99;6u", "ctrl+shift+c"],
		["\x1b[49:33;2u", "!"],
		["\x1b[57400u", "1"],
		["\x1b[57400;129u", "1"],
		["\x1b[57400;133u", "ctrl+end"],
		["\x1b[57410u", "/"],
		["\x1b[57413;5u", "ctrl++"],
		["\x1b[57414u", "enter"],
		["\x1b[57419;3u", "alt+up"],
		["\x1b[57376u", "f13"],
		["\x1b[99;69u", "ctrl+c"],
		["\x1b[3;5~", "ctrl+delete"],
		["\x1b[1;9A", "super+up"],
		["\x1b[27;2;13~", "shift+enter"],
		["\x1b[27;5;105~", "ctrl+i"],
		["\x1b[27;1;127~", "backspace"],
	])("%j → %s", (seq, expected) => {
		expect(decodeKey(seq, kitty)?.id).toBe(expected);
	});

	it.each([
		["\x1b[97u", "a", "press"],
		["\x1b[97;1:2u", "a", "repeat"],
		["\x1b[97;1:3u", "a", "release"],
		["\x1b[3;1:3~", "delete", "release"],
		["\x1b[1;1:2A", "up", "repeat"],
	])("reports event type of %j as %s %s", (seq, id, kind) => {
		expect(decodeKey(seq, kitty)).toMatchObject({ id, kind });
	});

	it.each(["\x1b[99;17u", "\x1b[99;33u", "\x1b[57441;2u", "\x1b[57358u"])(
		"drops %j: hyper, meta, bare modifiers and lock keys bind nothing",
		seq => {
			expect(decodeKey(seq, kitty)).toBeNull();
		},
	);

	it.each([
		["\x1b[97;1;229u", "å"],
		["\x1b[97;9;229u", undefined],
		["\x1b[97:65;2u", "A"],
		["\x1b[97;65u", "A"],
		["\x1b[57404u", "5"],
		["\x1b[57400;133u", undefined],
		["\x1b[27;1;127~", undefined],
	])("takes text of %j from the text field, only without non-shift modifiers: %s", (seq, text) => {
		expect(decodeKey(seq, kitty)?.text).toBe(text);
	});
});

function setup(options: InputDecoderOptions = {}) {
	const clock = new FakeClock();
	const events: InputEvent[] = [];
	const replies: TerminalReply[] = [];
	const decoder = new InputDecoder(
		{ input: event => events.push(event), reply: reply => replies.push(reply) },
		{ clock, ...options },
	);
	const bytes = (text: string) => {
		for (const ch of text) decoder.process(ch);
	};
	const keys = () => events.flatMap(event => (event.type === "key" ? [event.key.id] : []));
	return { clock, decoder, events, replies, bytes, keys };
}

const mouse = (
	row: number,
	col: number,
	button: MouseEvent["button"],
	action: MouseEvent["action"],
	mods: MouseEvent["mods"] = [],
): InputEvent => ({ type: "mouse", mouse: { row, col, button, action, mods } });

describe("InputDecoder: every family, byte by byte", () => {
	it("decodes keys and keeps their raw sequence", () => {
		const { bytes, keys, events } = setup();
		bytes("a\x1b[1;5C\x1b[99;5u\x1b[13;2u\x1bOP\x1b[27;5;106~");
		expect(keys()).toEqual(["a", "ctrl+right", "ctrl+c", "shift+enter", "f1", "ctrl+j"]);
		expect(events[1]).toEqual({ type: "key", key: { id: "ctrl+right", kind: "press", raw: "\x1b[1;5C" } });
	});

	it("delivers a paste whole, and focus in and out", () => {
		const { bytes, events } = setup();
		bytes("\x1b[200~hello\nworld\x1b[201~\x1b[I\x1b[O");
		expect(events).toEqual([
			{ type: "paste", paste: { text: "hello\nworld" } },
			{ type: "focus", focused: true },
			{ type: "focus", focused: false },
		]);
	});

	it("decodes the control bytes tmux extended-keys re-encodes inside a paste, in both formats", () => {
		const { bytes, events } = setup();
		bytes("\x1b[200~one\x1b[106;5utwo\x1b[27;5;106~\x1b[105;5uthree\x1b[77;5u\x1b[49;5u\x1b[201~");
		expect(events).toEqual([{ type: "paste", paste: { text: "one\ntwo\n\tthree\r\x1b[49;5u" } }]);
	});

	it("marks the key that shares a read with the paste before it", () => {
		const { decoder, events, clock } = setup();
		decoder.process("\x1b[200~line one\nline two\x1b[201~\ra");
		decoder.process("\r");
		clock.advance(100);
		expect(
			events.map(event => (event.type === "key" ? [event.key.id, event.key.afterPaste === true] : event.type)),
		).toEqual(["paste", ["enter", true], ["a", false], ["enter", false]]);
	});

	it("marks the Enter a raw multi-line burst carries", () => {
		const { decoder, events } = setup();
		decoder.process("first\nsecond\nthird\r");
		const last = events.at(-1);
		expect(events[0]?.type).toBe("paste");
		expect(last?.type === "key" && last.key.id === "enter" && last.key.afterPaste).toBe(true);
	});

	it("decodes SGR and X10 mouse reports", () => {
		const { bytes, events } = setup();
		bytes("\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<32;11;5M\x1b[<35;12;6M\x1b[<64;1;1M\x1b[<65;1;1M\x1b[<66;1;1M");
		bytes("\x1b[<20;3;4M\x1b[M !!");
		expect(events).toEqual([
			mouse(4, 9, "left", "press"),
			mouse(4, 9, "left", "release"),
			mouse(4, 10, "left", "drag"),
			mouse(5, 11, "none", "move"),
			mouse(0, 0, "wheel-up", "press"),
			mouse(0, 0, "wheel-down", "press"),
			mouse(0, 0, "wheel-left", "press"),
			mouse(3, 2, "left", "press", ["shift", "ctrl"]),
			mouse(0, 0, "left", "press"),
		]);
	});

	it("surfaces TSP messages (APC and ConPTY OSC) with params and the raw body", () => {
		const { bytes, events } = setup();
		bytes('\x1b_tsp;e;{"ev":"theme","dark":true}\x1b\\');
		bytes('\x1b]877;tsp;r;{"r":"hello","v":1}\x07');
		bytes("\x1b_tsp;b;id=abc;c=1;m=1;QUJD\x1b\\");
		expect(events).toEqual([
			{ type: "tsp", verb: "e", params: {}, body: '{"ev":"theme","dark":true}' },
			{ type: "tsp", verb: "r", params: {}, body: '{"r":"hello","v":1}' },
			{ type: "tsp", verb: "b", params: { id: "abc", c: "1", m: "1" }, body: "QUJD" },
		]);
	});

	it.each([
		["stalled tail starting with a space", '\x1b_tsp;;{"ev":"error","msg":"unknown surface', 200, ' s:1"}\x1b\\x'],
		[
			"tail after the string watchdog expires",
			'\x1b_tsp;e;{"ev":"error","msg":"unknow',
			5000,
			'surface s:1"}\x1b\\x',
		],
	])("drops a malformed TSP reply (%s) and keeps the next key", (_name, head, ms, tail) => {
		const { clock, decoder, keys } = setup();
		decoder.process(head);
		clock.advance(ms);
		decoder.process(tail);
		expect(keys()).toEqual(["x"]);
	});

	it("routes every probe reply to its owner and never to input", () => {
		const { bytes, events, replies } = setup();
		const table: [string, TerminalReply][] = [
			["\x1b[?62;4;22c", { type: "da1", attrs: [62, 4, 22] }],
			["\x1b[>1;4000;29c", { type: "da2", params: [1, 4000, 29] }],
			["\x1b[?5u", { type: "kittyKeyboard", flags: 5 }],
			["\x1b[?2026;2$y", { type: "decrpm", mode: 2026, status: 2, dec: true }],
			["\x1b[?997;2n", { type: "colorScheme", dark: false }],
			["\x1b[0n", { type: "dsr", status: 0 }],
			["\x1b[?2;0;800;600S", { type: "graphicsAttribute", item: 2, status: 0, values: [800, 600] }],
			["\x1b[6;18;9t", { type: "windowSize", unit: "cell", height: 18, width: 9 }],
			["\x1b[48;40;120;720;1080t", { type: "inBandResize", rows: 40, cols: 120, heightPx: 720, widthPx: 1080 }],
			["\x1b]11;rgb:1c/1c/1c\x07", { type: "color", index: 11, rgb: { r: 28, g: 28, b: 28 } }],
			["\x1b]10;rgb:ffff/ffff/ffff\x1b\\", { type: "color", index: 10, rgb: { r: 255, g: 255, b: 255 } }],
			["\x1bP>|WezTerm 20240203\x1b\\", { type: "version", version: "WezTerm 20240203" }],
			["\x1b_Gi=31;OK\x1b\\", { type: "kittyGraphics", id: 31, ok: true, message: "OK" }],
			["\x1bP1$r0m\x1b\\", { type: "other", raw: "\x1bP1$r0m\x1b\\" }],
			["\x1bP1+r544e\r\n=787465726d\x1b\\", { type: "other", raw: "\x1bP1+r544e\r\n=787465726d\x1b\\" }],
		];
		for (const [seq] of table) bytes(seq);
		expect(events).toEqual([]);
		expect(replies).toEqual(table.map(([, reply]) => reply));
	});

	it("reads CSI r;c R as a cursor report only while one is pending", () => {
		const { decoder, bytes, replies, keys } = setup();
		bytes("\x1b[1;5R");
		expect(keys()).toEqual(["ctrl+f3"]);
		decoder.cprPending = true;
		bytes("\x1b[12;40R");
		expect(replies).toEqual([{ type: "cpr", row: 12, col: 40 }]);
	});

	it("swallows a DA1 reply split past every timeout", () => {
		const { decoder, clock, events, replies } = setup();
		decoder.process("\x1b[?62");
		clock.advance(200);
		decoder.process(";52c");
		expect(events).toEqual([]);
		expect(replies).toEqual([{ type: "da1", attrs: [62, 52] }]);
	});

	it("never types an OSC 11 reply that a key interrupts", () => {
		const { decoder, keys, events } = setup();
		decoder.process("\x1b]11;rgb:ff");
		decoder.process("\x1b[A");
		expect(keys()).toEqual(["up"]);
		expect(events).toHaveLength(1);
	});
});

describe("InputDecoder: win32-input-mode records", () => {
	const record = (vk: number, sc: number, uc: number, down: number, state: number, repeat = 1) =>
		`\x1b[${vk};${sc};${uc};${down};${state};${repeat}_`;
	const relay = (text: string) => [...text].map(ch => record(0, 0, ch.charCodeAt(0), 1, 0)).join("");

	function win32(options: InputDecoderOptions = {}) {
		const harness = setup(options);
		harness.decoder.win32 = true;
		return harness;
	}

	it("keeps Enter chords distinct and drops releases and bare modifiers", () => {
		const { decoder, keys, clock } = win32();
		for (const [vk, sc, uc, down, state] of [
			[13, 28, 13, 1, 0],
			[13, 28, 13, 0, 0],
			[13, 28, 13, 1, 16],
			[13, 28, 10, 1, 8],
			[74, 36, 10, 1, 8],
			[16, 42, 0, 1, 16],
		]) {
			decoder.process(record(vk!, sc!, uc!, down!, state!));
		}
		// The chords after the first Enter arrive on the turns after it.
		clock.advance(0);
		expect(keys()).toEqual(["enter", "shift+enter", "ctrl+enter", "ctrl+j"]);
	});

	it("decodes text, Alt and Ctrl chords, navigation and AltGr", () => {
		const { decoder, keys } = win32();
		const table: [number, number, number, number, string][] = [
			[65, 30, 97, 0, "a"],
			[65, 30, 65, 16, "shift+a"],
			[67, 46, 3, 8, "ctrl+c"],
			[66, 48, 98, 2, "alt+b"],
			[80, 25, 16, 24, "ctrl+shift+p"],
			[9, 15, 9, 16, "shift+tab"],
			[8, 14, 8, 2, "alt+backspace"],
			[27, 1, 27, 0, "escape"],
			[38, 72, 0, 264, "ctrl+up"],
			[116, 63, 0, 0, "f5"],
			[81, 16, 64, 9, "@"],
		];
		for (const [vk, sc, uc, state] of table) decoder.process(record(vk, sc, uc, 1, state));
		expect(keys()).toEqual(table.map(row => row[4]));
	});

	it("joins surrogate halves and repeats auto-repeated keys", () => {
		const { decoder, keys } = win32();
		decoder.process(record(231, 0, 0xd83d, 1, 0));
		decoder.process(record(231, 0, 0xde00, 1, 0));
		decoder.process(record(65, 30, 97, 1, 0, 3));
		expect(keys()).toEqual(["😀", "a", "a", "a"]);
	});

	it("reassembles escape sequences relayed one record per byte, across reads", () => {
		const { decoder, keys, events, clock } = win32();
		for (const ch of relay("\x1b[1;3A")) decoder.process(ch);
		decoder.process(relay('\x1b]877;tsp;e;{"a":1}\x07'));
		decoder.process(relay("\x1b"));
		clock.advance(100);
		expect(keys()).toEqual(["alt+up", "escape"]);
		expect(events.filter(event => event.type === "tsp")).toEqual([
			{ type: "tsp", verb: "e", params: {}, body: '{"a":1}' },
		]);
	});

	it("treats record-encoded paste markers as framing", () => {
		const { decoder, events } = win32();
		decoder.process(relay("\x1b[200~a"));
		decoder.process(record(13, 28, 13, 1, 0) + relay("b\x1b[201~"));
		expect(events).toEqual([{ type: "paste", paste: { text: "a\rb" } }]);
	});

	it("types the characters of records inside a literal bracketed paste, split anywhere", () => {
		const press = (vk: number, sc: number, uc: number, state = 0) =>
			record(vk, sc, uc, 1, state) + record(vk, sc, uc, 0, state);
		const held = (vk: number, sc: number, flag: number, keys: string) =>
			record(vk, sc, 0, 1, flag) + keys + record(vk, sc, 0, 0, 0);
		const shift = (keys: string) => held(16, 42, 16, keys);
		const ctrl = (keys: string) => held(17, 29, 8, keys);
		// What ConPTY synthesizes for pasted text: real keys with modifiers, LF as Ctrl+Enter (or
		// Ctrl+J on other layouts), relayed units for CJK and surrogate halves, Alt+Numpad for é.
		const body =
			shift(press(68, 32, 68, 16)) +
			shift(press(186, 39, 58, 16)) +
			press(220, 43, 92) +
			press(13, 28, 13) +
			ctrl(press(13, 28, 10, 8)) +
			ctrl(press(74, 36, 10, 8)) +
			relay("中文") +
			press(231, 0, 0xd83d) +
			press(231, 0, 0xde00) +
			record(18, 56, 0, 1, 2) +
			press(96, 82, 0, 2) +
			press(98, 80, 0, 2) +
			press(99, 81, 0, 2) +
			press(99, 81, 0, 2) +
			record(18, 56, 233, 0, 0);
		const input = `\x1b[200~${body}\x1b[201~`;
		for (let at = 0; at < input.length; at++) {
			const { decoder, events } = win32();
			decoder.process(input.slice(0, at));
			decoder.process(input.slice(at));
			expect(events).toEqual([{ type: "paste", paste: { text: "D:\\\r\n\n中文😀é" } }]);
		}
	});

	it("caps a repeated record at the paste byte limit, and keeps record-shaped text the records relayed", () => {
		const capped = win32({ pasteByteLimit: 8 });
		capped.decoder.process(`\x1b[200~${record(65, 30, 97, 1, 0, 65535)}\x1b[201~`);
		expect(capped.events).toEqual([{ type: "paste", paste: { text: "aaaaaaaa" } }]);
		const { decoder, events } = win32();
		const literal = record(65, 30, 97, 1, 0);
		decoder.process(relay(`\x1b[200~${literal}\x1b[201~`));
		expect(events).toEqual([{ type: "paste", paste: { text: literal } }]);
	});

	it("keeps Win32 Backspace before direct text or paste in the same read", () => {
		const { decoder, keys } = win32();
		const backspace = record(8, 14, 8, 1, 0) + record(8, 14, 8, 0, 0);
		decoder.process("chon");
		decoder.process(backspace);
		decoder.process(new TextEncoder().encode(`${backspace}ọn`));
		expect(keys()).toEqual(["c", "h", "o", "n", "backspace", "backspace", "ọ", "n"]);
		const paste = win32();
		paste.decoder.process(record(8, 14, 8, 1, 0) + "\x1b[200~ọn\x1b[201~");
		expect(paste.events.map(event => event.type)).toEqual(["key", "paste"]);
	});

	it("still decodes direct terminal replies and keys while records are on", () => {
		const { decoder, replies, keys } = win32();
		decoder.process("\x1b[?1;2c\x1b[A");
		expect(replies).toEqual([{ type: "da1", attrs: [1, 2] }]);
		expect(keys()).toEqual(["up"]);
	});
});

it("decodeInput decodes held bytes at once, a lone escape included", () => {
	const ids = (events: InputEvent[]) => events.map(event => (event.type === "key" ? event.key.id : event.type));
	expect(ids(decodeInput("a\x1b[A\x1b"))).toEqual(["a", "up", "escape"]);
	expect(decodeInput("\x1b[200~x\x1b[201~")).toEqual([{ type: "paste", paste: { text: "x" } }]);
	expect(ids(decodeInput("\x1b[99;5u", { kitty: true }))).toEqual(["ctrl+c"]);
});
