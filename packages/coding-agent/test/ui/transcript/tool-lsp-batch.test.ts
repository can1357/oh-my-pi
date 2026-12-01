import { expect, test } from "bun:test";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { textColors, tokenColor, type ToolTextInput, toolCall, withToolBlock } from "../../helpers/tool-text";

const env = staticEnvironment(loadThemeSync("dark"));

function card(input: ToolTextInput): readonly string[] {
	return withToolBlock(toolCall(input), tree => paintNode(env, tree, 100).rows);
}

test("an LSP batch colors fenced hover and reference context in the result file’s language, not its metadata", () => {
	const file = "entry.ts";
	const actions = ["hover", "definition", "references"];
	const command = actions.map(action => `lsp ${action} --file ${file} --symbol render`).join("\n");
	const output = [
		"```typescript",
		"/* comment",
		"const continued = 1;",
		"*/",
		"```",
		"```typescript", // Unclosed fence must not swallow the location records that follow.
		"Found 1 definition(s):",
		"  render.rs:5:1",
		"    5: fn render() {}",
		"Found 1 reference(s):",
		"  test.py:8:1",
		'    7: text = """',
		"    8: def not_code",
		'    9: """',
		"note: index incomplete",
	].join("\n");
	const result = {
		content: [{ type: "text", text: output }],
		details: {
			toolCommands: actions.map(action => ({ tool: "lsp", mode: "execute", exitCode: 0, args: { action, file } })),
		},
	};
	const bash = (command: string, expanded = false) => card({ name: "bash", args: { command }, result, expanded });
	const folded = bash(command);
	const keyword = tokenColor("syntaxKeyword");
	const string = tokenColor("syntaxString");
	expect(textColors(folded, "5: fn render")[3]).toBe(keyword);
	expect(textColors(folded, "8: def not_code")[3]).toBe(string);
	expect(textColors(folded, "8: def not_code")[0]).not.toBe(string);
	expect(new Set(textColors(folded, "note: index incomplete")).size).toBe(1);
	expect(textColors(bash(command, true), "const continued")[0]).toBe(tokenColor("syntaxComment"));
	// The presence of LSP dispatches is not enough to attribute mixed stdout to those calls.
	expect(new Set(textColors(bash(`${command}; cat report.txt`), "5: fn render")).size).toBe(1);
});
