import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	ISOLATION_OWNER_FILE,
	withIsolationSlotLock,
	writeIsolationOwner,
} from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import {
	reclaimAbandonedIsolation,
	reclaimAbandonedIsolations,
	scheduleIsolationReclaim,
} from "@oh-my-pi/pi-coding-agent/worktree/isolation-reclaim";
import { setWorktreesDir } from "@oh-my-pi/pi-utils";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_AGE_MS = 7 * DAY_MS;

// #13202: an interactive launch reclaims task-isolation sandboxes a crashed omp left behind,
// but only provably abandoned ones — never a live owner's, a fresh one, or a deliberately retained one.
describe("automatic task-isolation reclaim", () => {
	let base: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-reclaim-"));
		savedEnv = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(base);
	});

	afterEach(async () => {
		setWorktreesDir(undefined);
		if (savedEnv === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedEnv;
		await fs.rm(base, { recursive: true, force: true });
	});

	async function makeSandbox(name: string): Promise<string> {
		const dir = path.join(base, name);
		await fs.mkdir(path.join(dir, "m"), { recursive: true });
		await Bun.write(path.join(dir, "m", "work.txt"), "uncaptured\n");
		return dir;
	}

	async function deadPid(): Promise<number> {
		const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
		return proc.pid;
	}

	async function ageMarker(dir: string, ageMs: number): Promise<void> {
		const when = new Date(Date.now() - ageMs);
		await fs.utimes(path.join(dir, ISOLATION_OWNER_FILE), when, when);
	}

	async function deadOwnedSandbox(name: string, ageMs: number): Promise<string> {
		const dir = await makeSandbox(name);
		await Bun.write(path.join(dir, ISOLATION_OWNER_FILE), JSON.stringify({ pid: await deadPid(), id: name }));
		await ageMarker(dir, ageMs);
		return dir;
	}

	const exists = (p: string): Promise<boolean> =>
		fs.stat(p).then(
			() => true,
			() => false,
		);

	it("removes only old sandboxes whose recorded owner is gone", async () => {
		const abandoned = await deadOwnedSandbox("tdead0001", 8 * DAY_MS);
		const recent = await deadOwnedSandbox("tfresh002", DAY_MS);
		const retained = await deadOwnedSandbox("tret00003.retained-abc-1", 30 * DAY_MS);
		const live = await makeSandbox("tlive0004");
		await writeIsolationOwner(live, "live0004");
		await ageMarker(live, 30 * DAY_MS);
		const markerless = await makeSandbox("tnone0005");
		const corrupt = await makeSandbox("tbad00006");
		await Bun.write(path.join(corrupt, ISOLATION_OWNER_FILE), "{ not json");
		await ageMarker(corrupt, 30 * DAY_MS);
		const stray = path.join(base, "unrelated");
		await fs.mkdir(path.join(stray, "stuff"), { recursive: true });

		expect(await reclaimAbandonedIsolations(MIN_AGE_MS)).toBe(1);

		expect(await Promise.all([abandoned, recent, retained, live, markerless, corrupt, stray].map(exists))).toEqual([
			false,
			true,
			true,
			true,
			true,
			true,
			true,
		]);
	});

	it("keeps a sandbox a new run claimed after the slot was classified abandoned", async () => {
		const slot = await deadOwnedSandbox("tdead0001", 8 * DAY_MS);
		let reclaim: Promise<boolean> | undefined;
		// A new run with the same id swaps in its sandbox under the slot lock while the
		// reclaimer, having classified the old one abandoned, goes to remove it.
		await withIsolationSlotLock(async () => {
			reclaim = reclaimAbandonedIsolation(slot, MIN_AGE_MS);
			await fs.rm(slot, { recursive: true, force: true });
			await fs.mkdir(path.join(slot, "m"), { recursive: true });
			await writeIsolationOwner(slot, "tdead0001");
			await Bun.write(path.join(slot, "m", "live.txt"), "in progress\n");
		});

		expect(await reclaim).toBe(false);
		expect(await Bun.file(path.join(slot, "m", "live.txt")).text()).toBe("in progress\n");
	});

	it("finishes removing a sandbox whose earlier removal was interrupted", async () => {
		const slot = await deadOwnedSandbox("tdead0001", 8 * DAY_MS);
		const interrupted = await deadOwnedSandbox("tdead0002.reclaim-abc-1", 8 * DAY_MS);

		expect(await reclaimAbandonedIsolations(MIN_AGE_MS)).toBe(2);

		expect(await Promise.all([slot, interrupted].map(exists))).toEqual([false, false]);
		expect((await fs.readdir(base)).filter(name => name.includes(".reclaim-"))).toEqual([]);
	});

	it("runs at most one pass per interval", async () => {
		const first = await deadOwnedSandbox("tdead0001", 8 * DAY_MS);
		expect(await scheduleIsolationReclaim(MIN_AGE_MS)).toBe(1);
		expect(await exists(first)).toBe(false);

		const second = await deadOwnedSandbox("tdead0002", 8 * DAY_MS);
		expect(await scheduleIsolationReclaim(MIN_AGE_MS)).toBe(0);
		expect(await exists(second)).toBe(true);
	});
});
