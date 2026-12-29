import { describe, expect, test } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import type { RichTextAtom, RichTextPart } from "@oh-my-pi/pi-wire";
import { createPromptActionAutocompleteProvider } from "../src/autocomplete/prompt-actions";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { Composer } from "../src/ui/composer";
import { key, sendKey, settle } from "./ui/composer/harness";

const secret = { type: "secret", id: "deploy" } as const;
const ephemeral = { type: "secret", id: "paste-1", ephemeral: true, n: 1 } as const;
const image = { type: "image", mimeType: "image/png", data: "AAAA" } as const;

/** The prompt's real provider, without the unified mention engine, so `#N` goes straight to GitHub refs. */
function promptProvider() {
	const noop = () => {};
	return createPromptActionAutocompleteProvider({
		commands: [],
		basePath: process.cwd(),
		keybindings: KeybindingsManager.inMemory(),
		copyCurrentLine: noop,
		copyPrompt: noop,
		undo: noop,
		moveCursorToMessageEnd: noop,
		moveCursorToMessageStart: noop,
		moveCursorToLineStart: noop,
		moveCursorToLineEnd: noop,
	});
}

function edit(composer: Composer, from: number, to: number, text: string, cursor = from + text.length): void {
	bubbleEvent(pathTo([composer.node], composer.field), {
		type: "edit",
		key: "",
		from,
		to,
		text,
		cursor,
		len: composer.text().length,
	});
}

