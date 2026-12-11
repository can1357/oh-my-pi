import { expect, it } from "bun:test";
import { getEditInputPaths } from "@oh-my-pi/pi-coding-agent/tools/details/edit";

it("keeps apply-patch targets when unchanged source contains a sloppy marker", () => {
	const input = "*** Begin Patch\n*** Update File: target.txt\n@@\n @@:open literal.txt\n-old\n+new\n*** End Patch";
	expect(getEditInputPaths(input, "apply_patch")).toEqual(["target.txt"]);
	expect(getEditInputPaths(input)).toEqual(["target.txt"]);
});

it("keeps only sloppy targets when the replacement quotes apply-patch headers", () => {
	const input =
		'@@:begin\n@@:open "target.txt"\n@@:find\nold\n@@:rep\n*** Edit File: literal.txt\n*** Update File: literal.txt\n*** Move to: literal-move.txt\n\\@@:open escaped.txt\n @@:open indented.txt\n@@:OPEN wrong-case.txt\n@@:end';
	expect(getEditInputPaths(input)).toEqual(["target.txt"]);
});

it("displays a retired file header without promoting colon or indented headers inside its source", () => {
	const input =
		'*** Begin Patch\n*** Edit File: "src/legacy all" all\n*** Find\nold\n*** Replace\n@@:open phantom.ts\n *** Edit File: indented.ts\n*** End Patch';
	expect(getEditInputPaths(input)).toEqual(["src/legacy all"]);
});

it("keeps hashline targets and move destinations with an explicit hashline mode", () => {
	const input = "*** Begin Patch\n[target.txt#ABCD]\nPUT 1.=1:\n+<SM: example>\nMV renamed.txt\n*** End Patch";
	expect(getEditInputPaths(input, "hashline")).toEqual(["target.txt", "renamed.txt"]);
});
