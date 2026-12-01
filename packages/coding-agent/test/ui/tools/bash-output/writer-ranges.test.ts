import { expect, test } from "bun:test";
import { PATH_LIST } from "../../../../src/ui/tools/bash-output/list";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

test("JSON fallback only colors intact, visible rows outside attributed ranges", () => {
	const lines = ["[1]", "\t[2]", "[3] cut…", '[4] {"uncolored":true}'];
	const ranges = [{ first: 1, end: 2, format: PATH_LIST }];
	const { rows } = styledBashOutput(lines.join("\n"), { kind: "traced", ranges }, 3, 3, true, true);
	expect(rows.slice(0, 3)).toEqual(lines.slice(0, 3));
	expect(rows[3]).toEqual(expect.arrayContaining([{ t: "4", s: "syntaxNumber" }, { t: ' {"uncolored":true}' }]));
});