describe("structured composer drafts", () => {
	test("a hosted model shows its own logo without replacing the draft glyph or copied selector", () =>
		createRoot(dispose => {
			const composer = new Composer({ symbol: () => "\u{f0001}" });
			const neon = { type: "model", selector: "stencil/google/gemini-4-neon", name: "Neon" } as const;
			composer.setRichText(["ask ", neon]);
			const text = "ask \u{f0001} Neon";
			expect(composer.field.props()).toMatchObject({
				text,
				decor: [
					{ from: 4, to: text.length, leadingIcon: "provider:gemini", plain: `^${neon.selector}`, richAtom: neon },
				],
			});
			dispose();
		}));

	test("edits one chip by its range, not by its label, and undo restores its exact payload", () =>
		createRoot(dispose => {
			const composer = new Composer({ symbol: () => "M" });
			const a: RichTextAtom = { type: "model", name: "same", selector: "vendor/one" };
			const b: RichTextAtom = { type: "model", name: "same", selector: "vendor/two" };
			composer.setRichText(["M same ", a, " ", b]);
			const [first, second] = composer.chipRanges();
			const clipped = composer.sliceRichText(second!.from + 1, second!.to - 1);
			expect(clipped).toEqual([b]);
			edit(composer, first!.from + 1, first!.from + 2, "replacement");
			expect(composer.richText()).toEqual(["M same replacement ", b]);
			composer.undo();
			expect(composer.richText()).toEqual(["M same ", a, " ", b]);
			edit(composer, first!.from + 1, second!.to - 1, "both");
			expect(composer.richText()).toEqual(["M same both"]);
			dispose();
		}));

	test("relabels repeated chips across a symbol change and recalls each exact payload", () =>
		createRoot(dispose => {
			const composer = new Composer({ symbol: () => "🔒" });
			const first = { type: "model", selector: "provider/one", name: "same" } as const;
			const second = { ...first, selector: "provider/two" };
			const rich = ["🔒 same ", first, " ", second, " tail"] as const;
			composer.setRichText(rich);
			const atom = composer.chipRanges()[1]!;
			composer.setCursor(atom.from);
			sendKey(composer.node, composer.field, key("\x1b[C"));
			expect(composer.cursor()).toBe(atom.to);
			composer.relabel(() => "secure");
			expect(composer.text()).toBe("🔒 same secure same secure same tail");
			expect(composer.cursor()).toBe("🔒 same secure same secure same".length);
			sendKey(composer.node, composer.field, key("\x1b[D"));
			expect(composer.cursor()).toBe(composer.chipRanges()[1]!.from);
			sendKey(composer.node, composer.field, key("\x1b[3~"));
			expect(composer.richText()).toEqual(["🔒 same ", first, "  tail"]);
			composer.undo();
			composer.clearDraft();
			sendKey(composer.node, composer.field, key("\x1b[A"));
			expect(composer.richText()).toEqual(rich);
			expect(composer.text()).toBe("🔒 same secure same secure same tail");
			dispose();
		}));

	test("accepts a skill beside two existing chips without matching their equal labels", () =>
		createRoot(async dispose => {
			const before = { type: "model", selector: "provider/one", name: "same" } as const;
			const after = { ...before, selector: "provider/two" };
			const composer = new Composer({
				autocomplete: {
					getSuggestions: () => ({ items: [{ value: "/skill:review" }], prefix: "/rev" }),
					applyCompletion(lines, line, col, item, prefix) {
						const at = col - prefix.length;
						const current = lines[line]!;
						const insert = `${item.value} `;
						return {
							lines: lines.with(line, current.slice(0, at) + insert + current.slice(col)),
							cursorLine: line,
							cursorCol: at + insert.length,
						};
					},
				},
			});
			composer.setRichTextParser({
				resolveSkill: name => (name === "review" ? "/skills/review/SKILL.md" : undefined),
			});
			composer.setRichText([before, " /re", after]);
			composer.setCursor(composer.chipRanges()[1]!.from);
			sendKey(composer.node, composer.field, key("v"));
			await settle();
			sendKey(composer.node, composer.field, key("\t"));
			expect(composer.richText()).toEqual([
				before,
				" ",
				{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
				" ",
				after,
			]);
			composer.undo();
			expect(composer.richText()).toEqual([before, " /rev", after]);
			dispose();
		}));

	test("submits and recalls ephemeral structure, but stores no ephemeral identity or glyph in plain history", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const persisted: string[] = [];
			const submitted: (readonly RichTextPart[])[] = [];
			composer.setHistory([], text => persisted.push(text));
			composer.onSubmit = (text, rich) => {
				submitted.push(rich);
				composer.addToHistory(text);
			};
			const wrapped: RichTextAtom = { type: "paste", n: 1, wrapped: true, content: ["curl ", ephemeral, " -v"] };
			composer.setRichText([wrapped]);
			expect(composer.chips().map(chip => chip.data.type)).toEqual(["paste"]);
			composer.submit();
			expect(submitted).toEqual([[wrapped]]);
			expect(persisted).toEqual(["curl  -v"]);
			sendKey(composer.node, composer.field, key("\x1b[A"));
			expect(composer.richText()).toEqual([wrapped]);
			dispose();
		}));

	test("cuts partial chips structurally and remaps sparse image clipboard slots without guessing from plain markers", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.setRichText(["[Image #3] ", { type: "image", n: 3 }, " ", secret], [undefined, undefined, image]);
			const [picture, lock] = composer.chipRanges();
			expect(picture?.data).toEqual({ type: "image", n: 1 });
			composer.field.fieldSelection!.anchor = picture!.from + 1;
			composer.setCursor(lock!.to);
			const cut = composer.cutSelection();
			expect(cut).toEqual({ richText: [{ type: "image", n: 1 }, " ", secret], images: [image] });
			expect(composer.richText()).toEqual(["[Image #3] "]);
			composer.insertRichText(cut!.richText, cut!.images);
			expect(composer.richText()).toEqual(["[Image #3] ", { type: "image", n: 1 }, " ", secret]);
			expect(composer.pendingImages).toEqual([image]);
			composer.undo();
			composer.undo();
			expect(composer.pendingImages).toEqual([image]);
			expect(composer.richText()).toEqual(["[Image #3] ", { type: "image", n: 1 }, " ", secret]);
			const target = new Composer();
			target.attachImage({ ...image, data: "BBBB" });
			target.insertRichText(cut!.richText, cut!.images);
			expect(target.richText()).toEqual([{ type: "image", n: 1 }, " ", { type: "image", n: 2 }, " ", secret]);
			dispose();
		}));

	test("native Send keeps submitted atoms when the payload is the displayed draft", () =>
		createRoot(dispose => {
			const draft = [secret, " ", { type: "image", n: 1 }] as const;
			const submitted: (readonly RichTextPart[])[] = [];
			const composer = new Composer({ onSubmit: (_text, rich) => submitted.push(rich) });
			composer.setRichText(draft, [image]);
			const text = composer.text();
			composer.field.handlers.onSend?.(text, { type: "send", key: "input", text });
			expect(submitted).toEqual([draft]);
			expect(composer.pendingImages).toEqual([image]);
			dispose();
		}));

	test("a failed earlier load leaves the remaining video attached and numbered at submission", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const lost = composer.beginAttachment("image");
			const video = composer.beginAttachment("video");
			let submission: { text: string; rich: readonly RichTextPart[]; images: readonly string[] } | undefined;
			composer.onSubmit = (text, rich) => {
				submission = { text, rich, images: composer.pendingImages.map(({ data }) => data) };
			};
			composer.submit();
			lost.fail();
			expect(submission).toBeUndefined();
			video.land(image, { w: 10, h: 20 }, "/tmp/video.png");
			expect(submission).toEqual({
				text: '<VID id="1" size="10x20" path="/tmp/video.png"/> ',
				rich: [{ type: "video", n: 1, dims: { w: 10, h: 20 }, link: "/tmp/video.png" }, " "],
				images: [image.data],
			});
			dispose();
		}));

	test("Vim yanks and puts structured secret atoms without copying their display glyphs", () =>
		createRoot(dispose => {
			const composer = new Composer({ vim: true });
			composer.setRichText([secret, " tail"]);
			const copied: string[] = [];
			composer.onYank = text => copied.push(text);
			for (const raw of ["\x1b", "0", "y", "l", "p"]) sendKey(composer.node, composer.field, key(raw));
			expect(copied).toEqual(["@s:deploy"]);
			expect(composer.richText()).toEqual([secret, secret, " tail"]);
			sendKey(composer.node, composer.field, key("u"));
			expect(composer.richText()).toEqual([secret, " tail"]);
			sendKey(composer.node, composer.field, key("\x12"));
			expect(composer.richText()).toEqual([secret, secret, " tail"]);
			dispose();
		}));

	test("pasting a copied paste chip renumbers it past existing chips and drops unbacked JSON-only images", () =>
		createRoot(dispose => {
			const composer = new Composer();
			composer.insertTextAttachment("first block", { wrapped: true });
			composer.insertRichText([{ type: "paste", n: 1, wrapped: true, content: "copied block" }], []);
			expect(composer.richText()).toEqual([
				{ type: "paste", n: 1, wrapped: true, content: "first block" },
				" ",
				{ type: "paste", n: 2, wrapped: true, content: "copied block" },
			]);
			composer.insertRichText([" ", { type: "image", n: 1 }, "tail"], []);
			expect(composer.richText()).toEqual([
				{ type: "paste", n: 1, wrapped: true, content: "first block" },
				" ",
				{ type: "paste", n: 2, wrapped: true, content: "copied block" },
				" tail",
			]);
			expect(composer.pendingImages).toEqual([]);
			dispose();
		}));

	test("never offers a GitHub reference for the number in a chip's own label", () =>
		createRoot(async dispose => {
			const composer = new Composer({ autocomplete: promptProvider() });
			composer.setRichText(["see ", { type: "image", n: 1 }], [image]);
			sendKey(composer.node, composer.field, key("x"));
			sendKey(composer.node, composer.field, key("\x7f"));
			await settle();
			expect(composer.text()).toEndWith("#1");
			expect(composer.completing()).toBe(false);
			// The chip's digits followed by typed ones still read as one `#12` token.
			sendKey(composer.node, composer.field, key("2"));
			await settle();
			expect(composer.completing()).toBe(false);
			// A reference the user typed after the chip still completes.
			for (const raw of " #7") sendKey(composer.node, composer.field, key(raw));
			await settle();
			expect(composer.completing()).toBe(true);
			dispose();
		}));
});
