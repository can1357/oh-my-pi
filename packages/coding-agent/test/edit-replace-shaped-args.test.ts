import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { toolSession } from "./helpers/Ucodingagen27";

const SOURCE = "alpha\nbeta\n";

/** The `edit` tool a session in `mode` registers: the mode comes from settings, as it does for a real session. */
function editTool(cwd: string, mode: string): EditTool {
	return new EditTool(toolSession(cwd, { settings: Settings.isolated({ "edit.mode": mode }) }));
}

/** What the agent loop hands `execute` for a call with these arguments; throws the model-facing validation error. */
function validate(tool: Tool, args: Record<string, unknown>): Record<string, unknown> {
	return validateAgentToolArguments(tool, { type: "toolCall", id: "call-1", name: "edit", arguments: args });
}

async function run(tool: EditTool, args: Record<string, unknown>) {
	return tool.execute("call-1", validate(tool, args) as never);
}

describe("edit calls in another harness's replace shape", () => {
	it.each(["hashline", "patch", "apply_patch", "sloppy", "replace", "magic"])(
		"applies a JSON-encoded edits list in %s mode",
		async mode => {
			using tmp = TempDir.createSync("@omp-edit-shape-");
			const file = path.join(tmp.path(), "a.txt");
			await Bun.write(file, SOURCE);
			const result = await run(editTool(tmp.path(), mode), {
				path: file,
				edits: JSON.stringify([{ oldText: "beta", newText: "gamma" }]),
			});
			expect(result.isError).toBeFalsy();
			expect(await Bun.file(file).text()).toBe("alpha\ngamma\n");
		},
	);

	it.each([
		["one flat replacement", { old_str: "beta", new_str: "gamma" }, "alpha\ngamma\n"],
		[
			"a list whose entries spell the fields differently, applied in order",
			{
				edits: [
					{ oldString: "alpha", newString: "ALPHA" },
					{ old: "ALPHA\nbeta", new: "ALPHA\ngamma" },
				],
			},
			"ALPHA\ngamma\n",
		],
	])("applies %s", async (_label, args, expected) => {
		using tmp = TempDir.createSync("@omp-edit-shape-");
		const file = path.join(tmp.path(), "a.txt");
		await Bun.write(file, SOURCE);
		const result = await run(editTool(tmp.path(), "hashline"), { path: file, ...args });
		expect(result.isError).toBeFalsy();
		expect(await Bun.file(file).text()).toBe(expected);
	});

	it.each([
		["the path is missing", { edits: JSON.stringify([{ oldText: "beta", newText: "gamma" }]) }, "path"],
		["an entry has no old text", { path: "a.txt", edits: [{ newText: "gamma" }] }, "old_string"],
	])("still refuses the call when %s", (_label, args, field) => {
		using tmp = TempDir.createSync("@omp-edit-shape-");
		expect(() => validate(editTool(tmp.path(), "hashline"), args)).toThrow(`${field} must be a string (was missing)`);
	});
});

describe("hashline calls that name their file in `path`", () => {
	it("refuses a call with no payload instead of reading the path as one", () => {
		// The path once became the payload and drew a hashline parse error about the path itself.
		using tmp = TempDir.createSync("@omp-edit-shape-");
		expect(() => validate(editTool(tmp.path(), "hashline"), { path: "greet.py" })).toThrow(
			"input must be a string (was missing)",
		);
	});
});
