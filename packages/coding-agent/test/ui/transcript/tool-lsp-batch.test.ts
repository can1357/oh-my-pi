import { expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ToolBlock } from "../../../src/ui/transcript/tool-block";
import { toolCall, type ToolTextInput } from "../../helpers/tool-text";

const theme = loadThemeSync("dark");
const env = staticEnvironment(theme);

function card(input: ToolTextInput): readonly string[] {
	const call = toolCall(input);
	return createRoot(dispose => {
		try {
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a transcript tool node");
			return paintNode(env, node, 100).rows;
		} finally {
			dispose();
		}
	});
}

function colors(rows: readonly string[], text: string): string[] {
	const row = rows.find(line => Bun.stripANSI(line).includes(text));
	if (!row) throw new Error(`Missing transcript text: ${text}`);
	const start = Bun.stripANSI(row).indexOf(text);
	return cellRow(row)
		.slice(start, start + text.length)
		.map(cell => cell.fg);
}

function tokenColor(token: string): string {
	return cellRow(theme.fg(token, "x"))[0]!.fg;
}

test("an LSP batch colors fenced hover and reference context in the result file’s language, not its metadata", () => {
	const file = "entry.ts";
	const actions = ["hover", "definition", "references"];
	const command = actions.map(action => `lsp ${action} --file ${file} --symbol render`).join("\n");
	const output = [
		"```typescript",
		"const result = 1;",
		"```",
		"```typescript",
		"/* comment",
		"const continued = 1;",
		"*/",
		"```",
		"```typescript",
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
	expect(colors(folded, "5: fn render")[3]).toBe(keyword);
	expect(colors(folded, "8: def not_code")[3]).toBe(string);
	expect(colors(folded, "8: def not_code")[0]).not.toBe(string);
	expect(new Set(colors(folded, "note: index incomplete")).size).toBe(1);
	expect(colors(bash(command, true), "const result")[0]).toBe(keyword);
	expect(colors(bash(command, true), "const continued")[0]).toBe(tokenColor("syntaxComment"));
	// The presence of LSP dispatches is not enough to attribute mixed stdout to those calls.
	expect(new Set(colors(bash(`${command}; cat report.txt`), "5: fn render")).size).toBe(1);
});
