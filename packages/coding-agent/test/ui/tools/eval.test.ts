import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { evalPresenter } from "../../../src/ui/tools/eval";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows, toolScreenSuite } from "./screens";

/**
 * The corpus drove the eval renderer directly, with the transcript's viewport context. Its `inline` is the
 * old renderer's "no background box" flag, which never framed the transcript block (that stays a card).
 */

toolScreenSuite({
	dir: "tools/eval",
	name: "eval",
	presenter: { ...evalPresenter, inline: true },
	steps: {
		"renderContext preview 2 lines": state => ({
			...state,
			renderContext: { ...state.renderContext, previewLines: 2, timeout: 30 },
		}),
		"renderContext collapsed 8 lines": state => ({
			...state,
			renderContext: {
				...state.renderContext,
				expanded: false,
				previewLines: 8,
			},
		}),
	},
});

test("names the changed files a cell lists no card for", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "cell",
		name: "eval",
		presenter: evalPresenter,
		args: { language: "py", code: "shutil.rmtree('build')" },
	});
	call.updateResult(
		{
			content: [{ type: "text", text: "(no output)" }],
			details: {
				cells: [{ index: 0, code: "shutil.rmtree('build')", output: "", status: "complete" }],
				changesOmitted: 1,
			},
		},
		false,
	);
	expect(plainToolRows(call, env).join("\n")).toContain("+1 more file changed");
});
