import { expect, it } from "bun:test";
import { getEditInputPaths } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { patchInputDialect, patchInputPaths } from "@oh-my-pi/pi-utils/edit-input-paths";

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

it("reads every target of a heredoc-wrapped apply patch", () => {
	const body = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** Add File: b.ts\n+hello\n*** End Patch";
	for (const open of ["<<EOF", "<<'EOF'", '<<"EOF"']) {
		const input = `${open}\n${body}\nEOF`;
		expect(patchInputDialect(input)).toBe("apply_patch");
		expect(getEditInputPaths(input)).toEqual(["a.ts", "b.ts"]);
	}
	// While streaming, the closing EOF has not arrived yet.
	expect(getEditInputPaths(`<<EOF\n${body}`)).toEqual(["a.ts", "b.ts"]);
	expect(Array.from(patchInputPaths(`<<EOF\n${body}`))).toEqual(["a.ts", "b.ts"]);
});

it("reads an indented first header the apply patch parser trims", () => {
	for (const input of [
		"<<EOF\n*** Begin Patch\n  *** Add File: a.ts\n+hello\n*** End Patch\nEOF",
		"*** Begin Patch\n  *** Add File: a.ts\n+hello\n*** End Patch",
	]) {
		expect(patchInputDialect(input)).toBe("apply_patch");
		expect(getEditInputPaths(input)).toEqual(["a.ts"]);
		expect(Array.from(patchInputPaths(input))).toEqual(["a.ts"]);
	}
});

const contextRowPatch =
	"*** Begin Patch\n*** Update File: a.ts\n@@\n *** Add File: phantom.ts\n-old\n+new\n*** End Patch";

it("keeps header-shaped update context rows out of patchInputPaths", () => {
	for (const input of [contextRowPatch, `<<EOF\n${contextRowPatch}\nEOF`]) {
		expect(Array.from(patchInputPaths(input))).toEqual(["a.ts"]);
	}
});

it("keeps header-shaped update context rows out of the edit preview paths", () => {
	for (const input of [contextRowPatch, `<<EOF\n${contextRowPatch}\nEOF`]) {
		expect(getEditInputPaths(input)).toEqual(["a.ts"]);
	}
});

it("does not unwrap a heredoc around other dialects or without a Begin Patch marker", () => {
	for (const input of [
		"<<EOF\n@@:open a.ts\n@@:find\nold\n@@:rep\nnew\nEOF",
		"<<EOF\n*** Begin Patch\n*** Edit File: a.ts\n*** Find\nold\n*** Replace\nnew\n*** End Patch\nEOF",
		"<<EOF\n*** Update File: a.ts\n@@\n-old\n+new\nEOF",
	]) {
		expect(patchInputDialect(input)).toBeUndefined();
		expect(Array.from(patchInputPaths(input))).toEqual([]);
	}
});

it("keeps hashline targets and move destinations with an explicit hashline mode", () => {
	const input = "*** Begin Patch\n[target.txt#ABCD]\nPUT 1.=1:\n+<SM: example>\nMV renamed.txt\n*** End Patch";
	expect(getEditInputPaths(input, "hashline")).toEqual(["target.txt", "renamed.txt"]);
});
