import { describe, expect, it } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { escapeXmlAttribute } from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichText, type RichTextAtom } from "@oh-my-pi/pi-wire";
import {
	buildWireReferenceResolver,
	collectSecretIdsFromRichText,
	compactImageAtoms,
	decodeRichTextClipboardHtml,
	decodeRichTextFromHtml,
	decodeRichTextJson,
	encodeRichTextClipboard,
	expandUnwrappedPastes,
	formatAtomChip,
	legacyTextToRichText,
	type MentionChipHost,
	obfuscateRichText,
	parseTypedRichText,
	richTextFromProviderText,
	richTextToLlmText,
	richTextToMarkdownView,
	richTextToSpans,
	SessionAtomRefs,
	stripAtomRefs,
} from "../src/atoms";
import { buildAtomHovercard } from "../src/ui/transcript/atom-hovercard";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { paintRichTextChips } from "../src/ui/styles/messages/user";
import { htmlToPaste } from "../src/utils/html-paste";

const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
const imageAtom = { type: "image", n: 2, dims: { w: 1, h: 2 } } as const;
const named = { type: "secret", id: "deploy" } as const;
const ephemeral = { type: "secret", id: "e-session", ephemeral: true, n: 4 } as const;

describe("structured RichText", () => {
	it("joins adjacent strings without expanding attached content", () => {
		const md = { type: "md", data: "*c*" } as const;
		const paste = { type: "paste", n: 1, content: ["inside", ["", named]] } as const;
		expect(flattenRichText(["", ["a", ["b"]], md, ["", paste], ["x", "y"]])).toEqual(["ab", md, paste, "xy"]);
	});

	it("compacts media through nested pastes by occurrence without remapping unrelated slots", () => {
		const third = { type: "video", n: 3 } as const;
		const paste = { type: "paste", n: 1, content: [third, imageAtom, { type: "image", n: 9 }] } as const;
		expect(compactImageAtoms([paste, third], 3, { byAppearance: true })).toEqual({
			richText: [
				{ ...paste, content: [{ ...third, n: 1 }, imageAtom, { type: "image", n: 9 }] },
				{ ...third, n: 1 },
			],
			keep: [2, 1],
		});
	});

	it("puts every numbered atom's glyph before its # label", () => {
		const glyphs = new Map([
			["chip.image", "📷"],
			["chip.video", "🎬"],
			["chip.paste", "📄"],
			["chip.secret", "🔒"],
		]);
		const spans = richTextToSpans(
			[imageAtom, { type: "video", n: 3 }, { type: "paste", n: 1, content: "attached" }, ephemeral],
			{ symbols: key => glyphs.get(key) ?? "" },
		);
		expect(spans.map(span => span.t)).toEqual(["📷 #2", "🎬 #3", "📄 #1", "🔒 #4"]);
	});

	it("marks only the actual chip, including after a UTF-16 surrogate pair", () => {
		const symbols = (key: string) => (key === "chip.secret" ? "🔒" : "?");
		const before = "😀 🔒 #deploy is literal: ";
		const { text, marks, termChips } = richTextToMarkdownView([before, named], { symbols });
		expect(marks).toHaveLength(1);
		expect(marks[0]).toMatchObject({ t: "🔒 #deploy", from: before.length, to: text.length });
		expect(termChips[0]).toMatchObject({ from: before.length, to: text.length });
	});
});

