import { describe, expect, it } from "bun:test";
import { normalizeIconProps, normalizeIconSpans, normalizeIconText } from "@oh-my-pi/pi-tui/native/icons";
import type { TspSpan } from "@oh-my-pi/pi-wire";

describe("native icon normalization", () => {
	it("does not turn noncharacters or lone surrogates into icons", () => {
		const spans: readonly TspSpan[] = [
			{ t: "" },
			{ t: "plain ascii" },
			// Boundary codepoints immediately outside the three PUA ranges, plus lone surrogates.
			{ t: "\uDFFF\uF900\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}\uDB80x\uDC00\uDBFF" },
		];
		expect(normalizeIconSpans(spans)).toBe(spans);
		expect(normalizeIconText("\u{FFFFE}")).toBe("\u{FFFFE}");
	});

	it("normalizes BMP, Plane 15, and Plane 16 PUA runs without splitting surrogate pairs", () => {
		const spans: readonly TspSpan[] = [
			{
				t: "start \uE000\uF8FF\u{F0000}\u{FFFFD}\u{100000}\u{10FFFD} \u{FFFFE} end",
				s: "accent",
				fg: "#ffb366",
			},
		];
		expect(normalizeIconSpans(spans)).toEqual([
			{ t: "start", s: "accent", fg: "#ffb366" },
			{ t: "\uE000\uF8FF\u{F0000}\u{FFFFD}\u{100000}\u{10FFFD}", s: "accent icon", fg: "#ffb366" },
			{ t: "\u{FFFFE} end", s: "accent", fg: "#ffb366" },
		]);

		// Lone high surrogate immediately before a BMP PUA glyph stays in the text span.
		expect(normalizeIconSpans([{ t: "\uDB80\uE000" }])).toEqual([{ t: "\uDB80" }, { t: "\uE000", s: "icon" }]);
		// Lone high surrogate immediately before a valid supplementary PUA pair stays outside the icon span.
		expect(normalizeIconSpans([{ t: "\uDB80\uDB80\uDC00" }])).toEqual([
			{ t: "\uDB80" },
			{ t: "\u{F0000}", s: "icon" },
		]);
	});

	it("trims at most one padding space per icon side across and within spans without mutating untouched spans", () => {
		const untouched: TspSpan = { t: "kept", s: "code" };
		const trailing: TspSpan = { t: "tail", s: "code" };
		const mixed = normalizeIconSpans([
			untouched,
			{ t: "before " },
			{ t: "" },
			{ t: "\uF00C \uE26D  \uF00D   \uF00E" },
			{ t: " after" },
			trailing,
		]);
		expect(mixed).toEqual([
			untouched,
			{ t: "before" },
			{ t: "\uF00C", s: "icon" },
			{ t: "\uE26D", s: "icon" },
			{ t: "\uF00D", s: "icon" },
			{ t: " " },
			{ t: "\uF00E", s: "icon" },
			{ t: "after" },
			trailing,
		]);
		expect(mixed[0]).toBe(untouched);
		expect(mixed[mixed.length - 1]).toBe(trailing);

		// A single-space span consumed by an adjacent icon does not propagate trimming past it.
		expect(normalizeIconSpans([{ t: "\uF00C" }, { t: " " }, { t: " hello" }])).toEqual([
			{ t: "\uF00C", s: "icon" },
			{ t: " hello" },
		]);
		expect(normalizeIconSpans([{ t: "hello " }, { t: " " }, { t: "\uF00C" }])).toEqual([
			{ t: "hello " },
			{ t: "\uF00C", s: "icon" },
		]);
	});

	it("matches space-delimited icon style tokens without duplicating `icon`", () => {
		expect(
			normalizeIconSpans([
				{ t: "\uF00C" },
				{ t: "\uF00C", s: "" },
				{ t: "\uF00C", s: "icon" },
				{ t: "\uF00C", s: "accent icon" },
				{ t: "\uF00C", s: "icon accent" },
				{ t: "\uF00C", s: "a icon b" },
				{ t: "\uF00C", s: "myicon" },
				{ t: "\uF00C", s: "iconic" },
			]).map(span => span.s),
		).toEqual(["icon", "icon", "icon", "accent icon", "icon accent", "a icon b", "myicon icon", "iconic icon"]);
	});

	it("preserves untouched prop identity and omits absent keys when normalizing structured props", () => {
		const nonText = { gap: 1 };
		expect(normalizeIconProps("col", nonText)).toBe(nonText);

		const plainText = { spans: [{ t: "plain" }] };
		expect(normalizeIconProps("text", plainText)).toBe(plainText);

		const card = normalizeIconProps("card", { head: "\uF00C Ready" });
		expect(card).toEqual({ head: [{ t: "\uF00C", s: "icon" }, { t: "Ready" }] });
		expect("meta" in card).toBe(false);

		const item = normalizeIconProps("item", { label: "\uF07B src" });
		expect(item).toEqual({ label: [{ t: "\uF07B", s: "icon" }, { t: "src" }] });
		expect("detail" in item).toBe(false);
		expect("value" in item).toBe(false);

		const kv = normalizeIconProps("kv", { items: [{ k: "\uF017 Time" }] });
		expect(kv).toEqual({ items: [{ k: [{ t: "\uF017", s: "icon" }, { t: "Time" }] }] });

		const table = normalizeIconProps("table", { cols: [{ head: "\uF00C Status" }] });
		expect(table).toEqual({ cols: [{ head: [{ t: "\uF00C", s: "icon" }, { t: "Status" }] }] });
		expect("rows" in table).toBe(false);

		const textLabel = normalizeIconProps("text", { text: "\uF111 Busy", wrap: "word" });
		expect(textLabel).toEqual({ wrap: "word", spans: [{ t: "\uF111", s: "icon" }, { t: "Busy" }] });
		expect("text" in textLabel).toBe(false);
	});
});
