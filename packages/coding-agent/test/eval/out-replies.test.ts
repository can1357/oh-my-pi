import { describe, expect, it } from "bun:test";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-out-replies");

/** A top-level TUI session (where `out://` replies are on) exposing the real `write` and `bash` tools to eval. */
function makeSession(): ToolSession {
	const tools = new Map<string, Tool>();
	const session = sandbox.session(
		{ "async.enabled": false, "bash.autoBackground.enabled": false, "bashInterceptor.enabled": false },
		{ tuiTranscript: true, getToolByName: name => tools.get(name) },
	);
	tools.set("write", new WriteTool(session));
	tools.set("bash", new BashTool(session));
	return session;
}

const CELLS = {
	js: "await tool.write({ path: 'out://', content: '## First' }); await tool.bash({ command: 'printf second > out://' })",
	py: "await tool.write({'path': 'out://', 'content': '## First'})\nawait tool.bash({'command': 'printf second > out://'})",
};

describe("eval replies through out://", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: carries bridged writes and bash redirects to out:// as replies, live and in the result`,
			async () => {
				const frames: (EvalToolDetails | undefined)[] = [];
				const result = await new EvalTool(makeSession()).execute(
					"call",
					{ language, code: CELLS[language] },
					undefined,
					update => frames.push(update.details),
				);
				expect(result.isError).not.toBe(true);
				expect(result.details?.replies).toEqual(["## First", "second"]);
				// The first reply reaches the card before the cell finishes.
				expect(frames.some(details => details?.replies?.length === 1)).toBe(true);
			},
		);
	}

	it("refuses a bridged reply where nothing would draw it", async () => {
		const call = callSessionTool("write", { path: "out://", content: "unseen" }, { session: makeSession() });
		await expect(call).rejects.toThrow("do not reach the user");
	});
});
