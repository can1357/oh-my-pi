import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { git } from "./helpers/ucodingagen14";

// The help-text grep false-positives: git 2.44 lists --ref-format but rejects `reftable`
// (reftable arrived in 2.45). Probe the operation itself instead.
function unsupportedReftable(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /unknown (?:option.*ref-format|ref storage format.*reftable)/i.test(message);
}

const reftableProbeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reftable-probe-"));
let supportsReftable = false;
try {
	git(reftableProbeDir, "init", "--ref-format=reftable", "--initial-branch=main");
	supportsReftable = true;
} catch (error) {
	if (!unsupportedReftable(error)) throw error;
} finally {
	await removeWithRetries(reftableProbeDir).catch(() => {});
}

describe.skipIf(!supportsReftable)("git reftable support", () => {
	let sharedRepoDir: string;
	let worktreeDir: string;
	let configRepoDir: string;
	let headSha: string;

	beforeAll(async () => {
		// Shared reftable repo: two distinct commits on two branches so ref
		// resolution has independent main/feature-branch targets to resolve.
		sharedRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reftable-"));
		git(sharedRepoDir, "init", "--ref-format=reftable", "--initial-branch=main");
		await fs.writeFile(path.join(sharedRepoDir, "file.txt"), "hello world");
		git(sharedRepoDir, "add", "file.txt");
		git(sharedRepoDir, "commit", "-m", "initial commit");
		git(sharedRepoDir, "checkout", "-b", "feature-branch");
		await fs.writeFile(path.join(sharedRepoDir, "file2.txt"), "hello feature");
		git(sharedRepoDir, "add", "file2.txt");
		git(sharedRepoDir, "commit", "-m", "feature commit");
		// Ground-truth HEAD sha, resolved independently of our utilities.
		headSha = git(sharedRepoDir, "rev-parse", "HEAD");

		// Linked worktree on its own branch, off the shared repo's HEAD.
		worktreeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reftable-wt-"));
		git(sharedRepoDir, "worktree", "add", worktreeDir, "-b", "wt-branch");

		// Independent reftable repo for the config-comment test (no commits needed;
		// it only inspects/rewrites the freshly-initialized config).
		configRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reftable-cfg-"));
		git(configRepoDir, "init", "--ref-format=reftable", "--initial-branch=main");
	});

	afterAll(async () => {
		try {
			git(sharedRepoDir, "worktree", "remove", worktreeDir, "-f");
		} catch {
			// Cleanup continues below even when the worktree is already gone.
		}
		await removeWithRetries(worktreeDir).catch(() => {});
		await removeWithRetries(sharedRepoDir).catch(() => {});
		await removeWithRetries(configRepoDir).catch(() => {});
	});

	test.each(["repository", "worktree"] as const)("resolves reftable refs in the %s", async kind => {
		const linked = kind === "worktree";
		const repo = vcs.git(linked ? worktreeDir : sharedRepoDir);
		if (!repo) throw new Error("expected a reftable repository");
		const branch = linked ? "wt-branch" : "feature-branch";
		const head = { kind: "ref", branch, commit: headSha };
		expect(repo.info().isReftable).toBe(true);
		if (linked) expect(repo.info().gitDir).not.toBe(repo.info().commonDir);
		expect(await repo.currentBranch()).toBe(branch);
		expect(await repo.headSha()).toBe(headSha);
		expect(await repo.head()).toMatchObject(head);
		expect(repo.headSync()).toMatchObject(head);
		expect(await repo.resolveRef("refs/heads/main")).toMatch(/^[0-9a-f]{40}$/);
		expect(await repo.resolveRef(`refs/heads/${branch}`)).toBe(headSha);
		expect(await repo.refExists("refs/heads/main")).toBe(true);
		expect(await repo.refExists("refs/heads/nonexistent")).toBe(false);
	});

	test("distinguishes config comments from quoted values", async () => {
		const repo = vcs.git(configRepoDir);
		if (!repo) throw new Error("expected a reftable repository");
		const file = Bun.file(path.join(repo.info().commonDir, "config"));
		const original = await file.text();
		for (const [from, to, isReftable] of [
			["refstorage = reftable", "refstorage = reftable ; comment", true],
			["refstorage = reftable", "refstorage = reftable#comment", true],
			["refstorage = reftable", "refstorage = reftable;comment", true],
			["refstorage = reftable", 'refstorage = "reftable ; not comment"', false],
			["[extensions]", "[extensions] # comment", true],
		] as const) {
			await file.write(original.replace(from, to));
			expect(vcs.git(configRepoDir)?.info().isReftable).toBe(isReftable);
		}
	});
});