describe("structured RichText clipboard", () => {
	const paste = { type: "paste", n: 1, wrapped: true, content: ["inner ", named, " ", imageAtom, ephemeral] } as const;
	const rich = [
		"  first & <angle>\n",
		{ type: "md", data: "**styled**" },
		paste,
		{ type: "video", n: 1, blob: "video-ref" },
		{ type: "model", selector: "provider/id:high", name: 'Model "X"', agent: "m1" },
		{ type: "skill", name: "ops/check", path: "/tmp/check/SKILL.md" },
		{ type: "mention", url: "git://branch/dev", category: "vcs", label: "dev" },
		"\n end  ",
	] satisfies RichText;

	it("round-trips mixed and nested atoms while keeping bytes exclusively in HTML", () => {
		const clip = encodeRichTextClipboard(rich, [undefined, image]);
		expect(clip.text).toBe(
			"  first & <angle>\n**styled**inner @s:deploy ^provider/id:high/skill:ops/checkgit://branch/dev\n end  ",
		);
		expect(clip.richtextJson).not.toContain(image.data);
		expect(clip.html).toContain(`data:image/png;base64,${image.data}`);
		expect(decodeRichTextJson(clip.richtextJson)).toEqual(rich);
		expect(decodeRichTextFromHtml(clip.html)).toEqual(rich);
		const parsed = decodeRichTextClipboardHtml(clip.html);
		expect(parsed?.images[0]).toBeUndefined();
		expect(parsed?.images[1]).toEqual(image);
		const htmlPaste = htmlToPaste(clip.html);
		expect(htmlPaste?.richText).toEqual(rich);
		expect(htmlPaste?.images?.[1]).toEqual(image);
		expect(htmlPaste?.[1]).toEqual(image);
	});

	it.each([
		{ type: "secret", id: "deploy", value: "private-value" },
		{ type: "secret", id: "deploy", ref: "ABCDEF" },
		{ type: "secret", id: "u/escape" },
		{ type: "image", n: 2, dims: { w: 0, h: 1 } },
		{ type: "image", n: 2, dims: { w: 1, h: 1, data: "hidden" } },
		{ type: "video", n: 2, blob: [] },
		{ type: "model", name: "x", selector: "p/id", agent: {} },
		{ type: "skill", name: "ops/check", path: "javascript:example" },
		{ type: "mention", url: "https://bad.example", category: "chat", label: "x" },
		{ type: "mention", url: "agent://a", category: "chat", label: "x", agent: "b" },
	])("rejects malformed nested payload %j in both flavors", invalid => {
		const part = { type: "paste", n: 1, content: ["sibling", [invalid]] };
		const html = `<span data-omp-atom="${escapeXmlAttribute(JSON.stringify(part))}">fallback</span>`;
		const valid = encodeRichTextClipboard(named).html;
		expect(decodeRichTextJson(JSON.stringify({ v: 1, parts: [named, part] }))).toBeUndefined();
		expect(decodeRichTextFromHtml(valid + html)).toBeUndefined();
	});
});

