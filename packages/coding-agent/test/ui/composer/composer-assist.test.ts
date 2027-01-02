/**
 * Composer prose assists over the terminal: the magic-keyword glow (a gradient
 * per enabled keyword, swept on the terminal clock), macOS spelling (typo
 * marks, autocorrect after a completed word, the replacement picker) with
 * Apple's service replaced by a fake backend, chip links and argument hints.
 */
import { describe, expect, mock, test } from "bun:test";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { Settings } from "../../../src/config/settings";
import { MacOSSpellingProvider, type SpellingBackend } from "../../../src/modes/view-model/prompt/macos-spelling";
import { Composer, ComposerChips } from "../../../src/ui/composer";
import { chipHref } from "../../../src/ui/composer/composer";
import { enabledMagicKeywords, magicKeywordDecorator } from "../../../src/ui/composer/magic-keywords";
import { attachSpelling } from "../../../src/ui/composer/spelling";
import { inTerminal, useTruecolorTheme } from "../../helpers/tcodingagen30-composer";
import { settle } from "./harness";

useTruecolorTheme();

const inputRow = (term: TestTerminal) => term.rows().find(line => line.includes("now")) ?? "";
/** Truecolor foregrounds painted on the composer's input row. */
const foregrounds = (term: TestTerminal) => [...inputRow(term).matchAll(/\x1b\[38;2;(\d+;\d+;\d+)m/g)].map(m => m[1]!);

function glowing(settings: Settings, animate?: () => boolean): Composer {
	const composer = new Composer({ text: "please ultrathink now" });
	composer.addDecorator(magicKeywordDecorator(() => enabledMagicKeywords(settings), animate));
	return composer;
}

describe("magic keyword glow", () => {
	test("paints an enabled keyword with its gradient, moving on the terminal clock", () =>
		inTerminal(mount => {
			const term = mount(glowing(Settings.isolated({})));
			const still = foregrounds(term);
			// Ten letters of the keyword, each its own stop, over the plain text color.
			expect(new Set(still).size).toBeGreaterThan(5);
			term.tick(450);
			expect(foregrounds(term)).not.toEqual(still);
		}));

	test("stays plain when the keyword's setting is off, and still without animation", () =>
		inTerminal(mount => {
			const off = mount(glowing(Settings.isolated({ "magicKeywords.ultrathink": false })));
			expect(new Set(foregrounds(off)).size).toBeLessThanOrEqual(2);
			const still = mount(glowing(Settings.isolated({}), () => false));
			const before = foregrounds(still);
			still.tick(450);
			expect(foregrounds(still)).toEqual(before);
		}));
});

describe("macOS spelling", () => {
	const backend: SpellingBackend = {
		isAvailable: () => true,
		checkSpelling: async text => [...text.matchAll(/\bteh\b/g)].map(match => ({ start: match.index, length: 3 })),
		autocorrectWord: async (text, start, length) => (text.slice(start, start + length) === "teh" ? "the" : null),
		spellingGuesses: async () => ["the", "tea"],
	};
	const spelled = (typoDetection: boolean, autocorrect: boolean) => {
		const composer = new Composer();
		attachSpelling(composer, new MacOSSpellingProvider(backend), {
			features: () => ({ typoDetection, autocorrect }),
			isSuggestionsKey: key => key.id === "ctrl+.",
		});
		return composer;
	};
	/** `composer` with a skill called `skill`. */
	const withSkill = (composer: Composer, skill: string) => {
		composer.setRichTextParser({
			resolveSkill: name => (name === skill ? `/tmp/skills/${skill}/SKILL.md` : undefined),
		});
		return composer;
	};

	test("underlines a misspelled word once the caret has left it", () =>
		inTerminal(async mount => {
			const composer = spelled(true, false);
			const term = mount(composer);
			composer.setText("teh cat now");
			await settle();
			term.render();
			expect(inputRow(term)).toMatch(/\x1b\[4m(?:\x1b\[[\d;]*m)*teh/);
		}));

	test("marks no typo inside a skill chip while the same word as prose keeps its mark", () =>
		inTerminal(async () => {
			const composer = withSkill(spelled(true, false), "teh");
			// The first read asks the backend; its answer lands after the next settle.
			const typos = async () => {
				const decor = () => {
					const props = composer.field.props();
					return ("decor" in props ? (props.decor ?? []) : []).filter(d => d.s === "typo");
				};
				decor();
				await settle();
				return decor();
			};
			composer.setDraft("/skill:teh now");
			expect(await typos()).toEqual([]);
			composer.setDraft("/skill:teh teh now");
			const [chip] = composer.chipRanges();
			expect(await typos()).toEqual([{ from: chip!.to + 1, to: chip!.to + 4, s: "typo" }]);
		}));

	test("autocorrects a word a space completes", () =>
		inTerminal(async mount => {
			const composer = spelled(false, true);
			mount(composer).type("teh ");
			await settle();
			expect(composer.text()).toBe("the ");
			expect(composer.cursor()).toBe(4);
		}));

	test("leaves a skill chip a space completes as it is", () =>
		inTerminal(async mount => {
			const composer = withSkill(spelled(false, true), "teh");
			mount(composer).type("/skill:teh ");
			await settle();
			const [chip] = composer.chipRanges();
			expect(composer.text().slice(chip!.from, chip!.to)).toEndWith("teh");
			expect(composer.text()).toHaveLength(chip!.to + 1);
		}));

	test("leaves a word that starts inside a skill chip as it is", () =>
		inTerminal(async mount => {
			const composer = withSkill(spelled(false, true), "te");
			const term = mount(composer);
			composer.setDraft("/skill:te");
			const label = composer.text();
			term.type("h ");
			await settle();
			expect(composer.text()).toBe(`${label}h `);
		}));

	test("lists replacements for the word at the caret; accepting one replaces it", () =>
		inTerminal(async mount => {
			const composer = spelled(true, false);
			const term = mount(composer);
			composer.setText("say teh");
			await settle();
			term.press("ctrl+.");
			await settle();
			expect(composer.completing()).toBe(true);
			term.press("down");
			term.press("enter");
			expect(composer.text()).toBe("say tea");
		}));

	test.each([
		["at the end of the chip", 0],
		["one space past the chip", 1],
	])("the suggestions key lists nothing for a skill chip with the caret %s", (_where, past) =>
		inTerminal(async mount => {
			const composer = withSkill(spelled(true, false), "teh");
			const term = mount(composer);
			composer.setDraft("/skill:teh ");
			composer.setCursor(composer.chipRanges()[0]!.to + past);
			await settle();
			term.press("ctrl+.");
			await settle();
			expect(composer.completing()).toBe(false);
		}),
	);

	test("settles on a draft of many lines, each checked once", async () => {
		const checkSpelling = mock(backend.checkSpelling);
		const provider = new MacOSSpellingProvider({ ...backend, checkSpelling });
		provider.setFeatures({ typoDetection: true, autocorrect: false });
		const lines = Array.from({ length: 300 }, (_, i) => `teh line ${i}`);
		const editorText = lines.join("\n");
		// As the composer does: every answer that changes the marks asks for every line again.
		let stale = true;
		provider.onUpdate = () => {
			stale = true;
		};
		let marked = 0;
		for (let pass = 0; stale && pass < 1000; pass++) {
			stale = false;
			marked = lines.filter(
				(text, line) => provider.typoRanges(text, { editorText, lines, line, startCol: 0 }).length > 0,
			).length;
			await settle();
		}
		expect(stale).toBe(false);
		expect(marked).toBe(lines.length);
		expect(checkSpelling).toHaveBeenCalledTimes(lines.length);
	});

	test("autocorrect judges a candidate on the whole logical line the typo pass checks", async () => {
		const autocorrectWord = mock(async () => "received");
		const provider = new MacOSSpellingProvider({
			...backend,
			checkSpelling: async () => [{ start: 0, length: 8 }],
			autocorrectWord,
		});
		provider.setFeatures({ typoDetection: false, autocorrect: true });
		expect(await provider.tryAutocorrect(["alpha bravo", "recieved and more"], 1, 9)).toEqual({
			replaceLen: 9,
			insert: "received ",
		});
		expect(autocorrectWord).toHaveBeenCalledWith("recieved and more", 0, 8);
	});
});

describe("chip links where the terminal draws links", () => {
	test("an image chip links to its file in the draft and on its card", () =>
		inTerminal(mount => {
			const composer = new Composer();
			composer.attachImage({ type: "image", data: "aGk=", mimeType: "image/png" }, { link: "/tmp/shot.png" });
			const term = mount(composer, {
				main: [ComposerChips({ composer }), composer.node],
				rows: 12,
				capabilities: { hyperlinks: true },
			});
			// The file URI as this platform spells it (a drive-qualified path on Windows); the card's title and the chip.
			expect(term.rows().filter(row => row.includes(`\x1b]8;;${chipHref("/tmp/shot.png")}`))).toHaveLength(2);
		}));

	test("a skill chip links to its SKILL.md", () =>
		inTerminal(mount => {
			const composer = new Composer({ symbol: () => "✦" });
			const skill = "/tmp/skills/review/SKILL.md";
			composer.setRichTextParser({ resolveSkill: name => (name === "review" ? skill : undefined) });
			composer.setDraft("/skill:review now");
			const href = RegExp.escape(chipHref(skill)!);
			const term = mount(composer, { rows: 6, capabilities: { hyperlinks: true } });
			expect(inputRow(term)).toMatch(
				new RegExp(`\\x1b\\]8;;${href}[^\\x1b]*\\x1b\\\\(?:\\x1b\\[[\\d;]*m)*✦ review`),
			);
		}));
});

test("argument hint shows the provider's hint for the command's arguments at the line end only", () =>
	inTerminal(mount => {
		const composer = new Composer({
			autocomplete: {
				getSuggestions: () => null,
				applyCompletion: lines => ({ lines, cursorLine: 0, cursorCol: lines[0]!.length }),
				getInlineHint: lines => (lines[0] === "/git-sync " ? "[base branch] [next]" : null),
			},
		});
		const term = mount(composer);
		term.type("/git-sync ");
		expect(term.screen().join("\n")).toContain("/git-sync ▏[base branch] [next]");
		term.press("left");
		expect(term.screen().join("\n")).not.toContain("[base branch]");
	}));
