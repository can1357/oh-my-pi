import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import {
	listDirectChildRepos,
	resolveActiveRepoContext,
	resolveActiveRepoContextSync,
} from "@oh-my-pi/pi-coding-agent/utils/active-repo-context";

let tempRoot: string;
let cwd: string;

beforeEach(() => {
	tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-active-repo-context-"));
	cwd = path.join(tempRoot, "workspace");
	fs.mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function write(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content, "utf8");
}

function createGitDirectory(repoRoot: string): void {
	write(path.join(repoRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
}

function writeGitFile(repoRoot: string, gitDir: string): void {
	write(path.join(repoRoot, ".git"), `gitdir: ${path.relative(repoRoot, gitDir)}\n`);
}

async function expectResolvers(dir: string, relativeRepoRoot: string | null): Promise<void> {
	const expected = relativeRepoRoot
		? {
				cwd: dir,
				repoRoot: path.join(dir, relativeRepoRoot),
				relativeRepoRoot,
				source: "single-direct-child-repo" as const,
			}
		: null;
	expect(resolveActiveRepoContextSync(dir)).toEqual(expected);
	expect(await resolveActiveRepoContext(dir)).toEqual(expected);
}

describe("resolveActiveRepoContext", () => {
	it.each(["tmpdir", "homedir"] as const)(
		"leaves a sole checkout at the %s root for explicit selection",
		async root => {
			vi.spyOn(os, root).mockReturnValue(cwd);
			const repo = path.join(cwd, "incidental");
			createGitDirectory(repo);
			await expectResolvers(cwd, null);
			expect(await listDirectChildRepos(cwd)).toEqual([repo]);

			const wrapper = path.join(cwd, "workspace");
			createGitDirectory(path.join(wrapper, "project"));
			await expectResolvers(wrapper, "project");
		},
	);

	it.skipIf(process.platform === "win32")("recognizes a temporary root reached through a symlink", async () => {
		const alias = path.join(tempRoot, "tmp-link");
		fs.symlinkSync(cwd, alias, "dir");
		vi.spyOn(os, "tmpdir").mockReturnValue(cwd);
		createGitDirectory(path.join(cwd, "incidental"));
		await expectResolvers(alias, null);
	});

	it("returns null when cwd is already inside a repository", async () => {
		createGitDirectory(cwd);
		fs.mkdirSync(path.join(cwd, "nested"));
		await expectResolvers(path.join(cwd, "nested"), null);
	});

	it.each<[string, () => void]>([
		["no direct child repository", () => write(path.join(cwd, "not-a-repo", "plain.txt"), "x")],
		[
			"child .git without HEAD",
			() => fs.mkdirSync(path.join(cwd, "leftover", ".git", "objects"), { recursive: true }),
		],
		["HEAD is a directory", () => fs.mkdirSync(path.join(cwd, "leftover", ".git", "HEAD"), { recursive: true })],
		["malformed .git file", () => write(path.join(cwd, "leftover", ".git"), "not a gitdir pointer\n")],
		["gitfile target removed", () => write(path.join(cwd, "leftover", ".git"), "gitdir: ../../removed-admin\n")],
		[
			"gitfile target has no HEAD",
			() => {
				fs.mkdirSync(path.join(tempRoot, "admin"));
				writeGitFile(path.join(cwd, "leftover"), path.join(tempRoot, "admin"));
			},
		],
		[
			"two child repositories",
			() => {
				createGitDirectory(path.join(cwd, "alpha"));
				createGitDirectory(path.join(cwd, "beta"));
			},
		],
	])("returns null: %s", async (_name, setup) => {
		setup();
		await expectResolvers(cwd, null);
	});

	it("selects the sole valid child even beside a leftover .git marker", async () => {
		fs.mkdirSync(path.join(cwd, "leftover", ".git"), { recursive: true });
		write(path.join(cwd, "plain-file.txt"), "ignored\n");
		createGitDirectory(path.join(cwd, "repo"));
		await expectResolvers(cwd, "repo");
	});

	it.skipIf(process.platform === "win32")("treats a child symlink to a repository as that child", async () => {
		const targetRoot = path.join(tempRoot, "target-repo");
		createGitDirectory(targetRoot);
		fs.symlinkSync(targetRoot, path.join(cwd, "linked-repo"), "junction");
		await expectResolvers(cwd, "linked-repo");
	});

	it("accepts a direct child linked-worktree .git file", async () => {
		const gitDir = path.join(tempRoot, "admin", "worktrees", "worktree");
		const commonDir = path.join(tempRoot, "admin", "common.git");
		write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
		write(path.join(gitDir, "commondir"), `${path.relative(gitDir, commonDir)}\n`);
		write(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n");
		writeGitFile(path.join(cwd, "worktree"), gitDir);
		await expectResolvers(cwd, "worktree");
	});
});

describe("statusLineHost.resolveActiveRepo", () => {
	it("does not adopt a direct child repository when git.childRepoDiscovery is off", async () => {
		createGitDirectory(path.join(cwd, "repo"));
		await Settings.init({ inMemory: true, cwd, overrides: { "git.childRepoDiscovery": false } });
		expect(statusLineHost.resolveActiveRepo(cwd)).toBeNull();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd });
		expect(statusLineHost.resolveActiveRepo(cwd)?.relativeRepoRoot).toBe("repo");
	});

	it("returns null in a scratch directory with more than 4,096 direct children", async () => {
		const cwd = path.join(tempRoot, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		createGitDirectory(path.join(cwd, "repo"));
		for (let i = 0; i < 4_097; i++) fs.writeFileSync(path.join(cwd, `noise-${i}`), "");

		await expectResolvers(cwd, null);
	});
});
