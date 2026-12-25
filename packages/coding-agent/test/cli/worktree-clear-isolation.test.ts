import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import Worktree from "@oh-my-pi/pi-coding-agent/commands/worktree";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ISOLATION_OWNER_FILE,
	RETAINED_BACKEND_FILE,
	writeIsolationOwner,
	writeRetainedBackend,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";

// #6761: `omp worktree clear` (no `--all`) deletes only task-isolation sandboxes whose owner is gone;
// a live owner's sandbox holds a running subagent's uncaptured work.
describe("worktree clear task-isolation ownership", () => {
	let base: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(base);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(base, { recursive: true, force: true });
	});

	async function makeSandbox(name: string): Promise<string> {
		const dir = path.join(base, name);
		await fs.mkdir(path.join(dir, "m"), { recursive: true });
		await Bun.write(path.join(dir, "m", "work.txt"), "uncaptured\n");
		return dir;
	}

	/** A sandbox whose owner marker names a spawned-and-reaped pid, so `kill(pid, 0)` reports ESRCH. */
	async function deadOwnedSandbox(name: string): Promise<string> {
		const dir = await makeSandbox(name);
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		await Bun.write(path.join(dir, ISOLATION_OWNER_FILE), JSON.stringify({ pid: proc.pid, id: name }));
		return dir;
	}

	const clear = () => clearWorktrees({ all: false, dryRun: false, json: true });
	const exists = (p: string): Promise<boolean> =>
		fs.stat(p).then(
			() => true,
			() => false,
		);

	it("keeps live-owned sandboxes and reclaims dead/markerless/corrupt ones", async () => {
		const live = await makeSandbox("tlive0001");
		await writeIsolationOwner(live, "live0001"); // marker names this test process
		const dead = await deadOwnedSandbox("tdead0002");
		const orphan = await makeSandbox("tnone0003"); // no marker at all (crashed pre-marker run)
		const corrupt = await makeSandbox("tbad00004");
		await Bun.write(path.join(corrupt, ISOLATION_OWNER_FILE), "{ not json");
		// Setup race: the live-owner marker is written before the backend materialises `m`.
		const pending = path.join(base, "tpend0005");
		await fs.mkdir(pending, { recursive: true });
		await writeIsolationOwner(pending, "pend0005");
		// Recycled pid: reassigned to this live process, but the recorded start-time token differs.
		const recycled = await makeSandbox("trecyc06");
		await Bun.write(
			path.join(recycled, ISOLATION_OWNER_FILE),
			JSON.stringify({ pid: process.pid, id: "recyc06", startToken: "not-the-current-token" }),
		);

		await clear();

		expect(await Bun.file(path.join(live, "m", "work.txt")).exists()).toBe(true);
		expect(await Promise.all([dead, orphan, corrupt, pending].map(exists))).toEqual([false, false, false, true]);
		// Windows has neither /proc start times nor `ps`, so the recycled pid is conservatively kept.
		expect(await exists(recycled)).toBe(process.platform === "win32");
	});

	it.each([
		{
			name: "unmounts a retained mounting-backend workspace before removal",
			sidecar: "overlay",
			stop: "ok",
			stopped: true,
			kept: false,
		},
		{
			name: "removes a sandbox without a retained-mount sidecar without unmounting",
			sidecar: "none",
			stop: "ok",
			stopped: false,
			kept: false,
		},
		{
			name: "keeps the workspace when its retained mount cannot stop",
			sidecar: "overlay",
			stop: "fail",
			stopped: true,
			kept: true,
		},
		{
			name: "keeps a workspace whose retained-mount metadata is unreadable",
			sidecar: "corrupt",
			stop: "ok",
			stopped: false,
			kept: true,
		},
	] as const)("$name", async ({ sidecar, stop, stopped, kept }) => {
		const retained = await deadOwnedSandbox("tret0007");
		if (sidecar === "overlay") await writeRetainedBackend(retained, natives.IsoBackendKind.Overlayfs);
		if (sidecar === "corrupt") await Bun.write(path.join(retained, RETAINED_BACKEND_FILE), "{ not json");
		const isoStopSpy = vi.spyOn(natives, "isoStop");
		if (stop === "ok") isoStopSpy.mockResolvedValue(undefined);
		else isoStopSpy.mockRejectedValue(new Error("umount EBUSY"));

		const { failed } = await clear();

		if (stopped) expect(isoStopSpy).toHaveBeenCalledWith(natives.IsoBackendKind.Overlayfs, path.join(retained, "m"));
		else expect(isoStopSpy).not.toHaveBeenCalled();
		if (stop === "fail") expect(failed).toBe(1);
		expect(await Bun.file(path.join(retained, "m", "work.txt")).exists()).toBe(kept);
		expect(await exists(retained)).toBe(kept);
	});

	// The path used to be parsed and dropped, so naming one sandbox deleted every orphan.
	describe("with a path", () => {
		let errors: string[];

		beforeEach(() => {
			errors = [];
			vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
			vi.spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
		});

		afterEach(() => {
			process.exitCode = 0;
		});

		const run = (...argv: string[]) =>
			new Worktree(["clear", ...argv], { bin: "omp", version: "0.0.0", commands: new Map() }).run();

		it("removes only the named orphan", async () => {
			const named = await deadOwnedSandbox("tnamed08");
			const other = await deadOwnedSandbox("tother09");

			await run(`${named}${path.sep}`);

			expect(await exists(named)).toBe(false);
			expect(await exists(other)).toBe(true);
			expect(process.exitCode ?? 0).toBe(0);
		});

		it("previews only the named orphan and removes nothing on a dry run", async () => {
			const named = await deadOwnedSandbox("tnamed08");
			const other = await deadOwnedSandbox("tother09");
			const log = vi.spyOn(console, "log");

			await run(named, "--dry-run", "--json");

			expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ wouldRemove: [named] });
			expect(await Promise.all([named, other].map(exists))).toEqual([true, true]);
		});

		it("fails without removing anything when the path is unmanaged, inside an entry, or live", async () => {
			const orphan = await deadOwnedSandbox("torphan10");
			const live = await makeSandbox("tlive0011");
			await writeIsolationOwner(live, "live0011");

			for (const target of [path.join(base, "missing"), path.join(orphan, "m"), base, live]) {
				process.exitCode = 0;
				await run(target);
				expect(process.exitCode).toBe(1);
				expect(errors.at(-1)).toContain(target);
			}
			expect(await Promise.all([orphan, live].map(exists))).toEqual([true, true]);
		});

		it("rejects a path with --all, a second path, or an empty path before removing anything", async () => {
			const orphan = await deadOwnedSandbox("torphan10");
			const other = await deadOwnedSandbox("tother09");

			await expect(run(orphan, "--all")).rejects.toThrow("--all");
			await expect(run(orphan, other)).rejects.toThrow(other);
			await expect(run("")).rejects.toThrow("empty");
			expect(await Promise.all([orphan, other].map(exists))).toEqual([true, true]);
		});

		it.skipIf(process.platform === "win32")("removes a symlinked entry, not the entry it points to", async () => {
			const target = await deadOwnedSandbox("ttarget12");
			const link = path.join(base, "alink0013");
			await fs.symlink(target, link);

			await run(link);

			expect(await fs.lstat(link).catch(() => null)).toBeNull();
			expect(await Bun.file(path.join(target, "m", "work.txt")).exists()).toBe(true);
		});
	});
});

// Git links a checkout back with a relative gitdir under `worktree.useRelativePaths`. Resolved against the
// process cwd instead of the checkout, a live PR checkout looked untracked and `clear` deleted it.
describe("worktree clear PR checkouts", () => {
	let root: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-clear-pr-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** A PR checkout whose `.git` file links back to `repo` relatively; `tracked` keeps its admin dir. */
	async function relativeCheckout(name: string, tracked: boolean): Promise<string> {
		const adminDir = path.join(root, "repo", ".git", "worktrees", name);
		if (tracked) await Bun.write(path.join(adminDir, "HEAD"), `ref: refs/heads/${name}\n`);
		const dir = path.join(root, "wt", name);
		await Bun.write(path.join(dir, ".git"), `gitdir: ${path.relative(dir, adminDir)}\n`);
		return dir;
	}

	it("keeps a tracked checkout with a relative gitdir and still clears an untracked one", async () => {
		const live = await relativeCheckout("pr-live", true);
		const stale = await relativeCheckout("pr-stale", false);

		await clearWorktrees({ all: false, dryRun: false, json: true });

		expect(await Bun.file(path.join(live, ".git")).exists()).toBe(true);
		expect(await Bun.file(path.join(stale, ".git")).exists()).toBe(false);
	});
});
