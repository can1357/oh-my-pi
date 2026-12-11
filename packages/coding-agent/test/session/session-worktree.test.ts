import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { shortenPath, TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import * as piUtils from "@oh-my-pi/pi-utils";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import { clearWorktrees, listWorktrees } from "../../src/cli/worktree-cli";
import { Settings } from "../../src/config/settings";
import * as client from "../../src/ovnfs/client";
import * as daemon from "../../src/ovnfs/daemon";
import { SessionManager } from "../../src/session/session-manager";
import { sessionDirForCwd } from "../../src/session/session-paths";
import {
	canAutoCreateWorktree,
	createSessionWorktree,
	decideWorktreeExit,
	inspectSessionWorktree,
	planWorktreeExit,
	removeExitWorktrees,
	removeSessionWorktree,
	runSessionWorktreeHook,
	type SessionWorktreeState,
	type WorktreeExitPolicy,
} from "../../src/session/session-worktree";
import type { SessionWorktree } from "../../src/worktree/backend";
import { makeAssistantMessage } from "../session-manager/helpers";

const clean: SessionWorktreeState = { dirty: false, moved: false, offBranch: false };
const allSet: SessionWorktreeState = { dirty: true, moved: true, offBranch: true };

describe("decideWorktreeExit", () => {
	it.each([
		["keep ignores state", "keep", allSet, "keep"],
		["ask prompts even when clean", "ask", clean, "prompt"],
		["remove removes a clean worktree", "remove", clean, "remove"],
		["remove prompts when dirty", "remove", { ...clean, dirty: true }, "prompt"],
		["remove prompts when the branch moved", "remove", { ...clean, moved: true }, "prompt"],
		["remove prompts when HEAD left the branch", "remove", { ...clean, offBranch: true }, "prompt"],
		["force removes without prompting whatever the state", "force", allSet, "remove"],
	] as const)("%s", (_name, policy, state, action) => {
		expect(decideWorktreeExit(policy, state)).toBe(action);
	});
});

function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function worktreePaths(repo: string): string[] {
	return git(repo, "worktree", "list", "--porcelain")
		.split("\n")
		.filter(line => line.startsWith("worktree "))
		.map(line => path.resolve(line.slice("worktree ".length)));
}

function branchSha(repo: string, branch: string): string | null {
	const r = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
		cwd: repo,
		stdout: "pipe",
	});
	return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

const exists = (p: string) =>
	fs.stat(p).then(
		() => true,
		() => false,
	);

/** Commits a new file `name`; returns the new HEAD. */
const commitFile = async (cwd: string, name: string) => {
	await Bun.write(path.join(cwd, name), "x\n");
	git(cwd, "add", ".");
	git(cwd, "commit", "-q", "-m", `add ${name}`);
	return git(cwd, "rev-parse", "HEAD");
};

/** Gives `repo` its own hooks directory, so the host's global hooks never run, with `script` as `post-checkout`. */
const installHook = async (repo: string, script: string) => {
	const hooks = path.join(path.dirname(repo), "hooks");
	await Bun.write(path.join(hooks, "post-checkout"), `#!/bin/sh\n${script}\n`);
	await fs.chmod(path.join(hooks, "post-checkout"), 0o755);
	git(repo, "config", "core.hooksPath", hooks);
};

/** Plans exit with warnings dropped; `confirm` answers prompts (default: none may come). */
const plan = (worktrees: SessionWorktree[], policy: WorktreeExitPolicy, confirm?: () => Promise<boolean>) =>
	planWorktreeExit(
		worktrees,
		policy,
		confirm ??
			(async () => {
				throw new Error(`${policy} must not prompt here`);
			}),
		() => {},
	);

/** Runs the post-checkout hook for `wt`, counting rescans; `rescan` runs inside each. */
async function runHook(wt: SessionWorktree, rescan: () => Promise<void> = async () => {}, disposed = () => false) {
	let rescans = 0;
	const warnings = await runSessionWorktreeHook(wt, {
		get isDisposed() {
			return disposed();
		},
		refreshSkillsAndCommands: async () => {
			rescans++;
			await rescan();
		},
	});
	return { warnings, rescans };
}

