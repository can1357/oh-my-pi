import { afterEach, expect, it, vi } from "bun:test";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";

afterEach(() => vi.restoreAllMocks());

it.each([
	[
		"SKILL.md",
		"name: tune\ndescription: Optimize: keep scar tissue.\nenabled: true",
		{ name: "tune", description: "Optimize: keep scar tissue.", enabled: true },
		false,
	],
	["broken.md", "invalid: [unclosed array", { invalid: "[unclosed array" }, true],
	// #4796: a malformed field must not corrupt the quoting or types of its siblings.
	[
		"rule.md",
		'condition: "(?i)pre.existing"\nscope: "text","thinking"\nenabled: true',
		{ condition: "(?i)pre.existing", scope: '"text","thinking"', enabled: true },
		true,
	],
] as const)("recovers %s with the expected warning", (source, yaml, frontmatter, warned) => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const result = parseFrontmatter(`---\n${yaml}\n---\nBody`, { source });
	expect(result.frontmatter).toEqual(frontmatter);
	expect(result.body).toBe("Body");
	if (warned)
		expect(warn).toHaveBeenCalledWith(
			"Failed to parse YAML frontmatter",
			expect.objectContaining({ err: expect.stringContaining(source) }),
		);
	else expect(warn).not.toHaveBeenCalled();
});

it("ignores leading and frontmatter comments while preserving body comments", () => {
	const body = "Use <!-- keep --> marker";
	const result = parseFrontmatter(
		`<!-- exported -->\n---\n<!-- reviewed -->\nname: x\ntools:\n  - read\n  - grep\n---\n${body}\n`,
		{},
	);
	expect(result.frontmatter).toEqual({ name: "x", tools: ["read", "grep"] });
	expect(result.body).toBe(body);
	expect(parseFrontmatter(`${body}\n`, {}).body).toBe(`${body}\n`);
});

it("repairs a leading HTML comment without normalizing the body's line endings", () => {
	const result = parseFrontmatter("<!-- exported -->\r\n---\r\nname: x\r\n---\r\nStep one.\r\nStep two.\r\n", {
		normalize: false,
	});
	expect(result.frontmatter).toEqual({ name: "x" });
	expect(result.body).toBe("Step one.\r\nStep two.");
});

it.each([
	["a longer opening rule", "----\nname: x\n---\nBody"],
	["a longer closing rule", "---\nname: x\n----\nBody"],
	["text after the opening delimiter", "---x\nname: x\n---\nBody"],
])("with strictDelimiters, does not read %s as frontmatter", (_label, content) => {
	expect(parseFrontmatter(content, { strictDelimiters: true })).toEqual({ frontmatter: {}, body: content });
});

it("with strictDelimiters, parses whole-line delimiters including CRLF and trailing blanks", () => {
	const result = parseFrontmatter("---  \r\nname: x\r\n--- \r\nStep one.\r\nStep two.", {
		strictDelimiters: true,
		normalize: false,
	});
	expect(result.frontmatter).toEqual({ name: "x" });
	expect(result.body).toBe("Step one.\r\nStep two.");
});
