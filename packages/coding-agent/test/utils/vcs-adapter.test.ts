import { afterEach, describe, expect, test, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { git, gitEnv } from "../helpers/ucodingagen14";

const repos: TempDir[] = [];
function tempRepo(init = true): string {
	const repo = TempDir.createSync("omp-git-vcs-adapter-");
	repos.push(repo);
	if (init) git(repo.path(), "init", "-q", "-b", "main");
	return repo.path();
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const repo of repos.splice(0)) await repo.remove();
});

describe("native Git adapter regressions", () => {
	test("status collapses a populated untracked directory and ignores empty trees", async () => {
		const repo = tempRepo();
		await fs.mkdir(path.join(repo, "newdir"));
		await Promise.all([
			Bun.write(path.join(repo, "newdir", "a"), "a\n"),
			Bun.write(path.join(repo, "newdir", "b"), "b\n"),
			fs.mkdir(path.join(repo, "empty", "nested"), { recursive: true }),
		]);

		expect(await vcs.requireGit(repo).statusSummary()).toEqual({ staged: 0, unstaged: 0, untracked: 1 });
	});

	test("alternate-index tree synthesis leaves the real index untouched", async () => {
		const repo = tempRepo();
		await Bun.write(path.join(repo, "tracked.txt"), "before\n");
		git(repo, "add", "tracked.txt");
		git(repo, "commit", "-q", "-m", "baseline");

		const indexPath = path.join(repo, ".git", "synthetic.index");
		const repository = vcs.requireGit(repo);
		await repository.readTree("HEAD", indexPath);
		await repository.applyPatch(
			"diff --git a/tracked.txt b/tracked.txt\n--- a/tracked.txt\n+++ b/tracked.txt\n@@ -1 +1 @@\n-before\n+after\n",
			{ cached: true, indexPath },
		);
		const tree = await repository.writeTree(indexPath);

		expect(git(repo, "show", `${tree}:tracked.txt`)).toBe("after");
		expect(git(repo, "status", "--porcelain")).toBe("");
	});
	test("headSync stays authoritative when a JS read of HEAD raises EINTR", async () => {
		const repo = tempRepo(false);
		const commit = "0123456789abcdef0123456789abcdef01234567";
		const gitDir = path.join(repo, ".git");
		await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
		await fs.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
		await fs.writeFile(path.join(gitDir, "refs", "heads", "main"), `${commit}\n`);
		const headPath = path.join(gitDir, "HEAD");

		const realReadFileSync = nodeFs.readFileSync;
		vi.spyOn(nodeFs, "readFileSync").mockImplementation(((
			filePath: nodeFs.PathOrFileDescriptor,
			options?: unknown,
		) => {
			if (typeof filePath === "string" && filePath === headPath) {
				throw Object.assign(new Error("interrupted system call"), { code: "EINTR" });
			}
			return (realReadFileSync as (target: nodeFs.PathOrFileDescriptor, opts?: unknown) => string | Buffer)(
				filePath,
				options,
			);
		}) as typeof nodeFs.readFileSync);

		expect(vcs.requireGit(repo).headSync()).toMatchObject({
			kind: "ref",
			branch: "main",
			commit,
		});
	});

	test("recreates split commits when one commit contains a newly created file", async () => {
		const packageRoot = path.join(import.meta.dir, "..", "..");
		const homeDir = TempDir.createSync("omp-vcs-child-home-");
		repos.push(homeDir);
		const script = `
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

if (!process.execArgv.includes("--no-env-file")) {
	throw new Error("child did not disable dotenv loading");
}
if (process.env.HOME !== ${JSON.stringify(homeDir.path())}) {
	throw new Error("child HOME leaked: " + process.env.HOME);
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-split-commit-"));
try {
	await $\`git init --initial-branch=main\`.cwd(dir).quiet();
	await $\`git config user.email tester@example.com\`.cwd(dir).quiet();
	await $\`git config user.name Tester\`.cwd(dir).quiet();
	await fs.writeFile(path.join(dir, "tracked.txt"), "base\\n");
	await $\`git add tracked.txt\`.cwd(dir).quiet();
	await $\`git commit -m baseline\`.cwd(dir).quiet();
	let repo = vcs.requireGit(dir);
	// #10130: the memoized gix index snapshot refreshes only on a strictly newer index mtime, and
	// stage -> commit pairs can share one mtime tick. Bump the mtime (strictly increasing) and
	// re-acquire the handle after every mutation; drop once a natives release carries #10132.
	const indexPath = path.join(dir, ".git", "index");
	let indexTick = 0;
	const freshenIndex = async () => {
		indexTick += 1;
		const when = new Date(Date.now() + indexTick * 1000);
		await fs.utimes(indexPath, when, when);
		repo = vcs.requireGit(dir);
	};
	await fs.writeFile(path.join(dir, "tracked.txt"), "base\\ntracked change\\n");
	await fs.writeFile(path.join(dir, "new-file.txt"), "sample data\\n");
	await repo.stageFiles([]);
	await freshenIndex();
	const originalStagedDiff = await repo.diffText({ cached: true });
	await repo.unstage([]);
	await freshenIndex();
	await repo.stageHunks([{ path: "new-file.txt", kind: "all" }], originalStagedDiff);
	await freshenIndex();
	const firstStage = await repo.changedFiles({ cached: true });
	if (!Bun.deepEquals(firstStage, ["new-file.txt"])) {
		throw new Error("unexpected first stage: " + JSON.stringify(firstStage));
	}
	await repo.commitCreate("feat: add new file", {});
	await freshenIndex();
	await repo.stageHunks([{ path: "tracked.txt", kind: "all" }], originalStagedDiff);
	await freshenIndex();
	const secondStage = await repo.changedFiles({ cached: true });
	if (!Bun.deepEquals(secondStage, ["tracked.txt"])) {
		throw new Error("unexpected second stage: " + JSON.stringify(secondStage));
	}
	await repo.commitCreate("fix: update tracked file", {});
	await freshenIndex();
	const log = (await $\`git log --format=%s -2\`.cwd(dir).text()).trim().split("\\n");
	if (!Bun.deepEquals(log, ["fix: update tracked file", "feat: add new file"])) {
		throw new Error("unexpected log: " + JSON.stringify(log));
	}
	const summary = await repo.statusSummary();
	if (!Bun.deepEquals(summary, { staged: 0, unstaged: 0, untracked: 0 })) {
		throw new Error("unexpected status: " + JSON.stringify(summary));
	}
} finally {
	await fs.rm(dir, { recursive: true, force: true });
}
`;
		const result = await $`${process.execPath} --no-env-file --eval ${script}`
			.cwd(packageRoot)
			.env(gitEnv(packageRoot, homeDir.path()))
			.quiet()
			.nothrow();
		// Surface the child's output so a red run names the actual VcsError.
		expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
	});
});