describe("session worktree helpers (real git and ovnfs checkouts)", () => {
	let root: string;
	let repo: string;
	let savedEnv: string | undefined;
	let savedCwd: string;
	const settings: Record<"git" | "ovnfs", Settings> = {} as Record<"git" | "ovnfs", Settings>;
	const branch = "wt/test-session";

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-wt-")));
		repo = path.join(root, "repo");
		const mount = path.join(root, "mnt");
		await fs.mkdir(repo);
		savedEnv = process.env.OMP_WORKTREE_DIR;
		savedCwd = process.cwd();
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "core.autocrlf", "false");
		await Bun.write(path.join(repo, "tracked.txt"), "base\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");
		// Under the git settings `/wt` makes linked git worktrees even where ovnfs is installed.
		settings.git = Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs" });
		const command = path.join(root, "ovnfs");
		await Bun.write(command, "#!/bin/sh\n");
		await fs.chmod(command, 0o755);
		settings.ovnfs = Settings.isolated({ "ovnfs.path": command });
		const checkouts = new Map<string, { name: string; path: string; source: string; created: string }>();
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: path.join(root, "ovnfs.sock") });
		vi.spyOn(daemon, "runningDaemon").mockResolvedValue({ socket: path.join(root, "ovnfs.sock") });
		vi.spyOn(client, "socketFeatures").mockResolvedValue(new Set(["rm.keep_commits"]));
		// A daemon whose checkouts are plain copies of the folder with their own git dir, as ovnfs serves them.
		vi.spyOn(client, "callSocket").mockImplementation(
			async <T>(_socket: string, op: string, args: object): Promise<T> => {
				const request = args as { dir?: string; name?: string; rev?: string; checkout?: string };
				if (op === "ls") return { checkouts: [...checkouts.values()] } as T;
				const target = path.join(mount, request.name ?? request.checkout ?? "");
				if (op === "new" && request.dir && request.name) {
					if (await exists(target)) throw new client.OvnfsError("exists", `checkout ${request.name} exists`);
					await fs.cp(request.dir, target, { recursive: true });
					if (request.rev) {
						git(target, "checkout", "-q", "-f", "--detach", request.rev);
						git(target, "clean", "-fdq");
					}
					const checkout = { name: request.name, path: target, source: request.dir, created: crypto.randomUUID() };
					checkouts.set(request.name, checkout);
					return { checkout } as T;
				}
				if (op === "rm" && request.checkout) {
					if (!(await exists(target))) throw new client.OvnfsError("not_found", `no checkout ${request.checkout}`);
					await fs.rm(target, { recursive: true, force: true });
					checkouts.delete(request.checkout);
					return {} as T;
				}
				throw new Error(`unexpected ovnfs op ${op}`);
			},
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.chdir(savedCwd);
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		await fs.rm(root, { recursive: true, force: true });
	});

	const create = ({ keepChanges = true, name = branch, backend = "git" as "git" | "ovnfs" } = {}) =>
		createSessionWorktree(repo, settings[backend], name, { keepChanges });

	it("offers a worktree only in a primary checkout with commits", async () => {
		const plain = path.join(root, "plain");
		const unborn = path.join(root, "unborn");
		await fs.mkdir(plain);
		await fs.mkdir(unborn);
		git(unborn, "init", "-q");
		await expect(createSessionWorktree(unborn, settings.git, branch)).rejects.toThrow("has no commits");
		expect(await exists(path.join(root, "wt"))).toBe(false);
		const wt = await create();
		expect(await canAutoCreateWorktree(repo)).toBe(true);
		expect(await canAutoCreateWorktree(plain)).toBe(false);
		expect(await canAutoCreateWorktree(unborn)).toBe(false);
		expect(await canAutoCreateWorktree(wt.path)).toBe(false);
	});

	it.each([
		["git", false],
		["git", true],
		["ovnfs", false],
		["ovnfs", true],
	] as const)("removes a %s worktree, keeping its branch only when it moved (%p)", async (backend, moved) => {
		const wt = await create({ backend });
		const tip = moved ? await commitFile(wt.path, "new.txt") : null;
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, moved });
		await removeSessionWorktree(wt, moved);
		expect(await exists(wt.path)).toBe(false);
		expect(worktreePaths(repo)).toEqual([repo]);
		// An ovnfs checkout's moved branch is copied into the source repo.
		expect(branchSha(repo, branch)).toBe(tip);
	});

	it("prompts instead of removing when commits exist only on a detached HEAD", async () => {
		const wt = await create();
		git(wt.path, "switch", "-q", "--detach");
		await commitFile(wt.path, "detached.txt");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, offBranch: true });
		const prompts: string[] = [];
		expect(
			await planWorktreeExit(
				[wt],
				"remove",
				async (_title, message) => !prompts.push(message),
				() => {},
			),
		).toEqual([]);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(`HEAD is not on ${branch}`);
		expect(await exists(wt.path)).toBe(true);
	});

	it("reports moved from the source repo when the worktree dir was deleted externally", async () => {
		const wt = await create();
		await commitFile(wt.path, "new.txt");
		await fs.rm(wt.path, { recursive: true, force: true });
		git(repo, "worktree", "prune");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, moved: true });
	});

	it("keeps the branch and reports, not throws, on exit when git cannot remove the worktree", async () => {
		const wt = await create();
		const exitPlan = await plan([wt], "remove");
		await fs.rm(wt.path, { recursive: true, force: true });
		git(repo, "worktree", "prune");
		await expect(removeSessionWorktree(wt, false)).rejects.toThrow(`branch '${branch}' kept`);
		expect(await removeExitWorktrees(exitPlan)).toEqual([
			`Failed to remove worktree ${wt.path}; branch '${branch}' kept.`,
		]);
		expect(branchSha(repo, branch)).toBe(wt.baseCommit);
	});

	it("starts from clean HEAD with keepChanges:false and reports worktree edits as dirty", async () => {
		await Bun.write(path.join(repo, "tracked.txt"), "edited\n");
		await Bun.write(path.join(repo, "untracked.txt"), "u\n");
		const wt = await create({ keepChanges: false });
		expect(wt.keptChanges).toBe(false);
		expect(wt.baseCommit).toBe(git(repo, "rev-parse", "HEAD"));
		expect(await Bun.file(path.join(wt.path, "tracked.txt")).text()).toBe("base\n");
		expect(await exists(path.join(wt.path, "untracked.txt"))).toBe(false);
		expect(git(wt.path, "status", "--porcelain")).toBe("");
		expect(git(repo, "diff", "--name-only")).toBe("tracked.txt");
		expect(git(repo, "ls-files", "--others", "--exclude-standard")).toBe("untracked.txt");
		expect(await inspectSessionWorktree(wt)).toEqual(clean);
		await Bun.write(path.join(wt.path, "tracked.txt"), "wt edit\n");
		expect(await inspectSessionWorktree(wt)).toEqual({ ...clean, dirty: true });
	});

	it("opens an ovnfs checkout from clean HEAD on the new branch without adding it to the source repo", async () => {
		await Bun.write(path.join(repo, "tracked.txt"), "edited\n");
		const wt = await create({ backend: "ovnfs", keepChanges: false });
		expect(await Bun.file(path.join(wt.path, "tracked.txt")).text()).toBe("base\n");
		expect(git(wt.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
		expect(branchSha(repo, branch)).toBeNull();
		expect(await inspectSessionWorktree(wt)).toEqual(clean);
	});

	it("plans newest first and removes from inside the newest worktree", async () => {
		const older = await create({ name: "wt/older" });
		const newer = await create({ name: "wt/newer" });
		const exitPlan = await plan([older, newer], "remove");
		expect(exitPlan.map(p => p.worktree.branch)).toEqual(["wt/newer", "wt/older"]);
		process.chdir(newer.path);
		expect(await removeExitWorktrees(exitPlan)).toEqual([
			`Removed worktree ${shortenPath(newer.path)}. Resuming opens in the directory you launch omp from.`,
		]);
		expect(await fs.realpath(process.cwd())).toBe(repo);
		expect(worktreePaths(repo)).toEqual([repo]);
		expect(branchSha(repo, "wt/newer")).toBeNull();
		expect(branchSha(repo, "wt/older")).toBeNull();
	});

	it.each([
		["a worktree removed without a prompt", "remove", undefined, "late.txt"],
		["a confirmed dirty worktree that got more uncommitted edits after the prompt", "ask", "dirty.txt", "dirty.txt"],
	] as const)("keeps %s when it changed after planning", async (_name, policy, dirtyFile, lateFile) => {
		const wt = await create();
		if (dirtyFile) await Bun.write(path.join(wt.path, dirtyFile), "d\n");
		const exitPlan = await plan([wt], policy, async () => true);
		expect(exitPlan.map(p => p.worktree)).toEqual([wt]);
		await Bun.write(path.join(wt.path, lateFile), "written during teardown\n");
		const messages = await removeExitWorktrees(exitPlan);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("changed while the session was closing");
		expect(await Bun.file(path.join(wt.path, lateFile)).text()).toBe("written during teardown\n");
	});

	it.each([
		["removes a confirmed dirty worktree from inside it and names the kept branch", "ask", false, true],
		["force-removes a dirty worktree without prompting, even after late edits,", "force", true, false],
	] as const)("%s and keeps a moved branch", async (_name, policy, lateEdit, inside) => {
		const wt = await create();
		const tip = await commitFile(wt.path, "work.txt");
		await Bun.write(path.join(wt.path, "dirty.txt"), "d\n");
		const exitPlan = await plan([wt], policy, policy === "ask" ? async () => true : undefined);
		expect(exitPlan.map(p => p.worktree)).toEqual([wt]);
		if (lateEdit) await Bun.write(path.join(wt.path, "dirty.txt"), "written during teardown\n");
		if (inside) process.chdir(wt.path);
		expect(await removeExitWorktrees(exitPlan)).toEqual(
			inside
				? [
						`Removed worktree ${shortenPath(wt.path)}. Resuming opens in the directory you launch omp from; its commits are on branch ${branch}.`,
					]
				: [],
		);
		expect(await exists(wt.path)).toBe(false);
		expect(branchSha(repo, branch)).toBe(tip);
	});

	it("keeps both branches when publishing a moved checkout would overwrite a divergent source branch", async () => {
		const wt = await create({ backend: "ovnfs" });
		await commitFile(wt.path, "checkout.txt");
		await commitFile(repo, "source.txt");
		git(repo, "branch", branch);
		const sourceTip = branchSha(repo, branch);
		const checkoutTip = branchSha(wt.path, branch);
		await expect(removeSessionWorktree(wt, true)).rejects.toThrow();
		expect(branchSha(repo, branch)).toBe(sourceTip);
		expect(branchSha(wt.path, branch)).toBe(checkoutTip);
	});

	it("keeps a checkout whose daemon cannot start instead of treating it as deleted", async () => {
		const wt = await create({ backend: "ovnfs" });
		vi.spyOn(daemon, "startDaemon").mockRejectedValue(new Error("ovnfs start failed"));
		const warnings: string[] = [];
		expect(
			await planWorktreeExit(
				[wt],
				"force",
				async () => true,
				message => warnings.push(message),
			),
		).toEqual([]);
		expect(warnings).toEqual(["ovnfs start failed"]);
		expect(await exists(wt.path)).toBe(true);
	});

	it.skipIf(process.platform === "win32").each(["git", "ovnfs"] as const)(
		"runs post-checkout in the new %s worktree with git's new-worktree arguments before the rescan",
		async backend => {
			await installHook(repo, 'printf "%s\\n" "$PWD" "$1" "$2" "$3" > .hook-ran');
			const wt = await create({ backend });
			let seenByRescan = "";
			const { warnings } = await runHook(wt, async () => {
				seenByRescan = await Bun.file(path.join(wt.path, ".hook-ran")).text();
			});
			expect(warnings).toEqual([]);
			expect(seenByRescan.trim().split("\n")).toEqual([
				wt.path,
				"0".repeat(wt.baseCommit.length),
				wt.baseCommit,
				"1",
			]);
			expect(await exists(path.join(repo, ".hook-ran"))).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps the worktree and reports a failing hook as one clean, bounded warning",
		async () => {
			await installHook(repo, "printf 'copying files\\n\\033[31mcp:\\tcannot stat %0200d\\033[0m\\n' 0 >&2; exit 1");
			const wt = await create();
			const { warnings, rescans } = await runHook(wt);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toStartWith("Worktree created, but post-checkout hook exited with 1: cp:");
			expect(warnings[0]).toContain("cannot stat");
			expect(warnings[0]).not.toMatch(/[\x00-\x1f\x7f]/);
			expect(Bun.stringWidth(warnings[0])).toBeLessThanOrEqual(TRUNCATE_LENGTHS.LONG);
			expect(rescans).toBe(1);
			expect(worktreePaths(repo)).toContain(wt.path);
		},
	);

	it("reports a rescan that throws as a warning", async () => {
		await installHook(repo, "exit 0");
		const { warnings } = await runHook(await create(), async () => {
			throw new Error("bad skill file");
		});
		expect(warnings).toEqual(["Worktree created, but skill and command rescan failed: bad skill file"]);
	});

	it("does not rescan a session that ended while the hook ran", async () => {
		const wt = await create();
		let ended = false;
		vi.spyOn(vcs, "runPostCheckoutHook").mockImplementation(async () => {
			ended = true;
			return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
		});
		expect((await runHook(wt, undefined, () => ended)).rescans).toBe(0);
	});

	it("reports a hook that could not be started and still rescans", async () => {
		const wt = await create();
		await fs.rm(wt.path, { recursive: true, force: true });
		const { warnings, rescans } = await runHook(wt);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toStartWith("Worktree created, but post-checkout hook could not run: ");
		expect(rescans).toBe(1);
	});

	it.skipIf(process.platform === "win32")("runs nothing and reports nothing when no git is found", async () => {
		await installHook(repo, "touch .hook-ran");
		const wt = await create();
		vi.spyOn(piUtils, "$which").mockReturnValue(null);
		expect(await runHook(wt)).toEqual({ warnings: [], rescans: 0 });
		expect(await exists(path.join(wt.path, ".hook-ran"))).toBe(false);
	});

	it("lists mixed worktrees, clears through their owners, and resumes a removed ovnfs session", async () => {
		const wt = await create({ backend: "ovnfs" });
		const native = await createSessionWorktree(
			repo,
			Settings.isolated({ "isolation.backend": "rcopy", "ovnfs.path": "/not-found/ovnfs" }),
			"wt/git",
		);
		const sessionsRoot = path.join(root, "sessions");
		const sourceDir = sessionDirForCwd(repo, sessionsRoot);
		const session = SessionManager.create(wt.path, sessionDirForCwd(wt.path, sessionsRoot));
		session.appendMessage({ role: "user", content: "working in ovnfs", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.setSessionName("ovnfs work", "user");
		await session.flush();
		const id = session.getSessionId();
		await session.close();
		const findSession = async () => {
			const listing = await SessionManager.listForPicker(repo, sourceDir, undefined, "repo", settings.ovnfs);
			return (await listing.complete).find(row => row.id === id);
		};
		expect((await findSession())?.cwd).toBe(wt.path);
		expect(await canAutoCreateWorktree(wt.path, settings.ovnfs)).toBe(false);

		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		await listWorktrees({ json: true });
		expect(JSON.parse(output.mock.calls.at(-1)?.[0])).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: wt.path, kind: "ovnfs" }),
				expect.objectContaining({ path: native.path, kind: "pr-checkout" }),
			]),
		);
		expect(await clearWorktrees({ all: true, json: true, dryRun: true })).toEqual({ removed: 0, failed: 0 });
		expect(await exists(wt.path)).toBe(true);
		expect(await clearWorktrees({ all: true, json: true, dryRun: false })).toEqual({ removed: 2, failed: 0 });
		expect(await exists(wt.path)).toBe(false);
		expect(await exists(native.path)).toBe(false);

		vi.spyOn(daemon, "runningDaemon").mockResolvedValue(undefined);
		const removed = await findSession();
		if (!removed) throw new Error("removed checkout session disappeared from its source picker");
		expect(await SessionManager.isStrandedIn(removed, repo, sourceDir, settings.ovnfs)).toBe(true);
	});
});
