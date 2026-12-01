import { expect, test } from "bun:test";
import { styledAs } from "../../../helpers/tool-text";

test("path lists style known paths, not headings or column layouts", () => {
	expect(styledAs("paths", "src/my file.ts\nsrc/\nsrc/a.ts  b.ts\nsrc:\nextensionless").rows).toEqual([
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
