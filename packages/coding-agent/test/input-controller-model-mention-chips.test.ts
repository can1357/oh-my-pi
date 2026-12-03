/**
 * Model-mention chips: `^provider/id` of a taggable model collapses into a chip once something
 * follows it (prose punctuation after it stays text) and is sent as the canonical `^selector`;
 * submitted `<model agent=…/>` tags of known pseudonyms come back as chips in restored drafts.
 * Unknown models, a label already standing for another model and local-execution drafts stay literal.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";

const restoreTheme = currentTheme();

beforeAll(() => {
	initTheme();
});

afterAll(() => {
	setCurrentTheme(restoreTheme);
});

/** Mentionable models by the selectors that name them. */
const MODELS: Record<string, { selector: string; name: string }> = {
	"anthropic/opus": { selector: "anthropic/opus", name: "Opus" },
	opus: { selector: "anthropic/opus", name: "Opus" },
	"other/opus": { selector: "other/opus", name: "Opus" },
};

const OPUS = { type: "model", ...MODELS.opus! } as const;

function setup() {
	const ctx = createInteractiveModeContext({
		session: {
			prewarmModelConnection: () => {},
			resolveModelMention: (selector: string) => MODELS[selector],
			modelMentions: [{ agent: "m1", selector: "anthropic/opus", name: "Opus" }],
		},
	});
	new InputController(ctx).setupKeyHandlers();
	const submitted: [string, readonly RichTextPart[]][] = [];
	ctx.composer.onSubmit = (text, richText) => {
		submitted.push([text, richText]);
	};
	const term = attachTerminal(ctx);
	return { ctx, term, submitted };
}

describe("model mention chips", () => {
	it("collapse a typed mention once complete and submit its canonical selector", () => {
		const { ctx, term, submitted } = setup();
		term.type("ask ^opus");
		expect(ctx.composer.text()).toBe("ask ^opus");
		term.type(" to review");
		expect(ctx.composer.richText()).toEqual(["ask ", OPUS, " to review"]);
		term.press("enter");
		expect(submitted).toEqual([["ask ^anthropic/opus to review", ["ask ", OPUS, " to review"]]]);
	});

	it("leave prose punctuation after a mention as text", () => {
		const { ctx, term } = setup();
		term.type("ask ^anthropic/opus,");
		expect(ctx.composer.text()).toBe("ask ^anthropic/opus,");
		term.type(" then");
		expect(ctx.composer.richText()).toEqual(["ask ", OPUS, ", then"]);
		term.press("backspace");
		expect(ctx.composer.expandedText()).toBe("ask ^anthropic/opus, the");
	});

	it("keeps models with the same label distinct and leaves unknown models and shell drafts literal", () => {
		const { ctx, term } = setup();
		term.type("^anthropic/opus and ^other/opus and ^nobody/x go");
		expect(ctx.composer.richText()).toEqual([
			OPUS,
			" and ",
			{ type: "model", selector: "other/opus", name: "Opus" },
			" and ^nobody/x go",
		]);
		ctx.composer.setRichText([]);
		term.type("!echo ^anthropic/opus go");
		expect(ctx.composer.richText()).toEqual(["!echo ^anthropic/opus go"]);
	});

	it("preserves a restored model atom and submits its pseudonym tag", () => {
		const { ctx, term, submitted } = setup();
		const rich = [{ ...OPUS, agent: "m1" }, ' review <model agent="m9" name="X"/>'];
		ctx.composer.setRichText(rich);
		term.press("enter");
		expect(submitted).toEqual([
			['<MDL id="1" agent="m1" name="Opus"/> review <model agent="m9" name="X"/>', rich],
		]);
	});
});
