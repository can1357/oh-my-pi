import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { codemodePresenter } from "../../../src/ui/tools/codemode";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const env = staticEnvironment(loadThemeSync("dark"));
const args = { code: "const out = await tools.bash({ command: 'printf hi' });\nreturn out;" };

test("paints the script, nested calls, output, and footer", () => {
	const call = new ToolCall({ id: "cm-1", name: "codemode", presenter: codemodePresenter, args });
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [{ type: "text", text: "Script completed\nWall time 0.4 seconds\nOutput:\nhi" }],
			details: {
				calls: [
					{ id: "cm-1/1", name: "bash", args: '{"command":"printf hi"}', status: "ok", durationMs: 12 },
					{ id: "cm-1/2", name: "read", args: '{"path":"x"}', status: "error", error: "boom", durationMs: 3 },
				],
			},
		},
		false,
	);
	const rows = plainToolRows(call, env, 100).join("\n");
	expect(rows).toContain("Codemode");
	expect(rows).toContain("Script");
	expect(rows).toContain("tools.bash");
	expect(rows).toContain("Calls");
	expect(rows).toContain("#1 bash");
	expect(rows).toContain('{"command":"printf hi"}');
	expect(rows).toContain("boom");
	expect(rows).toContain("Output");
	expect(rows).toContain("hi");
	expect(rows).toContain("Done");
});

test("paints a timed-out script as timed out", () => {
	const call = new ToolCall({ id: "cm-2", name: "codemode", presenter: codemodePresenter, args });
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [{ type: "text", text: "Script failed\nWall time 1.0 seconds\nOutput:\nScript timed out: 1s" }],
			details: { calls: [], failureKind: "timeout" },
			isError: true,
		},
		false,
	);
	const rows = plainToolRows(call, env, 100).join("\n");
	expect(rows).toContain("Timed out");
	expect(rows).toContain("Script timed out");
});

test("streams nested calls while the script is still running", () => {
	const call = new ToolCall({ id: "cm-3", name: "codemode", presenter: codemodePresenter, args });
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [],
			details: {
				calls: [{ id: "cm-3/1", name: "bash", args: '{"command":"sleep 5"}', status: "running" }],
			},
		},
		true,
	);
	const rows = plainToolRows(call, env, 100).join("\n");
	expect(rows).toContain("Running");
	expect(rows).toContain("#1 bash");
	expect(rows).toContain("sleep 5");
});

test("shows an image placeholder when the terminal cannot draw images", () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	const call = new ToolCall({
		id: "cm-4",
		name: "codemode",
		presenter: codemodePresenter,
		args: { code: "await image(png);" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "image", data: png, mimeType: "image/png" },
			],
			details: { calls: [] },
		},
		false,
	);
	const rows = plainToolRows(call, env, 100).join("\n");
	expect(rows).toContain("[Image: image/png");
});
