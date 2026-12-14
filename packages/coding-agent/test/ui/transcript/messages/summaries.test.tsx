/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import { setKeyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import {
	BranchSummaryBlock,
	type CompactionSummary,
	CompactionSummaryBlock,
	HandoffSummaryBlock,
} from "../../../../src/ui/transcript/messages/summaries";
import { screenSuite, single } from "./harness";

let originalBindings: KeybindingsManager | undefined;
afterEach(() => {
	if (originalBindings) setKeybindings(originalBindings);
	originalBindings = undefined;
	setKeyHintPlatform(undefined);
});

test("a summary divider shows the rebound expand key in the painter's preset", () => {
	originalBindings = getKeybindings();
	setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "alt+x" }));
	setKeyHintPlatform("darwin");
	const node = single(<BranchSummaryBlock summary="Changes on the branch" expanded={false} />);
	for (const symbolPreset of ["ascii", "nerd"] as const) {
		const theme = loadThemeSync("dark", { symbolPreset });
		const rows = paintNode(staticEnvironment(theme), node, 80).rows.map(stripEscapes);
		const key = symbolPreset === "ascii" ? "Option+X" : `${theme.symbols.symbol("key.altMac")} X`;
		expect(rows.find(row => row.includes("branch"))).toContain(`${theme.symbols.symbol("sep.dot").trim()} ${key}`);
	}
});

test("terminal and native dividers follow the current symbol preset and the method that actually ran", () => {
	const original = currentTheme();
	const cases = [
		["remote", "Server compacted"],
		["snapcompact", "Snapcompacted"],
		["spotlight", "Spotlighted"],
		["shake", "Shaken"],
		["smolscan", "Smolscanned"],
		["handoff", "Handed off"],
		["soft", "Soft compacted"],
		[undefined, "Compacted"],
		["extension-method", "Compacted"],
	] as const;
	const dividers = cases.map(([method, verb]) => ({
		symbol: verb === "Compacted" ? "generic" : method,
		verb,
		node: single(
			<CompactionSummaryBlock message={{ method, tokensBefore: 128, summary: "Earlier work" }} expanded={false} />,
		),
	}));
	dividers.push({
		symbol: "handoff",
		verb: "Handed off",
		node: single(<HandoffSummaryBlock content="Earlier work" expanded={false} />),
	});
	try {
		for (const symbolPreset of ["unicode", "ascii", "nerd"] as const) {
			const theme = loadThemeSync("dark", { symbolPreset });
			setCurrentTheme(theme);
			const env = staticEnvironment(theme);
			for (const { symbol, verb, node } of dividers) {
				const glyph = theme.symbols.symbol(`icon.compact.${symbol}`);
				const label = glyph ? `${glyph} ${verb}` : verb;
				expect(describeTree(node, env)).toMatchObject({ p: { head: [{ t: label, s: "muted" }] } });
				const rows = paintNode(env, node, 80).rows.map(stripEscapes);
				expect(rows.find(row => row.includes(verb))).toContain(`${theme.symbols.box.horizontal} ${label} `);
			}
		}
	} finally {
		setCurrentTheme(original);
	}
});

function toggled(expanded: { set(value: boolean): void }, label: string): void {
	if (label === "expanded") expanded.set(true);
	else if (label === "collapsed") expanded.set(false);
	else throw new Error(`unknown stage ${label}`);
}

screenSuite("compaction-summary", corpusCase => {
	const inputs = corpusCase.inputs as { message: CompactionSummary };
	const expanded = signal(false);
	return {
		node: single(<CompactionSummaryBlock message={inputs.message} expanded={expanded} />),
		apply: label => toggled(expanded, label),
	};
});

screenSuite("handoff-summary", corpusCase => {
	// The capture created the block expanded (its `display` flag).
	const inputs = corpusCase.inputs as {
		message: { content: string | { type: string; text?: string }[] };
		display: boolean;
	};
	const expanded = signal(inputs.display);
	return {
		node: single(<HandoffSummaryBlock content={inputs.message.content} expanded={expanded} />),
		apply: label => toggled(expanded, label),
	};
});

screenSuite("branch-summary", corpusCase => {
	const inputs = corpusCase.inputs as { message: { summary: string } };
	const expanded = signal(false);
	return {
		node: single(<BranchSummaryBlock summary={inputs.message.summary} expanded={expanded} />),
		apply: label => toggled(expanded, label),
	};
});
