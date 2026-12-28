import { describe, expect, test } from "bun:test";
import type { PythonExecutionMessage } from "../src/session/transcript/messages";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

const pythonMessage = {
	role: "pythonExecution",
	code: "n = 3\nprint(0 < n < 4)",
	output: "True",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	timestamp: Date.UTC(2026, 0, 1, 0, 0, 2),
} satisfies PythonExecutionMessage;
const legacyCode = "console.log(legacyGreeting)";
const legacyOutput = "Hello from JavaScript";

function renderExecutionHistory() {
	const { document } = renderExportViewer(
		[
			messageEntry("bash", null, {
				role: "bashExecution",
				command: "pwd",
				output: "/tmp/workspace",
				exitCode: 0,
				cancelled: false,
				truncated: false,
			}),
			messageEntry("python", "bash", pythonMessage, 2),
			messageEntry(
				"legacy-js",
				"python",
				{
					role: "jsExecution",
					code: legacyCode,
					output: legacyOutput,
					exitCode: 0,
					cancelled: false,
					truncated: false,
				},
				3,
			),
			// The current leaf stays visible even when it doesn't match the search.
			messageEntry("leaf", "legacy-js", { role: "user", content: "Continue" }, 4),
		],
		"leaf",
	);
	const search = (query: string) => {
		const input = document.getElementById("tree-search")!;
		Object.assign(input, { value: query });
		input.dispatchEvent(new document.defaultView!.Event("input"));
		return Array.from(document.querySelectorAll("#tree-container .tree-node"), row =>
			row.getAttribute("data-id"),
		).sort();
	};
	return { document, search };
}

describe("HTML export execution history", () => {
	test("shows Python code and output in the transcript and previews the code in the sidebar", () => {
		const { document } = renderExecutionHistory();
		expect(document.querySelector("#entry-python .tool-command")?.textContent).toContain(pythonMessage.code);
		expect(document.querySelector("#entry-python .tool-output")?.textContent).toBe(pythonMessage.output);
		const preview = document.querySelector('.tree-node[data-id="python"] .tree-content')?.textContent;
		expect(preview).toContain("[python]");
		expect(preview).toContain("n = 3 print(0 < n < 4)");
	});

	test("does not show a failure or exit label for a Python record without an exit code", () => {
		const { document } = renderExportViewer(
			[messageEntry("python", null, { ...pythonMessage, exitCode: undefined })],
			"python",
		);
		const execution = document.getElementById("entry-python");
		expect(execution?.classList.contains("error")).toBeFalse();
		expect(execution?.textContent).not.toContain("(exit ");
	});

	test("finds a non-leaf Python execution by its code and still finds bash by its command", () => {
		const { search } = renderExecutionHistory();
		expect(search("pwd")).toEqual(["bash", "leaf"]);
		expect(search("0 < n < 4")).toEqual(["leaf", "python"]);
	});

	test("keeps historical JavaScript executions visible and searchable", () => {
		const { document, search } = renderExecutionHistory();
		expect(document.querySelector("#entry-legacy-js .tool-command")?.textContent).toContain(legacyCode);
		expect(document.querySelector("#entry-legacy-js .tool-output")?.textContent).toBe(legacyOutput);
		const preview = document.querySelector('.tree-node[data-id="legacy-js"] .tree-content')?.textContent;
		expect(preview).toContain("[js]");
		expect(preview).toContain(legacyCode);
		expect(search("legacyGreeting")).toEqual(["leaf", "legacy-js"]);
	});
});
