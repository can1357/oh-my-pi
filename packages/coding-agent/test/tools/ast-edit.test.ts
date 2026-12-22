import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { adaptSchemaForStrict, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	InternalUrlRouter,
	resolveLocalUrlToPath,
	VaultProtocolHandler,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as vaultProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { recordApprovalGrant, resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { getApprovalGrants } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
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

	it("blocks working-tree edits in plan mode at preview and apply while allowing local:// sandbox rewrites", async () => {
		const artifactsDir = path.join(tempDir, "artifacts");
		const localOpts = { getArtifactsDir: () => artifactsDir, getSessionId: () => "ast-edit-plan" };
		const worktreeFile = path.join(tempDir, "src", "app.ts");
		const sandboxFile = resolveLocalUrlToPath("local://scratch/plan-helper.ts", localOpts);
		await Bun.write(worktreeFile, "legacyWrap(a, b)\n");
		await Bun.write(sandboxFile, "legacyWrap(c, d)\n");

		let planEnabled = true;
		const { preview, apply } = await astEdit({
			...localOpts,
			getPlanModeState: () => ({ enabled: planEnabled, planFilePath: "local://plan.md" }),
		});

		await expect(preview(["src/app.ts"])).rejects.toThrow(/working tree is read-only/);
		await expect(preview(["**/*.ts"])).rejects.toThrow(/working tree is read-only/);
		await expect(preview(["local://scratch/plan-helper.ts", "src/app.ts"])).rejects.toThrow(
			/working tree is read-only/,
		);
		expect(await read(worktreeFile)).toBe("legacyWrap(a, b)\n");

		// Plan mode still permits AST edits inside the local:// sandbox.
		const sandboxPreview = await preview(["local://scratch/plan-helper.ts"]);
		expect(sandboxPreview.details.totalReplacements).toBe(1);
		expect((await apply()).isError).toBeUndefined();
		expect(await read(sandboxFile)).toBe("modernWrap(c, d)\n");

		// A preview staged before entering plan mode must still be rejected if plan mode is enabled before apply.
		planEnabled = false;
		const staged = await preview(["src/app.ts"]);
		expect(staged.details.totalReplacements).toBe(1);
		planEnabled = true;
		await expect(apply()).rejects.toThrow(/working tree is read-only/);
		expect(await read(worktreeFile)).toBe("legacyWrap(a, b)\n");
	});

	it("enforces tools.restrictedFolders and caches write grants in always-ask-cached mode", async () => {
		const restrictedDir = path.join(tempDir, "restricted");
		const spacedRestrictedDir = path.join(tempDir, "restricted dir");
		const plainDir = path.join(tempDir, "plain");
		await Bun.write(path.join(restrictedDir, "secret.ts"), "legacyWrap(a, b)\n");
		await Bun.write(path.join(spacedRestrictedDir, "secret.ts"), "legacyWrap(s, t)\n");
		await Bun.write(path.join(plainDir, "open.ts"), "legacyWrap(c, d)\n");
		await Bun.write(path.join(plainDir, "sibling.ts"), "legacyWrap(e, f)\n");

		const { tool } = await astEdit();
		const restrictions = { restrictedFolders: [restrictedDir, spacedRestrictedDir], cwd: tempDir };

		// Direct file, recursive glob above the folder, and delimited lists (including members with spaces) all prompt in yolo.
		for (const paths of [
			["restricted/secret.ts"],
			["**/*.ts"],
			["plain/open.ts; restricted/secret.ts"],
			["plain/open.ts; restricted dir/secret.ts"],
			["plain/open.ts, restricted dir/secret.ts"],
			["plain/open.ts; restricted dir/**/*.ts"],
		]) {
			const resolved = resolveApproval(tool, { ops: LEGACY_OP, paths }, "yolo", {}, undefined, restrictions);
			expect(resolved).toMatchObject({ policy: "prompt", tier: "write", source: "restriction", override: true });
		}
		expect(
			resolveApproval(tool, { ops: LEGACY_OP, paths: ["plain/open.ts"] }, "yolo", {}, undefined, restrictions)
				.policy,
		).toBe("allow");

		// always-ask-cached remembers folder grants for ast_edit targets.
		const grants = getApprovalGrants(path.join(tempDir, "agent"), "ast-edit-cached");
		const openArgs = { ops: LEGACY_OP, paths: ["plain/open.ts"] };
		expect(resolveApproval(tool, openArgs, "always-ask-cached", {}, grants)).toMatchObject({
			policy: "prompt",
			reason: "target not yet approved",
		});
		recordApprovalGrant(tool, openArgs, grants, "write", { grant: "folder", always: false });
		expect(
			resolveApproval(tool, { ops: LEGACY_OP, paths: ["plain/sibling.ts"] }, "always-ask-cached", {}, grants).policy,
		).toBe("allow");
		expect(
			resolveApproval(tool, { ops: LEGACY_OP, paths: ["restricted/secret.ts"] }, "always-ask-cached", {}, grants)
				.policy,
		).toBe("prompt");
	});

	it("keys an existing literal route file like app/[id]/page.ts as a file, never authorizing the parent app tree", async () => {
		await Bun.write(path.join(tempDir, "app", "[id]", "page.ts"), "legacyWrap(id, value)\n");
		await Bun.write(path.join(tempDir, "app", "other", "page.ts"), "legacyWrap(other, value)\n");

		const { tool } = await astEdit();
		const grants = getApprovalGrants(path.join(tempDir, "agent"), "ast-edit-literal-route");
		const routeArgs = { ops: LEGACY_OP, paths: ["app/[id]/page.ts"] };

		recordApprovalGrant(tool, routeArgs, grants, "write", { grant: "target", always: false });
		expect(resolveApproval(tool, routeArgs, "always-ask-cached", {}, grants).policy).toBe("allow");
		expect(resolveApproval(tool, { ops: LEGACY_OP, paths: ["app"] }, "always-ask-cached", {}, grants).policy).toBe(
			"prompt",
		);
		expect(
			resolveApproval(tool, { ops: LEGACY_OP, paths: ["app/**/*.ts"] }, "always-ask-cached", {}, grants).policy,
		).toBe("prompt");
		expect(
			resolveApproval(tool, { ops: LEGACY_OP, paths: ["app/other/page.ts"] }, "always-ask-cached", {}, grants)
				.policy,
		).toBe("prompt");

		// Even a folder grant on app/[id]/page.ts stays scoped to app/[id]/ rather than app/.
		recordApprovalGrant(tool, routeArgs, grants, "write", { grant: "folder", always: false });
		expect(resolveApproval(tool, { ops: LEGACY_OP, paths: ["app"] }, "always-ask-cached", {}, grants).policy).toBe(
			"prompt",
		);
		expect(
			resolveApproval(tool, { ops: LEGACY_OP, paths: ["app/other/page.ts"] }, "always-ask-cached", {}, grants)
				.policy,
		).toBe("prompt");
	});

	it("evaluates the strictest write tier across delimited internal URL lists and applies a local:// + vault:// pair", async () => {
		const artifactsDir = path.join(tempDir, "artifacts");
		const vaultRoot = path.join(tempDir, "vault");
		const localOpts = { getArtifactsDir: () => artifactsDir, getSessionId: () => "ast-edit-mixed-urls" };
		const localFile = resolveLocalUrlToPath("local://scratch/a.ts", localOpts);
		const vaultFile = path.join(vaultRoot, "b.ts");
		await Bun.write(localFile, "legacyWrap(localArg, 1)\n");
		await Bun.write(vaultFile, "legacyWrap(vaultArg, 2)\n");

		VaultProtocolHandler.resetForTests();
		InternalUrlRouter.resetForTests();
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: vaultRoot });
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
		try {
			const { tool, preview, apply } = await astEdit(localOpts);
			// Single local:// file (even with a literal semicolon in its name) stays read-tier; mixed internal URL lists take the strictest scheme.
			expect(resolveApproval(tool, { ops: LEGACY_OP, paths: ["local://a;b.ts"] }, "always-ask", {})).toMatchObject({
				policy: "allow",
				tier: "read",
			});
			expect(
				resolveApproval(
					tool,
					{ ops: LEGACY_OP, paths: ["local://scratch/a.ts;vault://Work/b.ts"] },
					"always-ask",
					{},
				),
			).toMatchObject({
				policy: "prompt",
				tier: "write",
			});
			expect(
				resolveApproval(tool, { ops: LEGACY_OP, paths: ["local://a.ts;skill://demo/file.ts"] }, "yolo", {}),
			).toMatchObject({
				policy: "deny",
				tier: "write",
			});

			// End-to-end staged preview + apply across both writable internal URLs proves the approved tier reaches InternalUrlFilesystem.
			const { details } = await preview(["local://scratch/a.ts;vault://Work/b.ts"]);
			expect(details.totalReplacements).toBe(2);
			expect((await apply()).isError).toBeUndefined();
			expect(await read(localFile)).toBe("modernWrap(localArg, 1)\n");
			expect(await read(vaultFile)).toBe("modernWrap(vaultArg, 2)\n");
		} finally {
			vi.restoreAllMocks();
			VaultProtocolHandler.resetForTests();
			InternalUrlRouter.resetForTests();
		}
	});
});
