import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { bashArgvOutputFormat } from "../../../../src/ui/tools/bash-output/classify";
import { JSON_LINES_OUTPUT, JSON_OUTPUT } from "../../../../src/ui/tools/bash-output/json";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

test("jq treats a raw-output flag as data only inside an argument or after --", () => {
	expect(bashArgvOutputFormat(["jq", "--arg", "v", "-r", "."])).toEqual(JSON_OUTPUT);
	expect(bashArgvOutputFormat(["jq", ".", "--", "-r"])).toEqual(JSON_OUTPUT);
	expect(bashArgvOutputFormat(["jq", "-cr", "."])).toBeUndefined();
	expect(bashArgvOutputFormat(["jq", ".", "--arg", "v"])).toBeUndefined();
});

test("JSONL styles complete container records but leaves malformed and scalar records plain", () => {
	const valid = '\t{"":["]", ""]} ';
	const invalid = ['{"key":1,}', '{"key":1', '"{}"', "null", '{"x":1} suffix'];
	const rows = styledBashOutput([valid, ...invalid].join("\n"), JSON_LINES_OUTPUT, undefined).rows;
	expect(rows).toEqual([highlightSpans(valid, "json")[0]!, ...invalid]);
});

test("folded jq output validates the hidden part of the root before styling its visible child", () => {
	const child = '  {"ok":true}';
	const document = ["[", "  null,", child, "]"];
	expect(styledBashOutput(document.join("\n"), JSON_OUTPUT, 2).rows.slice(-2)).toEqual(
		highlightSpans(document.join("\n"), "json").slice(-2),
	);
	const invalid = ["[", "  null,,", child, "]"];
	expect(styledBashOutput(invalid.join("\n"), JSON_OUTPUT, 2).rows.slice(-2)).toEqual([child, "]"]);
	expect(styledBashOutput(child, JSON_OUTPUT, undefined).rows).toEqual([child]);
});
