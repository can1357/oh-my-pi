import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/ask";
import { askPresenter } from "../../../src/ui/tools/ask";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows, toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/ask", name: "ask", presenter: askPresenter });

test("a streaming ask draws the form written so far, up to its last whole tag, until the call runs", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const html =
		"<form><p>Pick the empty state.</p><fieldset><legend>Empty state</legend>" +
		'<label><input type="radio" name="empty" value="rail" checked> Rail + composer</label>' +
		'<label><input type="radio" name="empty" value="flush"> Flush row</label></fieldset>' +
		'<label>Notes <textarea name="notes" placeh';
	const call = new ToolCall({ id: "ask-1", name: "ask", presenter: askPresenter, args: { html } });
	const rows = plainToolRows(call, env);
	const text = rows.join("\n");
	expect(text).toContain("Pick the empty state.");
	expect(text).toContain("Empty state");
	expect(text).toContain("◉ Rail + composer");
	expect(text).toContain("○ Flush row");
	expect(text).not.toContain("<");

	call.setExecutionStarted();
	expect(plainToolRows(call, env).join("").trim()).toBe("");
});
