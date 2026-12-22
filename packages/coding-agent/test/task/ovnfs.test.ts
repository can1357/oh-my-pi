/**
 * A failed ovnfs checkout removal must not erase the record `omp worktree clear`
 * needs, a lost creation reply keeps it, and no run touches another run's record.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearWorktrees } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";
import * as client from "../../src/ovnfs/client";
import * as daemon from "../../src/ovnfs/daemon";
import { ISOLATION_OWNER_FILE } from "../../src/task/isolation-ownership";
import * as isolationRunner from "../../src/task/isolation-runner";
import { OVNFS_CHECKOUT_FILE, releaseOvnfsCheckout } from "../../src/ovnfs/task-record";
import { ovnfsWorkspace } from "../../src/task/ovnfs";
import * as executorModule from "../../src/task/executor";
import * as worktreeModule from "../../src/task/worktree";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";

const COMMAND = "/opt/ovnfs/ovnfs";

interface CheckoutRecord {
	command: string;
	checkout: string;
	start?: string;
}

interface DaemonOp {
	op: string;
	checkout?: string;
	name?: string;
	base?: string;
	session?: string;
}

describe("ovnfs checkout recovery", () => {
	let root: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ovnfs-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "wt"));
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	function mockDaemon(handle: (op: DaemonOp) => unknown): void {
		vi.spyOn(daemon, "startDaemon").mockResolvedValue({ socket: "/tmp/ovnfs-test.sock" });
		vi.spyOn(client, "callSocket").mockImplementation(
			async <T>(_socket: string, op: string, args: object): Promise<T> => {
				const record = args as { checkout?: unknown; name?: unknown; base?: unknown; session?: unknown };
				return handle({
					op,
					checkout: typeof record.checkout === "string" ? record.checkout : undefined,
					name: typeof record.name === "string" ? record.name : undefined,
					base: typeof record.base === "string" ? record.base : undefined,
					session: typeof record.session === "string" ? record.session : undefined,
				}) as T;
			},
		);
	}

	async function makeRepo(name: string) {
		const repo = path.join(root, name);
		await fs.mkdir(repo);
		return repo;
	}

	function removalDaemon(remove: (op: DaemonOp) => void) {
		mockDaemon(op => {
			if (op.op === "new" && op.name) return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			if (op.op !== "rm") throw new Error(op.op);
			remove(op);
			return {};
		});
	}

	function busy() {
		throw new client.OvnfsError("busy", "checkout is busy");
	}

	/** The task-isolation dirs on disk. */
	async function isolationDirs(): Promise<string[]> {
		const parent = path.join(root, "wt");
		return (await fs.readdir(parent)).map(name => path.join(parent, name));
	}

	async function deadPid(): Promise<number> {
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		return proc.pid;
	}

	async function readRecord(dir: string): Promise<CheckoutRecord> {
		return (await Bun.file(path.join(dir, OVNFS_CHECKOUT_FILE)).json()) as CheckoutRecord;
	}

	/** Opens two workspaces for the same repo and agent id, as two omp processes can. */
	async function openTwice(repo: string, agentId: string) {
		const first = await ovnfsWorkspace(COMMAND)(repo, agentId);
		const [firstDir] = await isolationDirs();
		const firstRecord = await readRecord(firstDir);
		const second = await ovnfsWorkspace(COMMAND)(repo, agentId);
		const secondDir = (await isolationDirs()).find(dir => dir !== firstDir) ?? "";
		return { first, firstDir, firstRecord, second, secondDir };
	}

	it("gives each run of the same repo and id its own checkout and record", async () => {
		const removed: string[] = [];
		removalDaemon(op => {
			removed.push(op.checkout ?? "");
		});
		const { first, firstDir, firstRecord, second, secondDir } = await openTwice(await makeRepo("same-id"), "SameId");

		expect(removed).toEqual([]);
		expect(await readRecord(firstDir)).toEqual(firstRecord);
		expect(first.dir).toBe(`/mnt/ovnfs/${firstRecord.checkout}`);
		const secondRecord = await readRecord(secondDir);
		expect(second.dir).toBe(`/mnt/ovnfs/${secondRecord.checkout}`);

		await first.cleanup();
		expect(removed).toEqual([firstRecord.checkout]);
		expect(await isolationDirs()).toEqual([secondDir]);
		expect(await readRecord(secondDir)).toEqual(secondRecord);
	});

	it("clears a dead run's checkout and keeps the live run with the same id", async () => {
		const removed: string[] = [];
		removalDaemon(op => {
			removed.push(op.checkout ?? "");
		});
		const { firstDir, firstRecord, secondDir } = await openTwice(await makeRepo("clear"), "Crashed");
		await Bun.write(
			path.join(firstDir, ISOLATION_OWNER_FILE),
			JSON.stringify({ pid: await deadPid(), id: "Crashed" }),
		);

		vi.spyOn(console, "log").mockImplementation(() => {});
		expect(await clearWorktrees({ all: false, dryRun: false, json: true })).toEqual({ removed: 1, failed: 0 });
		expect(removed).toEqual([firstRecord.checkout]);
		expect(await isolationDirs()).toEqual([secondDir]);
	});

	it.each([
		{
			id: "LostReply",
			createError: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
			removeError: Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
			match: /socket hang up/,
			retained: true,
		},
		{
			id: "Confirmed",
			createError: new client.OvnfsError("invalid", "rejected"),
			removeError: new client.OvnfsError("not_found", "missing"),
			match: /ovnfs: invalid: rejected/,
			retained: false,
		},
		{
			id: "Collision",
			createError: new client.OvnfsError("exists", "already exists"),
			match: /ovnfs: exists: already exists/,
			retained: false,
		},
	])("recovers the checkout record after $id", async row => {
		const removed: string[] = [];
		let requested = "";
		mockDaemon(op => {
			if (op.op === "new") {
				requested = op.name ?? "";
				throw row.createError;
			}
			if (op.op !== "rm") throw new Error(op.op);
			removed.push(op.checkout ?? "");
			if (row.removeError) throw row.removeError;
			return {};
		});
		const repo = await makeRepo(row.id);
		await expect(ovnfsWorkspace(COMMAND)(repo, row.id)).rejects.toThrow(row.match);

		expect(requested).toMatch(new RegExp(`^omp-${row.id.toLowerCase()}-[0-9a-f]{6}$`));
		if (row.retained) {
			expect(removed).toContain(requested);
			const [baseDir] = await isolationDirs();
			const record = { command: COMMAND, checkout: requested };
			expect(await readRecord(baseDir)).toEqual(record);
			expect(await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE)).exists()).toBe(true);
			await expect(releaseOvnfsCheckout(baseDir)).rejects.toThrow(/connection refused/);
			expect(await readRecord(baseDir)).toEqual(record);
		} else {
			expect(removed).toEqual(row.removeError ? [requested] : []);
			expect(await isolationDirs()).toEqual([]);
		}
	});

	it("removes a new slot when the daemon cannot start", async () => {
		vi.spyOn(daemon, "startDaemon").mockRejectedValue(new Error("cannot run /opt/ovnfs/ovnfs"));
		const repo = await makeRepo("no-daemon");

		await expect(ovnfsWorkspace(COMMAND)(repo, "NoDaemon")).rejects.toThrow(/cannot run \/opt\/ovnfs\/ovnfs/);

		expect(await isolationDirs()).toEqual([]);
	});

	it("keeps the checkout record when closing a workspace cannot remove its checkout", async () => {
		let failRemoval = false;
		const removed: string[] = [];
		removalDaemon(op => {
			removed.push(op.checkout ?? "");
			if (failRemoval) busy();
		});
		const repo = await makeRepo("cleanup");
		const agentId = "Cleanup";
		const workspace = await ovnfsWorkspace(COMMAND)(repo, agentId);
		const [baseDir] = await isolationDirs();
		const record = await readRecord(baseDir);

		failRemoval = true;
		await workspace.cleanup();

		expect(removed).toContain(record.checkout);
		expect(await readRecord(baseDir)).toEqual(record);
		expect(workspace.dir).toBe(`/mnt/ovnfs/${record.checkout}`);

		failRemoval = false;
		await workspace.cleanup();
		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("records the spawning session on the checkout only for a daemon that takes it", async () => {
		const repo = await makeRepo("session");
		// A daemon without `new.session` refuses the unknown field, so it must not be sent.
		for (const [agentId, features, recorded] of [
			["New", ["new.session"], "parent-1"],
			["Old", [], undefined],
		] as const) {
			vi.restoreAllMocks();
			const opened: DaemonOp[] = [];
			vi.spyOn(client, "socketFeatures").mockResolvedValue(new Set<string>(features));
			mockDaemon(op => {
				if (op.op !== "new" || !op.name) throw new Error(op.op);
				opened.push(op);
				return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}` } };
			});
			await ovnfsWorkspace(COMMAND, "parent-1")(repo, agentId);
			expect(opened.map(op => op.session)).toEqual([recorded]);
		}
	});

	/** A daemon that captured `repo` as one repository on capture `b_1`, serving `features`. */
	function captureDaemon(repo: string, features: string[], handle: (op: DaemonOp) => unknown): void {
		vi.spyOn(client, "socketFeatures").mockResolvedValue(new Set(features));
		mockDaemon(op => {
			if (op.op === "new" && op.name && !op.base) {
				return {
					checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}`, base: "b_1" },
					capture: { root: repo, repos: [""] },
				};
			}
			return handle(op);
		});
	}

	it("starts from the checkout's capture only when the daemon can diff and reopen it", async () => {
		const repo = await makeRepo("features");
		captureDaemon(repo, ["diff.binary"], () => ({}));
		expect((await ovnfsWorkspace(COMMAND)(repo, "Old")).start).toBeUndefined();

		vi.restoreAllMocks();
		captureDaemon(repo, ["new.base", "diff.binary"], op => {
			if (op.op === "diff") throw new client.OvnfsError("unsupported", "a.big goes through a filter");
			return {};
		});
		const workspace = await ovnfsWorkspace(COMMAND)(repo, "New");
		expect(workspace.start).toBeDefined();
		// ovnfs leaves a filtered path to git: the runner then diffs against the baseline.
		expect(await workspace.start?.rootPatch()).toBeUndefined();
	});

	it("records the start checkout a branch baseline opens until it is removed", async () => {
		const repo = await makeRepo("start");
		const removed: string[] = [];
		const opened: DaemonOp[] = [];
		let failRemoval = false;
		captureDaemon(repo, ["new.base", "diff.binary"], op => {
			if (op.op === "new") {
				opened.push(op);
				return { checkout: { name: op.name, path: path.join(root, "missing", op.name ?? ""), base: op.base } };
			}
			if (op.op === "rm") {
				removed.push(op.checkout ?? "");
				// Only the removal after the baseline read fails; clearing a leftover first succeeds.
				if (failRemoval && opened.length > 0) throw new client.OvnfsError("busy", "checkout is busy");
				return {};
			}
			throw new Error(op.op);
		});
		const agentId = "Branch";
		const workspace = await ovnfsWorkspace(COMMAND)(repo, agentId);
		const [baseDir] = await isolationDirs();
		const { checkout } = await readRecord(baseDir);
		const start = `${checkout}-start`;

		failRemoval = true;
		// The start checkout's path is no repository, so the baseline read fails.
		await expect(workspace.start?.baseline()).rejects.toThrow();
		expect(opened).toEqual([{ op: "new", base: "b_1", name: start, checkout: undefined }]);
		expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout, start });

		// Closing the workspace removes the start checkout too, and keeps the record while it cannot.
		removed.length = 0;
		await workspace.cleanup();
		expect(removed).toEqual([start]);
		expect(await readRecord(baseDir)).toEqual({ command: COMMAND, checkout, start });

		failRemoval = false;
		removed.length = 0;
		await workspace.cleanup();
		expect(removed).toEqual([start, checkout]);
		await expect(fs.stat(baseDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	/**
	 * Runs agent `agentId` to success on a checkout of `repo` whose daemon diffs
	 * it as `patch`, with the branch commit stubbed to report `patch`.
	 */
	async function runOnCheckout(repo: string, agentId: string, mergeMode: "patch" | "branch", patch: string) {
		const artifactsDir = path.join(root, "artifacts", agentId);
		await fs.mkdir(artifactsDir, { recursive: true });
		const opened: DaemonOp[] = [];
		captureDaemon(repo, ["new.base", "diff.binary"], op => {
			if (op.op === "diff") return { patch, binary: true };
			if (op.op === "new") {
				opened.push(op);
				return { checkout: { name: op.name, path: `/mnt/ovnfs/${op.name}`, base: op.base } };
			}
			return {};
		});
		const baseline = {
			root: { repoRoot: repo, headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
			nested: [],
		};
		const captured = vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline);
		const committed = vi
			.spyOn(worktreeModule, "commitToBranch")
			.mockImplementation(async (_dir, _baseline, _taskId, branchName) => ({
				branchName,
				baseSha: "base",
				rootPatch: patch,
				nestedPatches: [],
			}));
		const succeeded = taskResult(agentId, "task", { output: "done", durationMs: 1, requests: 0 });
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(succeeded);
		const result = await isolationRunner.runIsolatedSubprocess({
			baseOptions: executorOptions(agentId, { cwd: repo, keepAlive: false }),
			context: { repoRoot: repo },
			openWorkspace: ovnfsWorkspace(COMMAND),
			agentId,
			mergeMode,
			artifactsDir,
			buildFailureResult: error => ({ ...succeeded, exitCode: 1, error: String(error) }),
		});
		return { result, opened, captured, committed, baseline };
	}

	const binaryPatch =
		"diff --git a/logo.bin b/logo.bin\nnew file mode 100644\nindex 0000000..1b2c3d4\nGIT binary patch\nliteral 3\nKcmZQzWMT#Y01f~L\n\nliteral 0\nHcmV?d00001\n\n";

	it("hands the daemon's binary patch to a patch-mode run without taking a baseline", async () => {
		const repo = await makeRepo("patch-run");
		const { result, captured, committed } = await runOnCheckout(repo, "PatchRun", "patch", binaryPatch);
		expect(result.error).toBeUndefined();
		expect(await Bun.file(result.patchPath ?? "").text()).toBe(binaryPatch);
		expect(captured).not.toHaveBeenCalled();
		expect(committed).not.toHaveBeenCalled();
	});

	it("commits the daemon's patch on the baseline of a checkout reopened on the same capture", async () => {
		const repo = await makeRepo("branch-run");
		const { result, opened, captured, committed, baseline } = await runOnCheckout(
			repo,
			"BranchRun",
			"branch",
			binaryPatch,
		);
		expect(result.branchName).toMatch(/^omp\/task\/BranchRun-[0-9a-f]{8}$/);
		const start = opened.find(op => op.base);
		expect(start?.base).toBe("b_1");
		expect(captured.mock.calls).toEqual([[`/mnt/ovnfs/${start?.name}`, repo]]);
		expect(committed).toHaveBeenCalledTimes(1);
		expect(committed.mock.calls[0]?.[1]).toBe(baseline);
		expect(committed.mock.calls[0]?.[6]).toEqual({ rootPatch: binaryPatch, nestedPatches: [] });
	});
});
