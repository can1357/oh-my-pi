import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type AgentToolContext, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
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

	it("applies a patch-mode entry's diff even when it also carries replacement text", async () => {
		// The entry's `diff` once lost to its stray `oldText`/`newText`, which ran as a different replacement.
		using tmp = TempDir.createSync("@omp-edit-shape-");
		const file = path.join(tmp.path(), "a.txt");
		await Bun.write(file, SOURCE);
		const result = await run(editTool(tmp.path(), "patch"), {
			path: file,
			edits: [{ diff: "@@\n-beta\n+delta\n", oldText: "beta", newText: "gamma" }],
		});
		expect(result.isError).toBeFalsy();
		expect(await Bun.file(file).text()).toBe("alpha\ndelta\n");
	});

	it.each([
		["the path is missing", { edits: JSON.stringify([{ oldText: "beta", newText: "gamma" }]) }, "path"],
		["an entry has no old text", { path: "a.txt", edits: [{ newText: "gamma" }] }, "old_string"],
		[
			"an entry is a patch instruction the mode does not read",
			{ path: "a.txt", edits: [{ diff: "@@\n-beta\n+delta\n", oldText: "beta", newText: "gamma" }] },
			"input",
		],
	])("still refuses the call when %s", (_label, args, field) => {
		using tmp = TempDir.createSync("@omp-edit-shape-");
		expect(() => validate(editTool(tmp.path(), "hashline"), args)).toThrow(`${field} must be a string (was missing)`);
	});
});

describe("approval of a replacement in magic mode", () => {
	let originalAgentDir: string;
	let tmp: TempDir;
	beforeEach(() => {
		originalAgentDir = getAgentDir();
		tmp = TempDir.createSync("@omp-edit-shape-");
		setAgentDir(path.join(tmp.path(), "agent"));
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		tmp.removeSync();
	});

	it("asks before writing into a restricted folder", async () => {
		// The replacement once skipped the replace inspection, so approval saw no target and yolo ran it unasked.
		const cwd = tmp.path();
		const restricted = path.join(cwd, "restricted");
		const target = path.join(restricted, "secret.txt");
		await Bun.write(target, SOURCE);
		const authStorage = await AuthStorage.create(path.join(cwd, "testauth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const sessionManager = SessionManager.inMemory(cwd);
			const select = vi.fn(async () => "Deny");
			const runner = new ExtensionRunner([], new ExtensionRuntime(), getAgentDir(), sessionManager, modelRegistry);
			runner.initialize(
				{} as Parameters<ExtensionRunner["initialize"]>[0],
				{} as Parameters<ExtensionRunner["initialize"]>[1],
				undefined,
				{ select } as unknown as ExtensionUIContext,
			);
			const edit = editTool(cwd, "magic");
			const context = {
				sessionManager,
				modelRegistry,
				settings: Settings.isolated({ "tools.approvalMode": "yolo", "tools.restrictedFolders": [restricted] }),
			} as unknown as AgentToolContext;
			const args = validate(edit, { path: "restricted/secret.txt", old_str: "beta", new_str: "gamma" });

			await expect(
				new ExtensionToolWrapper(edit, runner).execute("call-1", args as never, undefined, undefined, context),
			).rejects.toThrow("Tool call denied by user: edit");
			expect(select).toHaveBeenCalledTimes(1);
			expect(await Bun.file(target).text()).toBe(SOURCE);
		} finally {
			authStorage.close();
		}
	});
});

describe("payload-mode calls without their `input`", () => {
	it.each([
		// The path once became the payload and drew a hashline parse error about the path itself.
		["a path", { path: "greet.py" }],
		// The list once became the patch text and drew "File not found: [{…".
		["a JSON-encoded patch list", { edits: JSON.stringify([{ op: "update", diff: "@@\n-a\n+b" }]) }],
	])("refuses a call that sends %s instead of reading it as the payload", (_label, args) => {
		using tmp = TempDir.createSync("@omp-edit-shape-");
		expect(() => validate(editTool(tmp.path(), "hashline"), args)).toThrow("input must be a string (was missing)");
	});

	it("takes a payload written into the intent field out of it, as the agent loop requires to run the call", () => {
		using tmp = TempDir.createSync("@omp-edit-shape-");
		const patch = "[a.ts#1A2B]\nPUT 1.=1:\n+x";
		expect(editTool(tmp.path(), "hashline").adaptArguments({ [INTENT_FIELD]: patch })?.arguments).toEqual({
			input: patch,
		});
	});

	it.each(["Fixing the greeting typo", "add a cache line\n"])(
		"leaves a one-line `i` (%j) as the intent, so the call fails for its missing input",
		intent => {
			using tmp = TempDir.createSync("@omp-edit-shape-");
			expect(editTool(tmp.path(), "hashline").adaptArguments({ [INTENT_FIELD]: intent })).toBeUndefined();
		},
	);
});
