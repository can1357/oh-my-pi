import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalGrantKey, getApprovalGrants } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

it("resolves registered image attachments and lists their URIs for unknown ids", async () => {
	using dir = TempDir.createSync("read-attachment-");
	const sourcePath = dir.join("original.png");
	await Bun.write(sourcePath, Buffer.from(TINY_PNG_BASE64, "base64"));
	const image: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
	const session: ToolSession = {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "images.noAutoResize": true }),
		getImageAttachments: () => [{ label: "Image #1", uri: "attachment://1", image, sourcePath }],
	};
	const tool = new ReadTool(session);
	const attachment = await tool.execute("attachment", { path: "attachment://1" });
	const file = await tool.execute("file", { path: sourcePath });
	expect(attachment.content).toEqual(file.content);
	expect(attachment.content).toContainEqual(image);
	await expect(tool.execute("missing", { path: "attachment://2" })).rejects.toThrow(
		"Could not resolve image attachment 'attachment://2'. Available attachment URIs: attachment://1.",
	);
});

function runGit(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
	}
	return proc.stdout.toString("utf8").trim();
}

/** `git` with `input` on stdin, for plumbing that builds trees no worktree can hold. */
function runGitWithInput(cwd: string, input: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
	}
	return proc.stdout.toString("utf8").trim();
}

