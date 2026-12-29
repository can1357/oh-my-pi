import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { adaptSchemaForStrict, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type InvokedToolResult = { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean };
type PreviewDetails = {
	applied?: boolean;
	files?: string[];
	fileReplacements?: Array<{ path: string; count: number }>;
	totalReplacements?: number;
	parseErrors?: string[];
};

const LEGACY_OP = [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }];
const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content.find(content => content.type === "text")?.text ?? "";
const read = (file: string) => Bun.file(file).text();

let tempDir: string;
beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ast-edit-")));
});
afterEach(async () => {
	await removeWithRetries(tempDir);
});

async function astEdit(overrides: Partial<ToolSession> = {}) {
	const queue = new ToolChoiceQueue();
	const tools = await createTools(
		{
			cwd: tempDir,
			hasUI: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			// Tool command mounting (default-on) would turn ast_edit into a bash command.
			settings: Settings.isolated({ "edit.mode": "hashline", "tools.commands": false }),
			getToolChoiceQueue: () => queue,
			buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
			steer: () => {},
			...overrides,
		},
		["ast_edit"],
	);
	const tool = tools.find(entry => entry.name === "ast_edit")!;
	return {
		tool,
		preview: async (paths: string[], ops: Array<{ pat: string; out: string }> = LEGACY_OP) => {
			const result = await tool.execute("ast-edit", { ops, paths });
			return { text: textOf(result), details: result.details as PreviewDetails };
		},
		apply: async () =>
			(await queue.peekPendingInvoker()!({ action: "apply", reason: "apply preview" })) as InvokedToolResult,
	};
}

const sourceTotal = (result: InvokedToolResult) =>
	(result.details as { sourceResultDetails?: { totalReplacements?: number } }).sourceResultDetails?.totalReplacements;