describe("parser and secret projections", () => {
	const card = "🧪 FLAKY: Fix flaky park tests";
	it.each<[string, MentionChipHost]>([
		["session://abc", { sessionTitle: () => card }],
		["agent://4812", { peerTitle: () => card }],
	])("names %s by its card-form title, keeping the title's own icon", (url, mentionHost) => {
		const atom = parseTypedRichText(url, { mentionHost })[0];
		if (!atom || typeof atom === "string" || atom.type !== "mention") throw new Error("Expected mention");
		expect(formatAtomChip(atom, () => "default").label).toBe(card);
	});

	describe("tern://omp chat links", () => {
		const id = "01a2a70a-9a26-74e4-a4c8-7e60e8fa3787";
		const ternLink = (file: string) => `tern://omp?v=1&pane=302&session=${encodeURIComponent(`/home/me/${file}`)}`;
		const link = ternLink(`2026-12-24T07-53-39-622Z_${id}.jsonl`);
		const known: MentionChipHost = { sessionTitle: key => (key === id ? "Local title" : undefined) };
		const chip = (label: string) => expect.objectContaining({ type: "mention", url: `session://${id}`, link, label });

		it("become session mentions that keep the link, bare or titled, with the text around them", () => {
			expect(parseTypedRichText(`see ${link}, then`, { mentionHost: known })).toEqual([
				"see ",
				chip("Local title"),
				", then",
			]);
			expect(parseTypedRichText(`[1] and [ Pasted [WIP] (x)](${link}).`, { mentionHost: known })).toEqual([
				"[1] and ",
				chip("Local title"),
				".",
			]);
		});

		it("keep the whole link for the agent, under the pasted title, when this machine has no title for the session", () => {
			const titled = parseTypedRichText(`[ Pasted [WIP] \\] (x)](${link})`);
			expect(titled).toMatchObject([{ type: "mention", url: link, label: "Pasted [WIP] ] (x)" }]);
			expect(richTextToLlmText(titled)).toBe(link);
			expect(decodeRichTextJson(encodeRichTextClipboard(titled).richtextJson)).toEqual(titled);
			expect(parseTypedRichText(link)).toMatchObject([{ url: link, label: id.slice(0, 8) }]);
		});

		it("read the session id from a Windows path", () => {
			const windows = `tern://omp?session=${encodeURIComponent(`C:\\s\\2026-12-24T07-53-39-622Z_${id}.jsonl`)}`;
			expect(parseTypedRichText(windows, { mentionHost: known })).toMatchObject([{ url: `session://${id}` }]);
		});

		it("are refused from the clipboard on a mention of anything but their own session", () => {
			const mention = { type: "mention", category: "chat", label: "x", link } as const;
			for (const url of ["session://other", "git://status"])
				expect(decodeRichTextJson(encodeRichTextClipboard([{ ...mention, url }]).richtextJson)).toBeUndefined();
		});

		it("stay text when the file name records no session id", () => {
			for (const text of [ternLink("notes_current.jsonl"), "tern://omp?v=1&pane=302"])
				expect(parseTypedRichText(text, { mentionHost: known })).toEqual([text]);
		});

		it("carry the Tern link as their target, reach the model as session://, and survive a rich copy", () => {
			const rich = parseTypedRichText(link, { mentionHost: known });
			expect(richTextToSpans(rich)[0]?.href).toBe(link);
			const { text, termChips } = richTextToMarkdownView(rich);
			const theme = loadThemeSync("dark");
			expect(paintRichTextChips(theme, text, termChips, true)).toContain(`;${link}`);
			expect(paintRichTextChips(theme, text, termChips, false)).not.toContain(link);
			expect(richTextToLlmText(rich)).toBe(`session://${id}`);
			expect(decodeRichTextJson(encodeRichTextClipboard(rich).richtextJson)).toEqual(rich);
		});
	});

	it("names a session:// mention that selects turns by the session's title", () => {
		const [atom] = parseTypedRichText("session://abc?turns=3", {
			mentionHost: { sessionTitle: id => (id === "abc" ? "Auth debug" : undefined) },
		});
		expect(atom).toMatchObject({ url: "session://abc?turns=3", label: "Auth debug" });
	});

	it("does not bind an unresolved secret, skill, model, or host URL", () => {
		const text = "@s:unknown ^o/m /skill:unknown git://branch/unknown";
		expect(parseTypedRichText(text, { resolveMention: () => undefined })).toEqual([text]);
		const result = parseTypedRichText("@s:deploy ^o/m, /skill:ops/check", {
			resolveSecret: id => id === "deploy",
			resolveModel: selector => (selector === "o/m" ? { selector, name: "Preferred" } : undefined),
			resolveSkill: name => (name === "ops/check" ? "/tmp/check/SKILL.md" : undefined),
		});
		expect(result).toEqual([
			named,
			" ",
			{ type: "model", selector: "o/m", name: "Preferred" },
			", ",
			{
				type: "skill",
				name: "ops/check",
				path: "/tmp/check/SKILL.md",
			},
		]);
	});

	it("keeps a mention URL's unbalanced closing brackets outside the chip and its own inside", () => {
		const parts = parseTypedRichText("[see git://branch/dev] and git://branch/main}. git://diff/stash@{0}]", {});
		expect(parts.filter(part => typeof part !== "string").map(part => part.type === "mention" && part.url)).toEqual([
			"git://branch/dev",
			"git://branch/main",
			"git://diff/stash@{0}",
		]);
		expect(parts.at(-1)).toBe("]");
	});

	it("masks a stale placeholder in clipboard and legacy display without replaying it", () => {
		const raw = "left $$FORMER_BADC0DE:U$$ right";
		const projected = richTextFromProviderText(raw);
		const body = { type: "secret", id: "", ref: "FORMER_BADC0DE:U" } as const;
		expect(projected).toEqual(["left ", body, " right"]);
		expect(legacyTextToRichText(raw)).toEqual(flattenRichText(projected));
		expect(richTextToLlmText(projected)).toBe("left  right");
		expect(encodeRichTextClipboard(projected).text).toBe("left  right");
	});

	it("sends recognized scanner refs only with their original obfuscator", () => {
		const value = "scanner-value-T97H";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: value }], "K".repeat(43));
		const token = obfuscator.obfuscate(value);
		const rich = richTextFromProviderText(token, obfuscator);
		expect(richTextToLlmText(rich, { obfuscator })).toBe(token);
		expect(richTextToLlmText(rich)).toBe("");
		expect(encodeRichTextClipboard(rich).richtextJson).not.toContain(value);
	});

	it("obfuscates nested paste text and mention URL metadata without retaining the value", () => {
		const value = "sample-private-string-47";
		const obfuscator = new SecretObfuscator([], "K".repeat(43));
		const token = obfuscator.registerNamedSecret(named.id, value);
		const mention: RichTextAtom = { type: "mention", url: `ssh://${value}@host`, category: "ssh", label: value };
		const masked = obfuscateRichText(
			{ type: "paste", n: 1, wrapped: true, content: [mention, " ", { type: "md", data: value }] },
			obfuscator,
		);
		const clip = encodeRichTextClipboard(masked);
		expect(clip.richtextJson).not.toContain(value);
		expect(clip.text).toBe("ssh://@s:deploy@host @s:deploy");
		expect(collectSecretIdsFromRichText(masked)).toEqual(new Set([named.id]));
		expect(richTextToLlmText(masked, { obfuscator })).toBe(`<ATT id="1">\nssh://${token}@host ${token}\n</ATT>`);
	});

	it("reads legacy and XML media/model tags without teaching those encodings to typed input", () => {
		const text =
			'[Image #1, 15x20] attachment://1 [Video #2] <model agent="m7" name="A &amp; B"/> git://commit/deadbeef.';
		expect(legacyTextToRichText(text, { imageCount: 1, selectorFor: () => "provider/id" })).toEqual([
			{ type: "image", n: 1, dims: { w: 15, h: 20 } },
			" [Video #2] ",
			{ type: "model", selector: "provider/id", agent: "m7", name: "A & B" },
			" ",
			{ type: "mention", category: "vcs", url: "git://commit/deadbeef", label: "deadbee" },
			".",
		]);
		const xml = '<IMG id="1" size="15x20" path="/tmp/a.png"/> <MDL id="7" agent="m7" name="A &amp; B"/>';
		expect(legacyTextToRichText(xml, { imageCount: 1, selectorFor: () => "provider/id" })).toEqual([
			{ type: "image", n: 1, dims: { w: 15, h: 20 }, link: "/tmp/a.png" },
			" ",
			{ type: "model", selector: "provider/id", agent: "m7", name: "A & B" },
		]);
		expect(parseTypedRichText('[Image #1] <model agent="m7" name="A"/>')).toEqual([
			'[Image #1] <model agent="m7" name="A"/>',
		]);
	});

	it("expands unwrapped temporary pastes while preserving real wrapped attachments and nested secrets", () => {
		const rich = [
			"prefix ",
			{ type: "paste", n: 1, content: ["line1 ", named, "\nline2"] },
			" and ",
			{ type: "paste", n: 2, wrapped: true, content: ["kept ", { type: "paste", n: 3, content: "inner" }] },
		] as const;
		expect(expandUnwrappedPastes(rich)).toEqual([
			"prefix line1 ",
			named,
			"\nline2 and ",
			{ type: "paste", n: 2, wrapped: true, content: ["kept inner"] },
		]);
	});

	it("binds branch-wide IMG/VID/ATT/MDL refs, restores model echoes with hovercards, and ignores unknown or forged XML", () => {
		const refs = new SessionAtomRefs();
		const turn1 = refs.bindSubmission(
			[
				"First ",
				{ type: "image", n: 1, dims: { w: 120, h: 80 }, link: "/tmp/one.png" },
				" and ",
				{ type: "paste", n: 1, wrapped: true, content: ["hello ", named] },
			],
			[image],
		);
		const turn2 = refs.bindSubmission(
			[
				"Second ",
				{ type: "image", n: 1, dims: { w: 64, h: 64 } },
				" with ",
				{ type: "model", selector: "anthropic/opus", agent: "m1", name: "Opus" },
			],
			[image],
		);
		expect(richTextToLlmText(turn1.richText!)).toBe(
			'First <IMG id="1" size="120x80" path="/tmp/one.png"/> and <ATT id="1">\nhello @s:deploy\n</ATT>',
		);
		expect(richTextToLlmText(turn2.richText!)).toBe(
			'Second <IMG id="2" size="64x64"/> with <MDL id="1" agent="m1" name="Opus"/>',
		);
		expect(stripAtomRefs(turn2.richText!)).toEqual([
			"Second ",
			{ type: "image", n: 1, dims: { w: 64, h: 64 } },
			" with ",
			{ type: "model", selector: "anthropic/opus", agent: "m1", name: "Opus" },
		]);

		const resolver = buildWireReferenceResolver(
			[
				{ role: "user", content: [{ type: "text", text: "First" }, image], richText: turn1.richText, timestamp: 1 },
				{
					role: "user",
					content: [{ type: "text", text: "Second" }, image],
					richText: turn2.richText,
					timestamp: 2,
				},
			],
			[{ agent: "m1", selector: "anthropic/opus", name: "Opus" }],
		);
		const reply =
			'Compare $$IMG1$$, $$IMG2$$, $$ATT1$$, $$MDL1$$; ignore $$IMG99$$, $$SEC99$$, and <IMG id="99" path="/etc/passwd"/>.';
		const rich = richTextFromProviderText(reply, undefined, resolver);
		const view = richTextToMarkdownView(rich, {
			symbols: key => ({ "chip.image": "📷", "chip.paste": "📄", "mention.model": "⬢" })[key] ?? "🔒",
			hovercard: atom => buildAtomHovercard(atom, { resolver }),
		});
		expect(view.text).toBe(
			'Compare 📷 #1, 📷 #2, 📄 #1, ⬢ Opus; ignore $$IMG99$$, $$SEC99$$, and <IMG id="99" path="/etc/passwd"/>.',
		);
		expect(view.marks).toHaveLength(4);
		expect(view.marks[0]?.hovercard).toMatchObject({ k: "col", c: [{ k: "image" }, { k: "text" }] });
		expect(view.marks[1]?.hovercard).toMatchObject({ k: "col", c: [{ k: "image" }, { k: "text" }] });
		expect(view.marks[2]?.hovercard).toMatchObject({ k: "col", c: [{ k: "text" }, { k: "text" }] });
		expect(view.marks[3]?.hovercard).toMatchObject({ k: "col", c: [{ k: "text" }, { k: "text" }] });
		expect(JSON.stringify(view.marks[2]?.hovercard)).not.toContain("sk_live");
		expect(view.marks[2]?.expansion).toBe("hello @s:deploy");
	});
});
