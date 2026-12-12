/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A skill card's draft glows its magic keywords like a sent user bubble, in both layouts: the
 * callout (skill leading the draft) and the plain bubble (skill mid-prompt).
 */
import { describe, expect, test } from "bun:test";
import { createRoot, signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { MAGIC_KEYWORDS } from "../../../../src/modes/magic-keywords";
import "../../../../src/ui/styles/messages";
import { SkillMessage } from "../../../../src/ui/transcript/messages/skill-message";
import { useTruecolorTheme } from "../../../helpers/tcodingagen30-composer";

useTruecolorTheme();

/** Distinct truecolor foregrounds on the draft's row. */
function colors(rows: readonly string[]): Set<string> {
	const row = rows.find(line => line.includes("now")) ?? "";
	return new Set([...row.matchAll(/\x1b\[38;2;(\d+;\d+;\d+)m/g)].map(match => match[1]!));
}

function draftColors(prompt: string, magicKeywords?: () => typeof MAGIC_KEYWORDS): Set<string> {
	let out = new Set<string>();
	createRoot(dispose => {
		const term = createTestTerminal(
			() => ({
				main: [
					<SkillMessage
						content="skill body"
						details={{ name: "implement", prompt }}
						expanded={signal(false)}
						magicKeywords={magicKeywords}
					/>,
				],
			}),
			{ columns: 50, rows: 10, theme: currentTheme() },
		);
		out = colors(term.rows());
		term.dispose();
		dispose();
	});
	return out;
}

describe("skill draft glow", () => {
	for (const [layout, prompt] of [
		["leading", "/skill:implement ultrathink it now"],
		["mid-prompt", "please /skill:implement ultrathink it now"],
	] as const) {
		test(`paints keyword letters in the ${layout} layout`, () => {
			const plain = draftColors(prompt);
			const glowing = draftColors(prompt, () => MAGIC_KEYWORDS);
			expect(glowing.size).toBeGreaterThan(plain.size + 5);
		});
	}
});
