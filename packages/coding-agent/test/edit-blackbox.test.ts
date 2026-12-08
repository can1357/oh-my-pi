import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore, type PatchParams } from "@oh-my-pi/pi-coding-agent/edit";
import { formatHashlineHeader } from "@oh-my-pi/pi-coding-agent/tools/hashline-format";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

const MODEL = "openai/gpt-5.6";
const SOURCE = "export function value(): number {\n\treturn 1;\n}\n";

let tempDir: string;
let agentDir: string;
let logPath: string;
let settings: Settings;
let session: ToolSession;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-edit-blackbox-"));
	agentDir = path.join(tempDir, "agent");
	logPath = path.join(agentDir, "edit-blackbox.jsonl");
	await fs.mkdir(agentDir, { recursive: true });
	settings = await Settings.loadIsolated({
		cwd: tempDir,
		agentDir,
		inMemory: true,
		overrides: { "edit.enforceSeenLines": false, "edit.blackbox.enabled": true },
	});
	session = toolSession(tempDir, { settings, getActiveModelString: () => MODEL });
});

afterEach(async () => {
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

async function writeFixture(name: string): Promise<string> {
	const absolutePath = path.join(tempDir, name);
	await Bun.write(absolutePath, SOURCE);
	return absolutePath;
}

describe("edit parse-regression blackbox", () => {
	test("is disabled by default", async () => {
		const disabledSettings = await Settings.loadIsolated({
			cwd: tempDir,
			agentDir,
			inMemory: true,
			overrides: { "edit.enforceSeenLines": false },
		});
		const disabledSession = toolSession(tempDir, { settings: disabledSettings, getActiveModelString: () => MODEL });
		const filePath = await writeFixture("disabled.ts");

		const result = await new EditTool(disabledSession, "replace").execute("disabled", {
			path: "disabled.ts",
			old_string: "return 1;",
			new_string: "return (;",
		});

		expect(await Bun.file(filePath).text()).toContain("return (;");
		expect(await Bun.file(logPath).exists()).toBe(false);
		// The parse-regression warning is independent of blackbox recording.
		const text = resultText(result);
		expect(text).toMatch(/no longer parses after this edit/);
	});
	test("does not warn when tree-sitter misreads valid Markdown", async () => {
		const table = "| case | before | after |\n|---|---|---|\n| a | 1 | 2 |\n";
		await Bun.write(path.join(tempDir, "notes.md"), table);

		const result = await new EditTool(session, "replace").execute("markdown", {
			path: "notes.md",
			old_string: "| a | 1 | 2 |",
			new_string: "| a | 1 | 2 |\n| b |||",
		});

		expect(await Bun.file(path.join(tempDir, "notes.md")).text()).toBe(`${table}| b |||\n`);
		const text = resultText(result);
		expect(text).not.toMatch(/no longer parses/);
		expect(await Bun.file(logPath).exists()).toBe(false);
	});

	test("appends valid-to-invalid transitions from every edit variant", async () => {
		await fs.appendFile(logPath, '{"seed":true}\n');
		const before = "return 1;";
		const after = "return (;";
		const tag = getEditStore(session).recordSnapshot(await writeFixture("hashline.ts"), SOURCE, undefined);
		const variants = {
			replace: { path: "replace.ts", old_string: before, new_string: after },
			patch: {
				path: "patch.ts",
				edits: [{ op: "update", diff: `@@\n-\t${before}\n+\t${after}` }],
			} satisfies PatchParams,
			apply_patch: {
				input: `*** Begin Patch\n*** Update File: apply_patch.ts\n@@\n-\t${before}\n+\t${after}\n*** End Patch\n`,
			},
			hashline: { input: `${formatHashlineHeader("hashline.ts", tag)}\nPUT 2-2:\n+\t${after}` },
			sloppy: { input: `*** Edit File: sloppy.ts\n*** Find\n\t${before}\n*** Replace\n\t${after}` },
		};
		const expected = [];
		for (const [variant, arg] of Object.entries(variants)) {
			const filePath =
				variant === "hashline" ? path.join(tempDir, "hashline.ts") : await writeFixture(`${variant}.ts`);
			await new EditTool(session, variant as EditMode).execute(variant, arg);
			expected.push({ prev: SOURCE, new: await Bun.file(filePath).text(), model: MODEL, variant, arg });
		}

		const lines = (await Bun.file(logPath).text()).trimEnd().split("\n");
		expect(JSON.parse(lines[0])).toEqual({ seed: true });
		expect(lines.slice(1).map(line => JSON.parse(line))).toEqual(expected);
	});

	test("does not record valid or already-invalid transitions", async () => {
		await writeFixture("valid.ts");
		const result = await new EditTool(session, "replace").execute("valid", {
			path: "valid.ts",
			old_string: "return 1;",
			new_string: "return 2;",
		});

		expect(resultText(result)).not.toMatch(/no longer parses/);

		await Bun.write(path.join(tempDir, "invalid.ts"), "export const value = (;\n");
		await new EditTool(session, "replace").execute("already-invalid", {
			path: "invalid.ts",
			old_string: "value",
			new_string: "next",
		});

		expect(await Bun.file(logPath).exists()).toBe(false);
	});

	test("treats an empty supported source as parseable", async () => {
		await writeFixture("empty.ts");
		await new EditTool(session, "replace").execute("empty", {
			path: "empty.ts",
			old_string: SOURCE,
			new_string: "",
		});

		expect(await Bun.file(path.join(tempDir, "empty.ts")).text()).toBe("");
		expect(await Bun.file(logPath).exists()).toBe(false);
	});
});
