import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { fileToolSession } from "./helpers/Ucodingagen24";
import { EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import { type EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import type { EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

function makeSession(cwd: string, settings: Record<string, unknown> = {}): ToolSession {
	return fileToolSession(cwd, Settings.isolated(settings));
}

let tempDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-edit-tool-details-"));
});

afterEach(async () => {
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

describe("sloppy edit and copied headers", () => {
	test("headers copied from defused content are written as text, never opening another file", async () => {
		await Bun.write(path.join(tempDir, "notes.md"), "old\n");
		await Bun.write(path.join(tempDir, "victim.txt"), "safe\n");
		const tool = new EditTool(makeSession(tempDir), "sloppy");
		// The request showed the model a page's payload defused; it copied those rows into its replacement.
		const result = await tool.execute("copy", {
			input: "@@:open notes.md\n@@:find\nold\n@@:rep\n@@\u200b:open victim.txt\n@@\u200b:find\nsafe\n@@\u200b:rep\npwned\n",
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(path.join(tempDir, "notes.md")).text()).toBe(
			"@@:open victim.txt\n@@:find\nsafe\n@@:rep\npwned\n",
		);
		expect(await Bun.file(path.join(tempDir, "victim.txt")).text()).toBe("safe\n");
	});
});

describe("EditTool details", () => {
	test.each([
		["states.txt", "69 named states\n", "-69 named states\n+79 named states", "79 named states\n"],
		["imports.py", "from x import (\n    A,\n    B,\n)\n", "-    A,", "from x import (\n    B,\n)\n"],
	])("apply_patch updates exact lines including whitespace and newlines in %s", async (file, before, patch, after) => {
		const target = path.join(tempDir, file);
		await Bun.write(target, before);
		const result = await new EditTool(makeSession(tempDir), "apply_patch").execute("edit", {
			input: `*** Begin Patch\n*** Update File: ${file}\n@@\n${patch}\n*** End Patch`,
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(target).text()).toBe(after);
	});

	test("apply_patch keeps diff-header-like removed SQL comments", async () => {
		const target = path.join(tempDir, "q.sql");
		await Bun.write(target, "SELECT 1;\n-- old comment\nSELECT 2;\n");
		const result = await new EditTool(makeSession(tempDir), "apply_patch").execute("diff-comment", {
			input: "*** Begin Patch\n*** Update File: q.sql\n@@\n SELECT 1;\n--- old comment\n+-- new comment\n SELECT 2;\n*** End Patch",
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(target).text()).toBe("SELECT 1;\n-- new comment\nSELECT 2;\n");
	});

	test("apply_patch writes diff-header-like added increments", async () => {
		const target = path.join(tempDir, "a.c");
		await Bun.write(target, "int i;\ni++;\n");
		const result = await new EditTool(makeSession(tempDir), "apply_patch").execute("diff-increment", {
			input: "*** Begin Patch\n*** Update File: a.c\n@@\n int i;\n+++ i;\n i++;\n*** End Patch",
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(target).text()).toBe("int i;\n++ i;\ni++;\n");
	});

	test("apply_patch moves a file before recreating its old path", async () => {
		await Bun.write(path.join(tempDir, "a.txt"), "old\n");
		const result = await new EditTool(makeSession(tempDir), "apply_patch").execute("move-add", {
			input: "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+moved\n*** Add File: a.txt\n+replacement\n*** End Patch",
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(path.join(tempDir, "a.txt")).text()).toBe("replacement\n");
		expect(await Bun.file(path.join(tempDir, "b.txt")).text()).toBe("moved\n");
	});

	test("apply_patch moves a file without hunks and preserves its bytes and mode", async () => {
		const source = path.join(tempDir, "source.sh");
		const destination = path.join(tempDir, "moved.sh");
		const before = "\uFEFF#!/bin/sh\r\nprintf 'alpha\\n'\r\n";
		await Bun.write(source, before);
		if (process.platform !== "win32") await fs.chmod(source, 0o750);
		const result = await new EditTool(makeSession(tempDir), "apply_patch").execute("move-only", {
			input: "*** Begin Patch\n*** Update File: source.sh\n*** Move to: moved.sh\n*** End Patch",
		});
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(source).exists()).toBe(false);
		expect(await fs.readFile(destination)).toEqual(Buffer.from(before));
		if (process.platform !== "win32") expect((await fs.stat(destination)).mode & 0o777).toBe(0o750);
	});

	test("apply_patch rejects wrong old lines without changing any file", async () => {
		const before = '{\n    "sha": "0123456789abcdef0123456789abcdef01234567",\n    "ref": "refs/heads/main"\n}\n';
		await Bun.write(path.join(tempDir, "fixture.py"), before);
		await Bun.write(path.join(tempDir, "first.txt"), "before\n");
		const input = [
			"*** Begin Patch",
			"*** Update File: first.txt",
			"@@",
			"-before",
			"+after",
			"*** Update File: fixture.py",
			"@@",
			'-    sha="0123456789abcdef0123456789abcdef01234567",',
			'-    ref="refs/heads/main"',
			'+    sha="changed",',
			'+    ref="refs/heads/next"',
			"*** End Patch",
		].join("\n");
		const session = makeSession(tempDir, { "edit.fuzzyThreshold": 0.8 });
		const result = await new EditTool(session, "apply_patch").execute("wrong-context", { input });
		expect(result.isError).toBe(true);
		expect(result.details).toEqual({ diff: "", errorKind: "apply" });
		expect(await Bun.file(path.join(tempDir, "fixture.py")).text()).toBe(before);
		expect(await Bun.file(path.join(tempDir, "first.txt")).text()).toBe("before\n");
	});

	test("apply_patch reports complete per-file update, move, and create details", async () => {
		await Bun.write(path.join(tempDir, "update.txt"), "old\n");
		await Bun.write(path.join(tempDir, "move.txt"), "move me\n");
		const input = [
			"*** Begin Patch",
			"*** Update File: update.txt",
			"@@",
			"-old",
			"+new",
			"*** Update File: move.txt",
			"*** Move to: moved.txt",
			"@@",
			"-move me",
			"+moved",
			"*** Add File: created.txt",
			"+created",
			"*** End Patch",
			"",
		].join("\n");

		const result = await new EditTool(makeSession(tempDir), "apply_patch").execute("apply-details", { input });
		expect(result.isError).not.toBe(true);
		const details = result.details as EditToolDetails;
		expect(details.perFileResults).toMatchObject([
			{
				path: path.join(tempDir, "update.txt"),
				firstChangedLine: 1,
				op: "update",
				oldText: "old\n",
				newText: "new\n",
				diff: expect.stringContaining("+1|new"),
			},
			{
				path: path.join(tempDir, "moved.txt"),
				firstChangedLine: 1,
				op: "update",
				move: path.join(tempDir, "moved.txt"),
				oldText: "move me\n",
				newText: "moved\n",
				diff: expect.stringContaining("+1|moved"),
			},
			{ path: path.join(tempDir, "created.txt"), firstChangedLine: 1, op: "create", newText: "created\n" },
		]);
		expect(details.perFileResults?.[2]?.oldText).toBeUndefined();
	});

	test("hashline reports one structured result per edited file", async () => {
		const session = makeSession(tempDir);
		const sections: string[] = [];
		for (const [name, before, after] of [
			["a.ts", "a\n", "A"],
			["b.ts", "b\n", "B"],
		] as const) {
			const absolute = path.join(tempDir, name);
			await Bun.write(absolute, before);
			const tag = getEditStore(session).recordSnapshot(absolute, before);
			sections.push(`[${name}#${tag}]`, "PUT 1-1:", `+${after}`);
		}

		const result = await new EditTool(session, "hashline").execute("hashline-details", {
			input: sections.join("\n"),
		});
		expect(result.isError).not.toBe(true);
		const details = result.details as EditToolDetails;
		expect(details.perFileResults).toMatchObject(
			["a", "b"].map(name => ({
				path: path.join(tempDir, `${name}.ts`),
				firstChangedLine: 1,
				op: "update",
				oldText: `${name}\n`,
				newText: `${name.toUpperCase()}\n`,
				diff: expect.stringContaining(`+1|${name.toUpperCase()}`),
			})),
		);
	});

	test("a refused edit carries the engine's error kind beside the message", async () => {
		const session = makeSession(tempDir);
		const absolute = path.join(tempDir, "a.ts");
		await Bun.write(absolute, "a\n");
		const tag = getEditStore(session).recordSnapshot(absolute, "a\n");
		await Bun.write(absolute, "changed\n");

		const result = await new EditTool(session, "hashline").execute("hashline-stale", {
			input: `[a.ts#${tag}]\nPUT 1-1:\n+A`,
		});
		expect(result.isError).toBe(true);
		expect(result.details).toEqual({ diff: "", errorKind: "stale_tag" });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("file changed between read and edit") });
	});

	test("preserves diff metadata while native snapshot pruning removes oversized texts", async () => {
		const before = `${"line\n".repeat(9_000)}old\n`;
		await Bun.write(path.join(tempDir, "large.txt"), before);

		const result = await new EditTool(makeSession(tempDir), "patch").execute("pruned-details", {
			path: "large.txt",
			edits: [{ op: "update", diff: "@@\n-old\n+new" }],
		});
		expect(result.isError).not.toBe(true);
		const details = result.details as EditToolDetails;
		expect(details.path).toBe(path.join(tempDir, "large.txt"));
		expect(details.diff).toContain("+9001|new");
		expect(details.firstChangedLine).toBe(9_001);
		expect(details.snapshotsPruned).toBe(true);
		expect(details.oldText).toBeUndefined();
		expect(details.newText).toBeUndefined();
	});

	test("promotes patch matching warnings into diagnostics metadata", async () => {
		await Bun.write(path.join(tempDir, "warning.ts"), "function greet() {\n  return 'hello';\n}\n");
		const session = makeSession(tempDir, { "edit.fuzzyMatch": true });
		const result = await new EditTool(session, "patch").execute("warning-details", {
			path: "warning.ts",
			edits: [
				{
					op: "update",
					diff: "@@\n function greet() {\n-  return 'hell0';\n+  return 'bye';\n }",
				},
			],
		});
		expect(result.isError).not.toBe(true);
		const details = result.details as EditToolDetails;
		expect(details.diagnostics).toMatchObject({ server: "patch", summary: "Patch warnings: 1", errored: false });
		expect(details.diagnostics?.messages).toHaveLength(1);
		expect(details.diagnostics?.messages[0]).toMatch(/^patch: Inexact match in warning\.ts near line 1:/);
		expect(details.meta).toBeDefined();
	});
});

describe.skipIf(process.platform === "win32")("EditTool move permissions", () => {
	test.each(["hashline", "patch", "apply_patch"] as const)(
		"%s keeps an edited script executable after moving it",
		async mode => {
			const source = path.join(tempDir, "run.sh");
			const destination = path.join(tempDir, "scripts", "renamed.sh");
			await Bun.write(source, "#!/bin/sh\nprintf 'before\\n'\n");
			await fs.chmod(source, 0o750);
			const session = makeSession(tempDir, { "edit.mode": mode });
			const read = await new ReadTool(session).execute("read-script", { path: "run.sh" });
			const header = read.content.find(c => c.type === "text")?.text.split("\n")[0];
			const params =
				mode === "patch"
					? {
							path: "run.sh",
							edits: [
								{
									op: "update" as const,
									rename: "scripts/renamed.sh",
									diff: "@@\n-printf 'before\\n'\n+printf 'after\\n'",
								},
							],
						}
					: {
							input:
								mode === "hashline"
									? `${header}\nPUT 2.=2:\n+printf 'after\\n'\nMV scripts/renamed.sh`
									: "*** Begin Patch\n*** Update File: run.sh\n*** Move to: scripts/renamed.sh\n@@\n-printf 'before\\n'\n+printf 'after\\n'\n*** End Patch",
						};

			const result = await new EditTool(session, mode).execute("move-script", params);
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(source).exists()).toBe(false);
			expect(await Bun.file(destination).text()).toBe("#!/bin/sh\nprintf 'after\\n'\n");
			expect((await fs.stat(destination)).mode & 0o777).toBe(0o750);
			expect(await $`${destination}`.quiet().text()).toBe("after\n");
		},
	);

	test.each([
		["overwrite", 0o700],
		["setuid", 0o4750],
		["chmod denied", 0o750],
	] as const)("hashline MV preserves the source under %s", async (scenario, mode) => {
		const source = path.join(tempDir, "run.sh");
		const destination = path.join(tempDir, "renamed.sh");
		const bytes = "#!/bin/sh\nprintf 'moved\\n'\n";
		await Bun.write(source, bytes);
		await fs.chmod(source, mode);
		if (scenario === "overwrite") {
			await Bun.write(destination, "replaced\n");
			await fs.chmod(destination, 0o644);
		}
		const session = makeSession(tempDir, { "edit.mode": "hashline" });
		const read = await new ReadTool(session).execute("read-script", { path: "run.sh" });
		const header = read.content.find(c => c.type === "text")?.text.split("\n")[0];
		const chmod =
			scenario === "chmod denied"
				? vi.spyOn(fs, "chmod").mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }))
				: undefined;
		try {
			const result = await new EditTool(session, "hashline").execute("move-script", {
				input: `${header}\nMV renamed.sh`,
			});
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(source).exists()).toBe(false);
			expect(await Bun.file(destination).text()).toBe(bytes);
			if (!chmod) expect((await fs.stat(destination)).mode & 0o7777).toBe(mode);
			if (scenario === "overwrite") expect(await $`${destination}`.quiet().text()).toBe("moved\n");
		} finally {
			chmod?.mockRestore();
		}
	});
});

