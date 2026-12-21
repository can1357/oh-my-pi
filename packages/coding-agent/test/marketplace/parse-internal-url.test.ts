import { describe, expect, it } from "bun:test";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";

describe("parseInternalUrl", () => {
	it.each([
		["skill://brainstorming", "brainstorming", ""],
		["skill://my-skill/subdir/file.md", "my-skill", "/subdir/file.md"],
		// Colons in the host make new URL() fail; the fallback parser must keep them.
		["skill://superpowers:brainstorming", "superpowers:brainstorming", ""],
		["skill://superpowers:brainstorming/subdir/file.md", "superpowers:brainstorming", "/subdir/file.md"],
		["skill://superpowers:brainstorming:1-5/extra", "superpowers:brainstorming:1-5", "/extra"],
		["skill://superpowers%3Abrainstorming/file.md", "superpowers:brainstorming", "/file.md"],
		["skill://a%3Ab%3Ac", "a:b:c", ""],
		["skill:///path/to/file", "", "/path/to/file"],
		// new URL() splits host:port; rawHost must still be the full authority.
		["skill://host:8080", "host:8080", ""],
		["skill://my-plugin.v2", "my-plugin.v2", ""],
		["SKILL://my-skill", "my-skill", ""],
		["skill://name#frag", "name", ""],
	])("%p → host %p, path %p", (input, rawHost, rawPathname) => {
		const u = parseInternalUrl(input);
		expect(u.protocol).toBe("skill:");
		expect(u.rawHost).toBe(rawHost);
		expect(u.rawPathname).toBe(rawPathname);
	});

	it("exposes query params for standard URLs and empty params for fallback-parsed ones", () => {
		expect(parseInternalUrl("agent://output_id?q=foo.bar").searchParams.get("q")).toBe("foo.bar");
		expect(parseInternalUrl("skill://superpowers:brainstorming").searchParams.get("q")).toBeNull();
	});

	it.each(["not-a-url", ""])("throws on invalid input %p", input => {
		expect(() => parseInternalUrl(input)).toThrow(/Invalid URL/);
	});
});
