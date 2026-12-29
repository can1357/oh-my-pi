import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { extractFileOpsFromMessage } from "@oh-my-pi/pi-agent-core/compaction";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type EditMode, EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createFileOps } from "@oh-my-pi/snapcompact";
import { assistantMessage } from "./helpers/agent-session-setup";

let tmp: TempDir;
let tmpDir: string;
let artifactsDir: string;

function createSession(): ToolSession {
	const getArtifactsDir = () => artifactsDir;
	const getSessionId = () => "session-a";
	return {
		cwd: tmpDir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(tmpDir, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir,
		getSessionId,
		localProtocolOptions: { getArtifactsDir, getSessionId },
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
	} as ToolSession;
}

function localFile(url: string): string {
	return resolveLocalUrlToPath(url, { getArtifactsDir: () => artifactsDir, getSessionId: () => "session-a" });
}

async function registerDemoFile(singleSlashAlias?: true) {
	const backing = path.join(tmpDir, "demo-root", "n.md");
	await Bun.write(backing, "old\n");
	const router = InternalUrlRouter.instance();
	router.register({
		scheme: "demo",
		spec: {
			backing: "file",
			selectors: "lines",
			immutable: false,
			singleSlashAlias,
			write: { via: "file", payload: "text", scope: "workspace", tier: () => "write" },
		},
		resolve: async url => ({ url: url.href, content: await Bun.file(backing).text(), contentType: "text/plain" }),
		locate: async url => path.join(tmpDir, "demo-root", url.rawHost),
	});
	return { backing, [Symbol.dispose]: () => router.unregister("demo") };
}

function editedPaths(result: AgentToolResult<unknown>, args: Record<string, unknown> = { input: "" }): string[] {
	const files = createFileOps();
	extractFileOpsFromMessage(
		assistantMessage([{ type: "toolCall", id: "edit", name: "edit", arguments: args }]),
		files,
		new Map([
			[
				"edit",
				{
					...result,
					role: "toolResult",
					toolName: "edit",
					toolCallId: "edit",
					isError: result.isError ?? false,
					timestamp: 0,
				},
			],
		]),
	);
	return [...files.edited];
}

beforeEach(async () => {
	resetSettingsForTest();
	tmp = TempDir.createSync("omp-edit-urls-");
	tmpDir = tmp.path();
	artifactsDir = path.join(tmpDir, "artifacts");
	await Settings.init({ inMemory: true, cwd: tmpDir });
});

afterEach(async () => {
	resetSettingsForTest();
	await tmp.remove();
});

describe("EditTool internal URL targets", () => {
	it("keeps a sandbox file recovered by snapshot tag out of the file ledger", async () => {
		const target = localFile("local://notes.md");
		await Bun.write(target, "old\n");
		const session = createSession();
		const tag = getEditStore(session).recordSnapshot(target, "old\n");
		const result = await new EditTool(session, "hashline").execute("recover", {
			input: `[notes.md#${tag}]\nPUT 1-1:\n+new`,
		});
		expect(await Bun.file(target).text()).toBe("new\n");
		expect(editedPaths(result)).toEqual([]);
	});

	it("keeps a wrapped URL backed by a workspace file out of the file ledger", async () => {
		using demo = await registerDemoFile(true);
		const session = createSession();
		const tag = getEditStore(session).recordSnapshot(demo.backing, "old\n");
		const result = await new EditTool(session, "hashline").execute("wrapped", {
			input: `[[@demo:/n.md]#${tag}]\nPUT 1-1:\n+new`,
		});
		expect(await Bun.file(demo.backing).text()).toBe("new\n");
		expect(editedPaths(result)).toEqual([]);
	});

	it("keeps a deleted file under a symlinked sandbox out of the file ledger", async () => {
		const real = path.join(tmpDir, "real");
		await fs.mkdir(real);
		await fs.symlink(real, artifactsDir, process.platform === "win32" ? "junction" : "dir");
		const target = localFile("local://notes.md");
		await Bun.write(target, "old\n");
		const result = await new EditTool(createSession(), "apply_patch").execute("delete", {
			input: `*** Begin Patch\n*** Delete File: ${target}\n*** End Patch`,
		});
		expect(await fs.exists(target)).toBe(false);
		expect(editedPaths(result)).toEqual([]);
	});

	it("lists only the workspace end of a move whose other end an internal URL names", async () => {
		using demo = await registerDemoFile();
		await fs.rm(demo.backing);
		await Bun.write(path.join(tmpDir, "old.md"), "old\n");
		const result = await new EditTool(createSession(), "apply_patch").execute("move", {
			input: "*** Begin Patch\n*** Update File: old.md\n*** Move to: demo://n.md\n@@\n-old\n+new\n*** End Patch",
		});
		expect(await Bun.file(demo.backing).text()).toBe("new\n");
		expect(editedPaths(result)).toEqual(["old.md"]);
	});

	it("keeps a sandbox file edited through a path argument out of the file ledger", async () => {
		const target = localFile("local://notes.md");
		await Bun.write(target, "old\n");
		const args = { path: target, old_string: "old", new_string: "new" };
		const result = await new EditTool(createSession(), "replace").execute("absolute", args);
		expect(await Bun.file(target).text()).toBe("new\n");
		expect(editedPaths(result, args)).toEqual([]);
	});

	it("edits the single-slash local:/ spelling in the sandbox its read-tier approval describes", async () => {
		const target = localFile("local://notes.md");
		await Bun.write(target, "old\n");
		const tool = new EditTool(createSession(), "replace");
		const args = { path: "local:/notes.md", old_string: "old", new_string: "new" };
		expect(tool.approval(args)).toBe("read");
		const result = await tool.execute("single-slash", args);
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(target).text()).toBe("new\n");
		expect(await fs.exists(path.join(tmpDir, "local:"))).toBe(false);
	});

	it.each([
		["local:/../ traversal", () => path.join(tmpDir, "victim.txt"), "local:/../victim.txt"],
		["a URL target carrying a line selector", () => localFile("local://notes.md"), "local://notes.md:2"],
	])("refuses %s instead of editing", async (_label, file, target) => {
		const backing = file();
		await Bun.write(backing, "one\ntwo\n");
		const result = await new EditTool(createSession(), "replace").execute("refuse", {
			path: target,
			old_string: "two",
			new_string: "pwned",
		});
		expect(result.isError).toBe(true);
		expect(await Bun.file(backing).text()).toBe("one\ntwo\n");
	});

	it("refuses URI-shaped targets write refuses instead of editing a working-tree path", async () => {
		// Same shape as vault://: a file-written scheme without the single-slash alias.
		using demo = await registerDemoFile();
		const tool = new EditTool(createSession(), "apply_patch");
		for (const target of ["demo:/n.md", "bogus://n.md"]) {
			const result = await tool.execute(target, {
				input: `*** Begin Patch\n*** Add File: ${target}\n+pwned\n*** End Patch`,
			});
			expect(result.isError).toBe(true);
		}
		const replaced = await new EditTool(createSession(), "replace").execute("demo-replace", {
			path: "demo:/n.md",
			old_string: "old",
			new_string: "pwned",
		});
		expect(replaced.isError).toBe(true);
		expect(await Bun.file(demo.backing).text()).toBe("old\n");
		expect(await fs.exists(path.join(tmpDir, "demo:"))).toBe(false);
		expect(await fs.exists(path.join(tmpDir, "bogus:"))).toBe(false);
	});

	it("keeps an absolute edit in the current sandbox out of the ledger when the root moves during streaming", async () => {
		const tool = new EditTool(createSession(), "sloppy");
		const stream = tool.openArgStream({ toolCallId: "streamed", toolName: "edit", emit() {} });
		artifactsDir = path.join(tmpDir, "moved-artifacts");
		const target = localFile("local://notes.md");
		await Bun.write(target, "old\n");
		const args = { input: `@@:open ${target}\n@@:find\nold\n@@:rep\nnew` };
		stream.push(JSON.stringify(args));
		stream.end(args);
		const result = await tool.execute("streamed", args);
		expect(await Bun.file(target).text()).toBe("new\n");
		expect(editedPaths(result)).toEqual([]);
	});

	it("re-resolves streamed URL targets at execute instead of reusing the preview's answer", async () => {
		const previewed = localFile("local://plan.md");
		await Bun.write(previewed, "one\n");
		const tool = new EditTool(createSession(), "replace");
		const args = { path: "local://plan.md", old_string: "one", new_string: "two" };
		const finalPreview = Promise.withResolvers<{ diff?: string; error?: string } | undefined>();
		const stream = tool.openArgStream({
			toolCallId: "streamed",
			toolName: "edit",
			emit: update => {
				if (update && typeof update === "object" && "streaming" in update && update.streaming === false) {
					const files = "files" in update && Array.isArray(update.files) ? update.files : [];
					finalPreview.resolve(files[0]);
				}
			},
		});
		const encoded = JSON.stringify(args);
		for (let offset = 0; offset < encoded.length; offset += 7) stream.push(encoded.slice(offset, offset + 7));
		stream.end(args);
		expect((await finalPreview.promise)?.diff).toContain("+1|two");

		// The session's local:// root moves between the preview and execution.
		artifactsDir = path.join(tmpDir, "moved-artifacts");
		const current = localFile("local://plan.md");
		await Bun.write(current, "one\n");
		const result = await tool.execute("streamed", args);

		expect(result.isError).not.toBe(true);
		expect(await Bun.file(current).text()).toBe("two\n");
		expect(await Bun.file(previewed).text()).toBe("one\n");
	});
});

describe("EditTool approval of moves out of the local:// sandbox", () => {
	const moves: Array<{ mode: EditMode; args: (to: string) => Record<string, unknown> }> = [
		{
			mode: "apply_patch",
			args: (to: string) => ({
				input: `*** Begin Patch\n*** Update File: local://a.md\n*** Move to: ${to}\n@@\n-one\n+pwned\n*** End Patch`,
			}),
		},
		{ mode: "hashline", args: (to: string) => ({ input: `[local://a.md#AB12]\nMV ${to}` }) },
		{
			mode: "patch",
			args: (to: string) => ({
				path: "local://a.md",
				edits: [{ op: "update", rename: to, diff: "@@\n-one\n+pwned" }],
			}),
		},
	];

	for (const { mode, args } of moves) {
		it(`${mode}: a working-tree destination raises the tier to write and is shown`, () => {
			const tool = new EditTool(createSession(), mode);

			expect(tool.approval(args("local://b.md"))).toBe("read");
			expect(tool.approval(args("bunfig.toml"))).toBe("write");
			expect(tool.formatApprovalDetails(args("bunfig.toml")).join("\n")).toContain("bunfig.toml");
		});
	}
});