describe("ReadTool with rev", () => {
	let dir: TempDir;
	let repoDir: string;

	beforeEach(async () => {
		dir = TempDir.createSync("read-rev-");
		repoDir = dir.join("repo");
		await fs.mkdir(repoDir, { recursive: true });
		runGit(repoDir, "init", "-b", "main");
		runGit(repoDir, "config", "user.name", "Test User");
		runGit(repoDir, "config", "user.email", "test@example.com");

		await Bun.write(path.join(repoDir, "README.md"), "# Demo\n");
		runGit(repoDir, "add", "README.md");
		runGit(repoDir, "commit", "-m", "initial");

		runGit(repoDir, "checkout", "-b", "feat/unified-selector");
		await fs.mkdir(path.join(repoDir, "nested"), { recursive: true });
		await Bun.write(path.join(repoDir, "feature.ts"), "export const feature = 1;\nexport const two = 2;\n");
		await Bun.write(path.join(repoDir, "nested/sub.txt"), "from subdir\n");
		await Bun.write(path.join(repoDir, "nested/tiny.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		runGit(repoDir, "add", ".");
		runGit(repoDir, "commit", "-m", "feature commit");

		runGit(repoDir, "checkout", "main");
	});

	afterEach(() => {
		dir.removeSync();
	});

	function makeSession(cwd = repoDir): ToolSession {
		return {
			cwd,
			hasUI: false,
			hasEditTool: true,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "edit.mode": "hashline", "images.noAutoResize": true }),
		};
	}

	it("reads files, selectors, dirs, and binary images from another branch without EditStore entries", async () => {
		const session = makeSession();
		const tool = new ReadTool(session);

		const lineOne = await tool.execute("read-line-1", {
			path: "feature.ts:1-1",
			rev: "feat/unified-selector",
		});
		const lineOneText = lineOne.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(lineOneText).toContain("export const feature = 1;");
		expect(lineOneText).not.toMatch(/#[0-9A-Z]{4}/);
		expect(lineOne.details?.rev).toBe("feat/unified-selector");
		expect(getEditStore(session).headHash(path.join(repoDir, "feature.ts"))).toBeNull();

		const rootDir = await tool.execute("read-root", { path: ".", rev: "feat/unified-selector" });
		const rootText = rootDir.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(rootText).toContain("nested/");
		expect(rootText).toContain("feature.ts");

		const png = await tool.execute("read-png", { path: "nested/tiny.png", rev: "feat/unified-selector" });
		expect(png.content.some(c => c.type === "image")).toBe(true);
	});

	it("resolves relative paths from subdirectory cwd and rejects missing or escaping paths", async () => {
		const subCwd = path.join(repoDir, "nested");
		await fs.mkdir(subCwd, { recursive: true });
		const tool = new ReadTool(makeSession(subCwd));

		const sub = await tool.execute("read-sub", { path: "sub.txt", rev: "feat/unified-selector" });
		const subText = sub.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(subText).toContain("from subdir");

		await expect(
			tool.execute("read-missing", { path: "does-not-exist.ts", rev: "feat/unified-selector" }),
		).rejects.toThrow("Path not found at git revision feat/unified-selector");

		await expect(
			tool.execute("read-escape", { path: "../../outside.txt", rev: "feat/unified-selector" }),
		).rejects.toThrow("Path escapes repository root");
	});

	it("rejects option-like rev values and reads binary/image filenames containing # at rev", async () => {
		runGit(repoDir, "checkout", "feat/unified-selector");
		await Bun.write(path.join(repoDir, "nested/x#1.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		runGit(repoDir, "add", "nested/x#1.png");
		runGit(repoDir, "commit", "-m", "add hash-named image");
		runGit(repoDir, "checkout", "main");

		const tool = new ReadTool(makeSession());

		await expect(tool.execute("read-flag-rev", { path: "README.md", rev: "-flag" })).rejects.toThrow(
			"Invalid git revision `rev`: -flag",
		);

		const hashImage = await tool.execute("read-hash-png", {
			path: "nested/x#1.png",
			rev: "feat/unified-selector",
		});
		expect(hashImage.content.some(c => c.type === "image")).toBe(true);
		expect(hashImage.details?.rev).toBe("feat/unified-selector");
		expect(hashImage.details?.resolvedPath).toBeUndefined();
	});

	it("reads a tree entry literally named like an archive member", async () => {
		const blob = runGitWithInput(repoDir, "member text\n", "hash-object", "-w", "--stdin");
		const tree = runGitWithInput(repoDir, `100644 blob ${blob}\tbackup.zip:notes\n`, "mktree");
		const commit = runGit(repoDir, "commit-tree", tree, "-m", "archive-like literal name");

		const result = await new ReadTool(makeSession()).execute("read-literal", {
			path: "backup.zip:notes",
			rev: commit,
		});
		expect(result.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).toContain("member text");
	});

	it("lets a grant for one range at a revision cover every range of that file there", () => {
		const tool = new ReadTool(makeSession());
		const grants = getApprovalGrants(dir.join("agent"), "s1");
		for (const key of tool.approvalCacheTargets({ path: "a.ts:10-20", rev: "HEAD" }) ?? []) {
			grants.record(approvalGrantKey("read", key), "read", "session");
		}
		const resolve = (args: object) => resolveApproval(tool, args, "always-ask-cached", {}, grants).policy;
		expect(resolve({ path: "a.ts:30-40", rev: "HEAD" })).toBe("allow");
		expect(resolve({ path: "a.ts", rev: "HEAD" })).toBe("allow");
		expect(resolve({ path: "a.ts:30-40", rev: "main" })).toBe("prompt");
	});

	it("reads a selector-shaped suffix at a revision as a selector even when a literal entry has that name", async () => {
		const notes = runGitWithInput(repoDir, "first\nsecond\n", "hash-object", "-w", "--stdin");
		const literal = runGitWithInput(repoDir, "literal entry\n", "hash-object", "-w", "--stdin");
		const tree = runGitWithInput(repoDir, `100644 blob ${notes}\tnotes\n100644 blob ${literal}\tnotes:1\n`, "mktree");
		const commit = runGit(repoDir, "commit-tree", tree, "-m", "selector-shaped literal name");

		const result = await new ReadTool(makeSession()).execute("read-selector", { path: "notes:1", rev: commit });
		const text = result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("first");
		expect(text).not.toContain("literal entry");
	});
});
