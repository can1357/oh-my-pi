import { describe, expect, test } from "bun:test";
import { formatStartupChangelogSummary, selectStartupChangelog } from "../../src/utils/changelog";

function summarize(body: string) {
	const content = `## [1.1.0] - 2026-01-01\n${body}`;
	return selectStartupChangelog([{ major: 1, minor: 1, patch: 0, content }], "1.0.0", "1.1.0");
}

/** A `### Fixed` section holding `lines`. */
const fixed = (...lines: string[]) => `\n### Fixed\n\n${lines.join("\n")}\n`;

describe("startup changelog summary", () => {
	// The count mirrors what the markdown renderer shows as top-level list items.
	test.each([
		[
			"a bullet above any category heading",
			"\n- Fixed a thing before any heading.\n\n### Changed\n\n- Changed a thing.\n",
			{ Other: 1, Changed: 1 },
		],
		[
			"every CommonMark bullet marker",
			"\n### Added\n\n- Added a dash entry.\n+ Added a plus entry.\n* Added a star entry.\n",
			{ Added: 3 },
		],
		[
			"a list indented up to three columns as top level",
			"\n### Changed\n\n   - Changed a thing.\n   - Changed another thing.\n",
			{ Changed: 2 },
		],
		[
			"nested sub-bullets as part of their item",
			fixed("- Fixed a thing with details:", "  - detail one", "  - detail two", "- Fixed a second thing."),
			{ Fixed: 2 },
		],
		[
			"a top-level bullet after an intervening paragraph",
			fixed("- First fix.", "", "An intervening paragraph closes the list.", "", "   - Second fix."),
			{ Fixed: 2 },
		],
		[
			"a top-level bullet after a subheading",
			fixed("- First fix.", "", "#### Subheading", "", "   - Second fix."),
			{ Fixed: 2 },
		],
		[
			"a list open across an indented continuation line",
			fixed("- First fix.", "  Continued description of the first fix.", "  - nested detail", "- Second fix."),
			{ Fixed: 2 },
		],
		[
			"a one-space-indented detail bullet inside its item",
			fixed("- Fixed a thing.", "", " - detail kept inside the item above"),
			{ Fixed: 1 },
		],
		[
			"dedented bullets against the open list",
			fixed("  - First fix.", "- Second fix.", " - Third fix."),
			{ Fixed: 3 },
		],
		[
			"a deeper bullet after an indented list as nested",
			fixed("   - First fix.", "", "    - detail kept inside the item above"),
			{ Fixed: 1 },
		],
		[
			"a bullet indented into a code block as code",
			fixed("\t- Renders as an indented code block, not a change.", "- Fixed a real thing."),
			{ Fixed: 1 },
		],
		["bullet markers with no content as nothing", "\n### Changed\n\n-\n+ \t\n", {}],
		["a thematic break as no change", fixed("- First fix.", "", "* * *", "", "- Second fix."), { Fixed: 2 }],
		// The open list's own marker lexes `- - -` as an item, not `hr`.
		["a separator run that continues the open list", fixed("- First fix.", "- - -", "- Second fix."), { Fixed: 3 }],
		// An `hr` closes the open list, so the deeper bullet below opens a new top-level list.
		["a restart after an indented thematic break", fixed(" - First fix.", " * * *", "  - Second fix."), { Fixed: 2 }],
		[
			"a restart after an underscore thematic break",
			fixed(" - First fix.", " _ _ _", "  - Second fix."),
			{ Fixed: 2 },
		],
		["a restart after a spaceless thematic break", fixed(" - First fix.", " ***", "  - Second fix."), { Fixed: 2 }],
		// Past the open indent a break is absorbed into the item above; the bullet below stays nested.
		[
			"a list open across a deeper thematic break",
			fixed("- First fix.", "   * * *", "  - nested detail"),
			{ Fixed: 1 },
		],
		[
			"a list open across a deeper underscore break",
			fixed("- First fix.", "   _ _ _", "  - nested detail"),
			{ Fixed: 1 },
		],
		// A new `*` list starts at the second line, so the run below is its item, not `hr`.
		[
			"a refreshed marker when the list changes delimiters",
			fixed("- First fix.", "* Second fix.", "* * *"),
			{ Fixed: 3 },
		],
		["a break with a stale marker as a separator", fixed("- First fix.", "* Second fix.", "- - -"), { Fixed: 2 }],
		[
			"the new list indent on delimiter change",
			fixed("  - First fix.", "  * Second fix.", " - Third fix."),
			{ Fixed: 3 },
		],
		[
			"a restart after a blank-separated indented paragraph",
			fixed("  - First fix.", " * Second fix.", "", " Paragraph.", "", "  * Third fix."),
			{ Fixed: 3 },
		],
		[
			"a list open across a blank-separated deep continuation",
			fixed("- First fix.", "", "  Continued description.", "  - nested detail", "", "- Second fix."),
			{ Fixed: 2 },
		],
		[
			"a restart after an indented blockquote",
			fixed("  - First fix.", " + Second fix.", " > Quote.", "  - Third fix."),
			{ Fixed: 3 },
		],
		[
			"bullets inside a fenced code block as code",
			fixed("- First fix.", "", "```", "- not a change", "```", "", "- Second fix."),
			{ Fixed: 2 },
		],
		["ordered list items like unordered ones", fixed("1. First fix.", "2. Second fix."), { Fixed: 2 }],
		// Shape of the shipped (immutable) 18.1.12 section: one bullet precedes `### Added`.
		[
			"the released 18.1.12 notes",
			"\n- Fixed edit and write results.\n\n### Added\n\n- Added `/prewalk restart`.\n\n### Changed\n\n- Ranged reads skip scanning.\n\n### Fixed\n\n- Fixed frame skips.\n",
			{ Other: 1, Added: 1, Changed: 1, Fixed: 1 },
		],
	])("counts %s", (_name, content, categoryCounts: Record<string, number>) => {
		const selection = summarize(content);
		expect(selection.categoryCounts).toEqual(categoryCounts);
		let total = 0;
		for (const category in categoryCounts) total += categoryCounts[category]!;
		expect(selection.changeCount).toBe(total);
	});

	test("announces the change count the rendered breakdown sums to", () => {
		const selection = summarize(
			"\n- Uncategorized fix.\n\n### Breaking Changes\n\n- Removed a flag.\n\n### Fixed\n\n- Ordinary fix.\n  - nested detail\n+ Plus-marker fix.\n",
		);
		expect(formatStartupChangelogSummary(selection)).toBe(
			"Updated to v1.1.0 · 4 changes in 1 release\n1 breaking change · 2 fixed · 1 other · Use /changelog for details.",
		);
	});
});
