import { expect, it } from "bun:test";
import { compileRuleCondition } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";

it.each([
	["(?i)pre.existing", "Pre-existing", true],
	["pre.existing", "PRE-EXISTING", false],
	["foo(?:bar)", "foobar", true],
])("handles leading flags without treating ordinary regex groups as flags: %s", (pattern, text, matches) => {
	expect(compileRuleCondition(pattern).test(text)).toBe(matches);
});

it.each([
	[String.raw`(?=[\s\S]*foo(?:bar|baz))`, "prefix foobar"],
	[String.raw`(?=[\s\S]*foo\(bar\))(?=[\s\S]*[()])`, "foo(bar)"],
	[String.raw`(?=[\s\S]*^heading$)`, "before\nheading\nafter"],
	[
		String.raw`(?=[\s\S]*"op"\s*:\s*"wait")(?=[\s\S]*\b(?:[Cc][Ii]|[Pp]ipeline(?:s)?|[Pp]olic(?:y|ies)|[Pp][Rr]\s+[Cc]heck(?:s)?)\b)`,
		'prefix { "op": "wait", "reason": "CI pending" }',
	],
])("pins whole-buffer conditions to index zero without changing their meaning (#12261): %s", (pattern, text) => {
	const regex = compileRuleCondition(`(?m)${pattern}`);
	expect(regex.sticky).toBe(true);
	expect(regex.test(text)).toBe(true);
	regex.lastIndex = 0;
	expect(regex.test("unrelated")).toBe(false);
});

it.each([
	[String.raw`(?=[\s\S]*foo)bar`, "prefix bar foo"],
	[String.raw`(?=[\s\S]*?(a|b))(?=[\s\S]*\1c)`, "a x bc"],
])("does not pin consuming conditions or lazy captures to index zero: %s", (pattern, text) => {
	const regex = compileRuleCondition(pattern);
	expect(regex.sticky).toBe(false);
	expect(regex.test(text)).toBe(true);
});

it("recovers the reporter's malformed scope and runs the rule in both streams (#4796)", () => {
	const file = "fix-failures-now.md";
	const content = `---
name: fix-failures-now
description: prohibits pre-existing classification.
condition: "(?i)(pre.existing|also fails on master|check.*master.*first)"
scope: "text","thinking"
---
body`;
	const rule = buildRuleFromMarkdown(file, content, file, createSourceMeta("test", file, "project"));
	const manager = new TtsrManager();
	expect(manager.addRule(rule)).toBe(true);
	expect(manager.checkSnapshot("Pre-existing mismatch", { source: "thinking" })).toEqual([rule]);
	expect(manager.checkSnapshot("Everything also fails on master anyway", { source: "text" })).toEqual([rule]);
});