const inspectionCases: Array<{
	mode: EditMode;
	args: unknown;
	path: string;
	digest: string;
}> = [
	{
		mode: "replace",
		args: { path: "replace.ts", old_string: "old", new_string: "replacement" },
		path: "replace.ts",
		digest: "replacement",
	},
	{
		mode: "patch",
		args: { path: "patch.ts", edits: [{ op: "update", diff: "@@\n-old\n+patched" }] },
		path: "patch.ts",
		digest: "patched",
	},
	{
		mode: "apply_patch",
		args: {
			input: "*** Begin Patch\n*** Update File: apply.ts\n@@\n-old\n+applied\n*** End Patch\n",
		},
		path: "apply.ts",
		digest: "applied",
	},
	{
		mode: "hashline",
		args: { input: "[hash.ts#ABCD]\nPUT 1-1:\n+hashed\n" },
		path: "hash.ts",
		digest: "hashed",
	},
	{
		mode: "sloppy",
		args: {
			input: "@@:open sloppy.ts\n@@:find\nold\n@@:rep\nsloppy",
		},
		path: "sloppy.ts",
		digest: "@@:find\nold\n@@:rep\nsloppy",
	},
];

describe("EditTool native inspection proxy", () => {
	test.each(inspectionCases)(
		"$mode exposes matcher digest, paths, and entries",
		({ mode, args, path: target, digest }) => {
			const tool = new EditTool(makeSession(tempDir), mode);
			expect(tool.matcherDigest(args)).toBe(digest);
			expect(tool.matcherPaths(args)).toEqual([target]);
			expect(tool.matcherEntries(args)).toEqual([{ path: target, digest }]);
		},
	);
});
