import { expect, test } from "bun:test";
import { shellOutputFormat } from "../../../../src/ui/tools/bash-output/format";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

/** Rows as the renderer draws the shell's format class `fmt`. */
function rows(fmt: string, text: string) {
	const format = shellOutputFormat(fmt);
	if (!format) throw new Error(`No renderer for ${fmt}`);
	return styledBashOutput(text, format, undefined).rows;
}

test("path lists style known paths, not headings or column layouts", () => {
	expect(rows("paths", "src/my file.ts\nsrc/\nsrc/a.ts  b.ts\nsrc:\nextensionless")).toEqual([
		[
			{ t: "src/", s: "dim" },
			{ t: "my file.ts", s: "customMessageLabel" },
		],
		[{ t: "src/", s: "customMessageLabel" }],
		"src/a.ts  b.ts",
		"src:",
		"extensionless",
	]);
});