describe("test Git helper isolation", () => {
	test("ignores inherited repository and configuration environment", async () => {
		const repo = tempRepo();
		const sentinel = tempRepo();
		const externalDir = TempDir.createSync("omp-git-helper-env-");
		const templateDir = TempDir.createSync("omp-git-helper-template-");
		const homeDir = TempDir.createSync("omp-git-helper-home-");
		repos.push(externalDir, templateDir, homeDir);
		const externalConfig = externalDir.join("gitconfig");
		const externalBefore = "[user]\n\tname = External\n";
		await Bun.write(externalConfig, externalBefore);
		await Bun.write(templateDir.join("info", "exclude"), "tracked.txt\n");
		await Bun.write(homeDir.join(".config", "git", "ignore"), "tracked.txt\n");
		await Bun.write(path.join(repo, "tracked.txt"), "tracked\n");
		const hashed = tempRepo(false);
		await Bun.write(path.join(hashed, "tracked.txt"), "tracked\n");
		const names = [
			"GIT_DIR",
			"GIT_COMMON_DIR",
			"GIT_WORK_TREE",
			"GIT_INDEX_FILE",
			"GIT_OBJECT_DIRECTORY",
			"GIT_ALTERNATE_OBJECT_DIRECTORIES",
			"GIT_CONFIG",
			"GIT_CONFIG_GLOBAL",
			"GIT_CONFIG_SYSTEM",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"GIT_DEFAULT_HASH",
			"GIT_DEFAULT_REF_FORMAT",
			"GIT_TEMPLATE_DIR",
			"GIT_AUTHOR_DATE",
			"GIT_COMMITTER_DATE",
			"HOME",
			"USERPROFILE",
			"XDG_CONFIG_HOME",
			"LANG",
			"LC_ALL",
			"LC_MESSAGES",
			"LC_CTYPE",
		] as const;
		const saved = new Map(names.map(name => [name, process.env[name]]));
		let commitSha = "";
		try {
			process.env.GIT_DIR = path.join(sentinel, ".git");
			process.env.GIT_COMMON_DIR = path.join(sentinel, ".git");
			process.env.GIT_WORK_TREE = sentinel;
			process.env.GIT_INDEX_FILE = path.join(sentinel, ".git", "index");
			process.env.GIT_OBJECT_DIRECTORY = path.join(sentinel, ".git", "objects");
			process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(sentinel, ".git", "alt-objects");
			process.env.GIT_CONFIG = externalConfig;
			process.env.GIT_CONFIG_GLOBAL = externalConfig;
			process.env.GIT_CONFIG_SYSTEM = externalConfig;
			process.env.GIT_CONFIG_COUNT = "1";
			process.env.GIT_CONFIG_KEY_0 = "user.name";
			process.env.GIT_CONFIG_VALUE_0 = "Counted";
			process.env.GIT_DEFAULT_HASH = "sha256";
			process.env.GIT_DEFAULT_REF_FORMAT = "reftable";
			process.env.GIT_TEMPLATE_DIR = templateDir.path();
			process.env.GIT_AUTHOR_DATE = "not a date";
			process.env.GIT_COMMITTER_DATE = "not a date";
			process.env.HOME = homeDir.path();
			process.env.USERPROFILE = homeDir.path();
			process.env.XDG_CONFIG_HOME = homeDir.join(".config");
			process.env.LANG = "fr_FR.UTF-8";
			process.env.LC_ALL = "fr_FR.UTF-8";
			process.env.LC_MESSAGES = "fr_FR.UTF-8";
			process.env.LC_CTYPE = "fr_FR.UTF-8";

			const env = gitEnv(repo);
			expect(env.HOME).toBe(path.join(repo, ".git", "omp-empty-home"));
			expect(env.HOME).not.toBe(process.env.HOME);
			expect(env.USERPROFILE).toBe(env.HOME);
			expect(env.USERPROFILE).not.toBe(process.env.USERPROFILE);
			expect(env.XDG_CONFIG_HOME).toBe(path.join(repo, ".git", "omp-empty-xdg"));
			expect(env.XDG_CONFIG_HOME).not.toBe(process.env.XDG_CONFIG_HOME);
			expect(env.LANG).toBeUndefined();
			expect(env.LC_ALL).toBe("C");
			expect(env.LC_MESSAGES).toBe("C");
			expect(env.LC_CTYPE).toBeUndefined();

			expect(path.resolve(repo, git(repo, "rev-parse", "--git-common-dir"))).toBe(path.resolve(repo, ".git"));
			expect(path.resolve(repo, git(repo, "rev-parse", "--git-path", "index"))).toBe(
				path.join(repo, ".git", "index"),
			);
			git(repo, "config", "user.name", "Fixture");
			expect(git(repo, "config", "--get", "user.name")).toBe("Fixture");
			git(repo, "add", "tracked.txt");
			git(repo, "commit", "-m", "fixture");
			commitSha = git(repo, "rev-parse", "HEAD");

			git(hashed, "init", "-q", "-b", "main");
			git(hashed, "add", "tracked.txt");
			expect(git(hashed, "rev-parse", "--show-object-format")).toBe("sha1");
			let refFormat: string | undefined;
			try {
				refFormat = git(hashed, "rev-parse", "--show-ref-format");
			} catch (error) {
				if (!(error instanceof Error && /unknown|unsupported|unrecognized/i.test(error.message))) throw error;
			}
			if (refFormat !== undefined && refFormat !== "--show-ref-format") expect(refFormat).toBe("files");
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
		expect(await Bun.file(externalConfig).text()).toBe(externalBefore);
		expect(
			await Bun.file(path.join(repo, ".git", "objects", commitSha.slice(0, 2), commitSha.slice(2))).exists(),
		).toBe(true);
	});
});