describe("ast_edit tool", () => {
	it("exposes strict-representable op entries as [{ pat, out }]", async () => {
		const schema = toolWireSchema((await astEdit()).tool);
		const properties = schema.properties as Record<string, Record<string, unknown>>;
		const items = properties.ops.items as Record<string, unknown>;
		expect(properties.ops.type).toBe("array");
		expect(items).toMatchObject({
			type: "object",
			required: ["pat", "out"],
			properties: { pat: { type: "string" }, out: { type: "string" } },
		});
		expect(properties.preview).toBeUndefined();
		expect(adaptSchemaForStrict(schema, true).strict).toBe(true);
	});

	it("previews +/- hashline-numbered lines and applies the pending action", async () => {
		const filePath = path.join(tempDir, "legacy.ts");
		await Bun.write(filePath, "legacyWrap(x, value)\n");
		const { preview, apply } = await astEdit();
		const { text, details } = await preview([filePath]);
		const lines = text.split("\n");
		const removed = lines.find(line => line.startsWith("-"))!;
		const added = lines.find(line => line.startsWith("+"))!;
		expect(removed).toMatch(/^-\d+:/);
		expect(added).toMatch(/^\+\d+:/);
		expect(removed.split(":", 1)[0].length).toBe(added.split(":", 1)[0].length);
		expect(details.applied).toBe(false);

		const result = await apply();
		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toContain("Applied 1 replacement in 1 file.");
		expect(sourceTotal(result)).toBe(1);
		expect(await read(filePath)).toContain("modernWrap(x, value)");
	});

	it("reports and applies relative explicit file targets under their own paths", async () => {
		const first = path.join(tempDir, "server", "public", "session.ts");
		const second = path.join(tempDir, "client.ts");
		await Bun.write(first, "legacyWrap(a, b)\n");
		await Bun.write(second, "legacyWrap(c, d)\n");
		const { preview, apply } = await astEdit();
		const { details } = await preview(["server/public/session.ts", "client.ts"]);
		expect([...details.files!].sort()).toEqual(["client.ts", "server/public/session.ts"]);
		expect((await apply()).isError).toBeUndefined();
		expect(await read(first)).toBe("modernWrap(a, b)\n");
		expect(await read(second)).toBe("modernWrap(c, d)\n");
	});

	it("rewrites a file once when several paths cover it", async () => {
		const files = ["a/x/one.ts", "a/x/y/two.ts", "a/x/y/two.js", "b/three.ts"];
		await Bun.write(path.join(tempDir, "keep.ts"), "foo(1);\n");
		const wrap = [{ pat: "foo($A)", out: "foo(wrap($A))" }];
		for (const [paths, changed] of [
			[["a/x", "b", "a/x/y"], files],
			[["a/x/y", "b", "a/x"], files],
			[["a/x/y/two.ts", "b", "a/x"], files],
			// Neither glob finds every file of the other.
			[["a/x/**/*.ts", "b", "a/x/y/*.js"], files],
			[["a/x/y/*.js", "b", "a/x/*.ts"], files.filter(file => file !== "a/x/y/two.ts")],
		]) {
			for (const file of files) await Bun.write(path.join(tempDir, file), "foo(1);\n");
			const { preview, apply } = await astEdit();
			const shown = await preview(paths, wrap);
			const applied = await apply();
			expect(applied.isError).toBeUndefined();
			const texts = await Promise.all(files.map(file => read(path.join(tempDir, file))));
			expect([paths, texts]).toEqual([
				paths,
				files.map(file => (changed.includes(file) ? "foo(wrap(1));\n" : "foo(1);\n")),
			]);
			expect(shown.details.fileReplacements!.map(({ path: file, count }) => [file, count]).sort()).toEqual(
				changed.map(file => [file, 1]).sort(),
			);
			expect(shown.details.totalReplacements).toBe(changed.length);
			expect(sourceTotal(applied)).toBe(changed.length);
		}
		expect(await read(path.join(tempDir, "keep.ts"))).toBe("foo(1);\n");
	});

	it("rewrites a file once when a path reaches it through a link", async () => {
		await Bun.write(path.join(tempDir, "a", "one.ts"), "foo(1);\n");
		await Bun.write(path.join(tempDir, "b", "two.ts"), "foo(1);\n");
		await fs.symlink("a", path.join(tempDir, "alias"), "junction");
		const { preview, apply } = await astEdit();
		const { details } = await preview(["a", "b", "alias"], [{ pat: "foo($A)", out: "foo(wrap($A))" }]);
		expect((await apply()).isError).toBeUndefined();
		expect(await read(path.join(tempDir, "a", "one.ts"))).toBe("foo(wrap(1));\n");
		expect(details.totalReplacements).toBe(2);
	});

	it("fails stale pending apply when preview no longer matches", async () => {
		const filePath = path.join(tempDir, "legacy.ts");
		await Bun.write(filePath, "legacyWrap(x, value)\n");
		const { preview, apply } = await astEdit();
		expect((await preview([filePath])).details.totalReplacements).toBe(1);
		await Bun.write(filePath, "otherWrap(x, value)\n");

		const result = await apply();
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Preview is stale / no longer matches");
		expect(textOf(result)).toContain("no replacements were applied");
		expect(sourceTotal(result)).toBe(0);
		expect(await read(filePath)).toBe("otherWrap(x, value)\n");
	});

	it("combines globbing from path and glob parameters", async () => {
		const sourceDir = path.join(tempDir, "packages", "pkg-123", "src");
		const files = {
			root: path.join(sourceDir, "root.ts"),
			child: path.join(sourceDir, "nested", "child.ts"),
			ignore: path.join(sourceDir, "ignore.js"),
			outside: path.join(tempDir, "outside.ts"),
		};
		for (const name in files) await Bun.write(files[name as keyof typeof files], `legacyWrap(${name}, arg)\n`);
		const { preview, apply } = await astEdit();
		const { text, details } = await preview([`${tempDir}/packages/pkg-*/src/**/*.ts`]);

		// Multi-level tree output: `## root.ts#<hash>`, then `### child.ts#<hash>` under `## nested/`.
		expect(text).toMatch(/^## root\.ts#[0-9A-F]{4} \(\d+ replacement[s]?\)$/m);
		expect(text).toMatch(/^### child\.ts#[0-9A-F]{4} \(\d+ replacement[s]?\)$/m);
		expect(text).not.toContain("ignore.js");
		expect(text).not.toContain("outside.ts");
		expect(details.totalReplacements).toBe(2);
		expect(details.fileReplacements).toEqual(
			expect.arrayContaining([
				{ path: "packages/pkg-123/src/root.ts", count: 1 },
				{ path: "packages/pkg-123/src/nested/child.ts", count: 1 },
			]),
		);

		await apply();
		expect(await read(files.root)).toContain("modernWrap(root, arg)");
		expect(await read(files.child)).toContain("modernWrap(child, arg)");
		expect(await read(files.ignore)).toContain("legacyWrap(ignore, arg)");
		expect(await read(files.outside)).toContain("legacyWrap(outside, arg)");
	});

	it("infers tlaplus from .tla files for AST edits", async () => {
		const filePath = path.join(tempDir, "Spec.tla");
		await Bun.write(filePath, `---- MODULE Spec ----\nVARIABLE x\n\nInit == x = 0\n\nNext == x' = x + 1\n====\n`);
		const { preview, apply } = await astEdit();
		const { text, details } = await preview([filePath], [{ pat: "Init", out: "Start" }]);
		expect(text).toContain("Start");
		expect(details.totalReplacements).toBe(1);
		expect(details.parseErrors).toBeUndefined();
		await apply();
		expect(await read(filePath)).toContain("Start == x = 0");
	});

	it("names explicit host and local:// file targets alongside directory targets", async () => {
		const artifactsDir = path.join(tempDir, "artifacts");
		const localOpts = { getArtifactsDir: () => artifactsDir, getSessionId: () => "ast-edit-files" };
		const targets: Record<string, string> = {
			"a/example.ts": path.join(tempDir, "a", "example.ts"),
			"b/other.ts": path.join(tempDir, "b", "other.ts"),
			"c/nested/child.ts": path.join(tempDir, "c", "nested", "child.ts"),
			"local://scratch/note.ts": resolveLocalUrlToPath("local://scratch/note.ts", localOpts),
			"local://dir/nested.ts": resolveLocalUrlToPath("local://dir/nested.ts", localOpts),
		};
		for (const file of Object.values(targets)) await Bun.write(file, "legacyWrap(value, other)\n");
		const journaled: Array<{ path: string; before: string | null; after: string | null }> = [];
		const { preview, apply } = await astEdit({
			...localOpts,
			recordFileChange: change => journaled.push({ path: change.path, before: change.before, after: change.after }),
		});
		const { details } = await preview([
			targets["a/example.ts"],
			targets["b/other.ts"],
			"local://scratch/note.ts",
			path.join(tempDir, "c"),
			"local://dir",
		]);
		const expected = Object.keys(targets).sort();
		expect(details.totalReplacements).toBe(5);
		expect([...details.files!].sort()).toEqual(expected);
		expect([...details.fileReplacements!].sort((a, b) => a.path.localeCompare(b.path))).toEqual(
			expected.map(filePath => ({ path: filePath, count: 1 })),
		);

		expect((await apply()).isError).toBeUndefined();
		expect(journaled.map(change => change.path).sort()).toEqual(Object.values(targets).sort());
		for (const change of journaled) {
			expect(change.before).toBe("legacyWrap(value, other)\n");
			expect(change.after).toBe("modernWrap(value, other)\n");
		}
		for (const file of Object.values(targets)) expect(await read(file)).toBe("modernWrap(value, other)\n");
	});
});
