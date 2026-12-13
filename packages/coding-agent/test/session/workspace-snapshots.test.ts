import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	changedPathsBetween,
	describeWorkspaceUndo,
	formatWorkspaceRestoreConfirmation,
	formatWorkspaceRestorePlan,
	gcWorkspaceSnapshots,
	SnapshotConflictError,
	summarizeWorkspaceRestore,
	WorkspaceSnapshotManager,
	type WorkspaceRestorePlan,
	type WorkspaceSnapshotRecord,
} from "@oh-my-pi/pi-coding-agent/session/workspace-snapshots";
import { PREVIEW_LIMITS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir } from "@oh-my-pi/pi-utils";

const posixModes = process.platform !== "win32";

async function put(root: string, rel: string, content: string | Uint8Array): Promise<void> {
	await Bun.write(path.join(root, rel), content);
}

async function text(root: string, rel: string): Promise<string> {
	return Bun.file(path.join(root, rel)).text();
}

async function exists(root: string, rel: string): Promise<boolean> {
	try {
		await fs.lstat(path.join(root, rel));
		return true;
	} catch {
		return false;
	}
}

function required(record: WorkspaceSnapshotRecord | null): WorkspaceSnapshotRecord {
	expect(record).not.toBeNull();
	return record as WorkspaceSnapshotRecord;
}

async function conflictsOf(pending: Promise<unknown>): Promise<readonly string[]> {
	const error = await pending.then(
		() => undefined,
		(err: unknown) => err,
	);
	expect(error).toBeInstanceOf(SnapshotConflictError);
	return (error as SnapshotConflictError).conflicts;
}

async function onlyStoreDir(storeRoot: string): Promise<string> {
	const [storeDir] = await fs.readdir(storeRoot);
	return path.join(storeRoot, storeDir);
}

describe("WorkspaceSnapshotManager", () => {
	afterEach(() => vi.restoreAllMocks());

	it("diffs and restores two turns of edits byte-exact, storing each distinct content once", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		const binary = Uint8Array.from({ length: 256 }, (_, i) => i);
		await put(root, "a.txt", "alpha\n");
		await put(root, "src/b.ts", "export const b = 1;\n");
		await put(root, "gone.txt", "deleted in turn 1\n");
		await put(root, "data.bin", binary);
		await put(root, "bin/run.sh", "#!/bin/sh\necho run\n");
		if (posixModes) await fs.chmod(path.join(root, "bin/run.sh"), 0o755);

		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const turn1 = required(await manager.checkpoint({ label: "turn 1", entryId: "user-1" }));

		await put(root, "a.txt", "alpha edited by turn 1\n");
		await put(root, "new/created.txt", "created in turn 1\n");
		await fs.rm(path.join(root, "gone.txt"));
		await put(root, "data.bin", binary.slice().reverse());
		required(await manager.capturePostTurnBaseline());
		const turn2 = required(await manager.checkpoint({ label: "turn 2" }));

		await put(root, "src/b.ts", "export const b = 2;\n");
		await put(root, "c.txt", "created in turn 2\n");
		required(await manager.capturePostTurnBaseline());

		expect(manager.listSnapshots().map(s => s.label)).toEqual(["turn 1", "turn 2"]);
		expect(manager.latestSnapshot()).toBe(turn2);
		expect(manager.snapshotForEntry("user-1")).toBe(turn1);

		expect(await manager.changedSince(turn2.id)).toEqual([
			{ path: "c.txt", status: "added" },
			{ path: "src/b.ts", status: "modified" },
		]);
		expect(await manager.changedSince(turn1.id)).toEqual([
			{ path: "a.txt", status: "modified" },
			{ path: "c.txt", status: "added" },
			{ path: "data.bin", status: "modified" },
			{ path: "gone.txt", status: "deleted" },
			{ path: "new/created.txt", status: "added" },
			{ path: "src/b.ts", status: "modified" },
		]);

		// alpha, b=1, gone, binary, run.sh, then turn 1's alpha edit, created, reversed binary, then b=2 and c.
		expect(await fs.readdir(path.join(await onlyStoreDir(store.path()), "blobs"))).toHaveLength(10);

		const result = await manager.restoreTo(turn1.id);
		expect(result.restored).toEqual(["a.txt", "data.bin", "gone.txt", "src/b.ts"]);
		expect(result.deleted).toEqual(["c.txt", "new/created.txt"]);
		expect(result.unchanged).toBe(1);
		expect(result.skipped).toEqual([]);
		expect(await text(root, "a.txt")).toBe("alpha\n");
		expect(await text(root, "src/b.ts")).toBe("export const b = 1;\n");
		expect(await text(root, "gone.txt")).toBe("deleted in turn 1\n");
		expect(new Uint8Array(await Bun.file(path.join(root, "data.bin")).arrayBuffer())).toEqual(binary);
		expect(await exists(root, "c.txt")).toBe(false);
		expect(await exists(root, "new")).toBe(false);
		expect(await exists(root, "src")).toBe(true);
		if (posixModes) expect((await fs.stat(path.join(root, "bin/run.sh"))).mode & 0o777).toBe(0o755);
		expect(await manager.changedSince(turn1.id)).toEqual([]);

		// A later session of the same workspace resolves the persisted snapshot by id.
		const resumed = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s2", storeRoot: store.path() });
		expect(await resumed.changedSince(turn2.id)).toEqual([
			{ path: "a.txt", status: "modified" },
			{ path: "data.bin", status: "modified" },
			{ path: "gone.txt", status: "added" },
			{ path: "new/created.txt", status: "deleted" },
		]);
	});

	it("never captures or deletes oversized, gitignored, dependency, build or symlinked files", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		using outside = TempDir.createSync("@omp-ws-snap-outside-");
		const root = work.path();
		await put(root, ".gitignore", "*.log\n");
		await put(root, "keep.txt", "keep\n");
		await put(root, "big.bin", "x".repeat(200));

		const manager = new WorkspaceSnapshotManager({
			workdir: root,
			sessionId: "s1",
			storeRoot: store.path(),
			maxFileBytes: 64,
		});
		const before = required(await manager.checkpoint({ label: "turn 1" }));
		expect(Object.keys(before.files).sort()).toEqual([".gitignore", "keep.txt"]);
		expect(before.excluded).toEqual(["big.bin"]);

		// The oversized file shrinks below the limit; it must still never read as agent-created.
		await put(root, "big.bin", "small");
		await put(root, "debug.log", "ignored\n");
		await put(root, "node_modules/pkg/index.js", "module.exports = 1;\n");
		await put(root, "target/debug/out.o", "build output\n");
		await put(root, "nested/.venv/lib.py", "venv\n");
		await put(outside.path(), "secret.txt", "outside the workspace\n");
		if (posixModes) await fs.symlink(path.join(outside.path(), "secret.txt"), path.join(root, "link.txt"));
		await put(root, "fresh.txt", "agent-created\n");
		required(await manager.capturePostTurnBaseline());

		expect(manager.excludedPaths.has("big.bin")).toBe(true);
		expect(await manager.changedSince(before.id)).toEqual([{ path: "fresh.txt", status: "added" }]);

		const result = await manager.restoreTo(before.id);
		expect(result.deleted).toEqual(["fresh.txt"]);
		expect(result.restored).toEqual([]);
		expect(await text(root, "big.bin")).toBe("small");
		expect(await text(root, "debug.log")).toBe("ignored\n");
		expect(await text(root, "node_modules/pkg/index.js")).toBe("module.exports = 1;\n");
		expect(await text(root, "target/debug/out.o")).toBe("build output\n");
		expect(await text(root, "nested/.venv/lib.py")).toBe("venv\n");
		if (posixModes) expect((await fs.lstat(path.join(root, "link.txt"))).isSymbolicLink()).toBe(true);
		expect(await text(outside.path(), "secret.txt")).toBe("outside the workspace\n");
	});

	it("refuses to overwrite external edits made after the post-turn baseline unless forced", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "shared.txt", "v1\n");
		await put(root, "agent-only.txt", "original\n");

		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const before = required(await manager.checkpoint({ label: "turn 1" }));
		await put(root, "shared.txt", "v2 agent\n");
		await put(root, "agent-only.txt", "agent edit\n");
		await put(root, "agent-new.txt", "agent created\n");
		required(await manager.capturePostTurnBaseline());

		await put(root, "shared.txt", "v3 user\n");

		expect(await conflictsOf(manager.restoreTo(before.id))).toEqual(["shared.txt"]);
		expect(await text(root, "shared.txt")).toBe("v3 user\n");
		expect(await text(root, "agent-only.txt")).toBe("agent edit\n");
		expect(await exists(root, "agent-new.txt")).toBe(true);

		const forced = await manager.restoreTo(before.id, { force: true });
		expect(forced.restored).toEqual(["agent-only.txt", "shared.txt"]);
		expect(forced.deleted).toEqual(["agent-new.txt"]);
		expect(await text(root, "shared.txt")).toBe("v1\n");
		expect(await text(root, "agent-only.txt")).toBe("original\n");
		expect(await exists(root, "agent-new.txt")).toBe(false);
	});

	it("treats every change as external without a baseline, and /undo picks only completed turns on the active branch", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		const turn1 = required(await manager.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "v2 agent\n");
		const baseline1 = required(await manager.capturePostTurnBaseline());
		// Turn 2 ran only read-only tools, so it never captured a baseline.
		const turn2 = required(await manager.checkpoint({ label: "turn 2", entryId: "u2" }));

		// Nothing changed since: rewinding through the read-only turn is safe.
		expect((await manager.restoreTo(turn1.id, { dryRun: true })).restored).toEqual(["a.txt"]);

		await put(root, "a.txt", "v3 user\n");
		await put(root, "notes.md", "user notes\n");
		expect(await conflictsOf(manager.restoreTo(turn2.id))).toEqual(["a.txt", "notes.md"]);
		expect(await conflictsOf(manager.restoreTo(turn1.id))).toEqual(["a.txt", "notes.md"]);
		expect(await text(root, "a.txt")).toBe("v3 user\n");
		expect(await text(root, "notes.md")).toBe("user notes\n");

		const latest = await manager.findLatestRestorableTurn();
		expect(latest?.checkpoint).toBe(turn1);
		expect(latest?.baseline).toBe(baseline1);
		expect((await manager.findLatestRestorableTurn(new Set(["u1", "u2"])))?.checkpoint).toBe(turn1);
		expect(await manager.findLatestRestorableTurn(new Set(["u2", "other-branch"]))).toBeUndefined();

		await manager.restoreTo(turn1.id, { force: true });
		expect(await text(root, "a.txt")).toBe("v1\n");
		expect(await exists(root, "notes.md")).toBe(false);
		// That turn is undone now; nothing earlier changed files.
		expect(await manager.findLatestRestorableTurn()).toBeUndefined();
	});

	it("flags files edited outside the agent between earlier turns", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "code.ts", "v1\n");
		await put(root, "notes.md", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		await put(root, "code.ts", "v2 agent\n");
		required(await manager.capturePostTurnBaseline());
		await put(root, "notes.md", "v2 user\n");
		const turn2 = required(await manager.checkpoint({ label: "turn 2" }));
		await put(root, "code.ts", "v3 agent\n");
		required(await manager.capturePostTurnBaseline());

		expect(await conflictsOf(manager.restoreTo(turn1.id))).toEqual(["notes.md"]);
		expect(await text(root, "notes.md")).toBe("v2 user\n");
		expect(await text(root, "code.ts")).toBe("v3 agent\n");

		const result = await manager.restoreTo(turn2.id);
		expect(result.restored).toEqual(["code.ts"]);
		expect(await text(root, "code.ts")).toBe("v2 agent\n");
		expect(await text(root, "notes.md")).toBe("v2 user\n");
	});

	it("never treats an excluded path as matching content it never captured", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "grow.txt", "small\n");
		await put(root, "swap.txt", "regular\n");
		const manager = new WorkspaceSnapshotManager({
			workdir: root,
			sessionId: "s1",
			storeRoot: store.path(),
			maxFileBytes: 64,
		});

		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		await put(root, "grow.txt", "x".repeat(200));
		if (posixModes) {
			await fs.rm(path.join(root, "swap.txt"));
			await fs.symlink("grow.txt", path.join(root, "swap.txt"));
		}
		const baseline = required(await manager.capturePostTurnBaseline());
		expect(baseline.excluded).toEqual(posixModes ? ["grow.txt", "swap.txt"] : ["grow.txt"]);

		// The user rewrites both after the turn; the baseline cannot tell.
		await put(root, "grow.txt", "y".repeat(300));
		if (posixModes) {
			await fs.rm(path.join(root, "swap.txt"));
			await put(root, "swap.txt", "user regular\n");
		}
		expect(await conflictsOf(manager.restoreTo(turn1.id))).toEqual(
			posixModes ? ["grow.txt", "swap.txt"] : ["grow.txt"],
		);
		expect(await text(root, "grow.txt")).toBe("y".repeat(300));
		if (posixModes) expect(await text(root, "swap.txt")).toBe("user regular\n");

		await manager.restoreTo(turn1.id, { force: true });
		expect(await text(root, "grow.txt")).toBe("small\n");
		expect(await text(root, "swap.txt")).toBe("regular\n");
	});

	it("deletes a file renamed during the turn and restores its old name", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "src/old.ts", "export const value = 1;\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		// A rename keeps the inode (and birth time) of a file that existed before the snapshot.
		await fs.rename(path.join(root, "src/old.ts"), path.join(root, "src/new.ts"));
		required(await manager.capturePostTurnBaseline());

		const result = await manager.restoreTo(turn1.id);
		expect(result.restored).toEqual(["src/old.ts"]);
		expect(result.deleted).toEqual(["src/new.ts"]);
		expect(await text(root, "src/old.ts")).toBe("export const value = 1;\n");
		expect(await exists(root, "src/new.ts")).toBe(false);
	});

	it("keeps files that may have been ignored at the snapshot, but deletes ones created under appended ignore rules", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, ".gitignore", "*.env\n");
		await put(root, "local.env", "SECRET=1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		// Appending a pattern can only hide more files, so what is visible now was absent then.
		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		expect(Object.keys(turn1.files)).toEqual([".gitignore"]);
		await put(root, ".gitignore", "*.env\ndist/\n");
		await put(root, "created.ts", "agent\n");
		required(await manager.capturePostTurnBaseline());
		const appended = await manager.restoreTo(turn1.id);
		expect(appended).toEqual({ restored: [".gitignore"], deleted: ["created.ts"], unchanged: 0, skipped: [] });

		// Dropping the rule un-ignores local.env: it existed before the turn and must survive.
		const turn2 = required(await manager.checkpoint({ label: "turn 2" }));
		await put(root, ".gitignore", "");
		await put(root, "src/feature.ts", "agent\n");
		required(await manager.capturePostTurnBaseline());
		const dropped = await manager.restoreTo(turn2.id);
		expect(dropped.restored).toEqual([".gitignore"]);
		expect(dropped.deleted).toEqual([]);
		expect(dropped.skipped).toEqual(["local.env", "src/feature.ts"]);
		expect(await text(root, "local.env")).toBe("SECRET=1\n");
		expect(await text(root, ".gitignore")).toBe("*.env\n");
	});

	it("checks every occupant of a directory in a snapshotted file's place before deleting anything", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, ".gitignore", "*.tmp\n");
		await put(root, "out", "a file\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		await fs.rm(path.join(root, "out"));
		await put(root, "out/gen/code.txt", "generated\n");
		await put(root, "out/cache.tmp", "ignored\n");
		await fs.mkdir(path.join(root, "out/empty"));
		required(await manager.capturePostTurnBaseline());

		expect(await conflictsOf(manager.restoreTo(turn1.id))).toEqual(["out"]);
		expect(await text(root, "out/gen/code.txt")).toBe("generated\n");
		expect(await text(root, "out/cache.tmp")).toBe("ignored\n");

		await fs.rm(path.join(root, "out/cache.tmp"));
		const result = await manager.restoreTo(turn1.id);
		expect(result.restored).toEqual(["out"]);
		expect(result.deleted).toEqual(["out/gen/code.txt"]);
		expect(await text(root, "out")).toBe("a file\n");
	});

	it("refuses to restore once the workspace root was replaced or redirected", async () => {
		using parent = TempDir.createSync("@omp-ws-snap-parent-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = path.join(parent.path(), "ws");
		const moved = path.join(parent.path(), "ws-moved");
		await put(root, "a.txt", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		await put(root, "a.txt", "v2\n");
		required(await manager.capturePostTurnBaseline());

		await fs.rename(root, moved);
		await put(root, "a.txt", "another workspace\n");
		await expect(manager.restoreTo(turn1.id, { force: true })).rejects.toThrow(/replaced or moved/);
		expect(await text(root, "a.txt")).toBe("another workspace\n");

		if (posixModes) {
			await fs.rm(root, { recursive: true });
			await fs.symlink(moved, root);
			await expect(manager.restoreTo(turn1.id, { force: true })).rejects.toThrow(/replaced or moved/);
			expect(await text(moved, "a.txt")).toBe("v2\n");
		}
	});

	it.skipIf(!posixModes)("keeps the store owner-only under a permissive umask", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		const previousUmask = process.umask(0o022);
		try {
			await put(root, "secret.txt", "token\n");
			await fs.chmod(path.join(root, "secret.txt"), 0o600);
			const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
			const turn1 = required(await manager.checkpoint({ label: "turn 1", entryId: "u1" }));
			await put(root, "secret.txt", "rotated\n");
			required(await manager.capturePostTurnBaseline());
			await manager.restoreTo(turn1.id);

			const storeDir = await onlyStoreDir(store.path());
			expect((await fs.stat(storeDir)).mode & 0o777).toBe(0o700);
			const modes = new Map<string, number>();
			for (const rel of await fs.readdir(storeDir, { recursive: true })) {
				const stat = await fs.lstat(path.join(storeDir, rel));
				modes.set(rel, stat.mode & 0o777);
				expect(stat.mode & 0o777).toBe(stat.isDirectory() ? 0o700 : 0o600);
			}
			for (const dir of ["blobs", "manifests", "snapshots", "sessions"]) expect(modes.get(dir)).toBe(0o700);
			expect([...modes.keys()].filter(rel => rel.startsWith(`blobs${path.sep}`))).toHaveLength(2);
		} finally {
			process.umask(previousUmask);
		}
	});

	it("excludes the whole store root from a workspace that contains it", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		const root = work.path();
		const storeRoot = path.join(root, ".omp-store");
		await put(root, "main.ts", "main\n");
		await put(root, "sub/lib.ts", "lib\n");
		// A sibling workspace inside this one publishes its own store under the shared root.
		const sibling = new WorkspaceSnapshotManager({ workdir: path.join(root, "sub"), sessionId: "s1", storeRoot });
		required(await sibling.checkpoint({ label: "sibling" }));

		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot });
		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		expect(Object.keys(turn1.files)).toEqual(["main.ts", "sub/lib.ts"]);
		expect(turn1.dirs).toEqual(["sub"]);
	});

	it("lets every running write settle before rejecting a failed restore", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		const names = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`);
		for (const name of names) await put(root, name, `${name} v1\n`);
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		for (const name of names) await put(root, name, `${name} v2\n`);
		required(await manager.capturePostTurnBaseline());

		const copyFile = fs.copyFile;
		const otherStarted = Promise.withResolvers<void>();
		let inFlight = 0;
		vi.spyOn(fs, "copyFile").mockImplementation(async (src, dest, mode) => {
			inFlight++;
			try {
				if (!String(dest).includes(".f00.txt.")) {
					otherStarted.resolve();
					await copyFile(src, dest, mode);
					return;
				}
				// Fail while other writes are still copying.
				await otherStarted.promise;
				throw new Error("disk full");
			} finally {
				inFlight--;
			}
		});

		await expect(manager.restoreTo(turn1.id)).rejects.toThrow("disk full");
		expect(inFlight).toBe(0);
	});

	it("hydrates a resumed session's checkpoints, baselines and entry links", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		const first = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const turn1 = required(await first.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "v2\n");
		required(await first.capturePostTurnBaseline());
		const turn2 = required(await first.checkpoint({ label: "turn 2" }));
		first.linkEntryId(turn2.id, "u2");
		await put(root, "a.txt", "v3\n");
		required(await first.capturePostTurnBaseline());
		// Queued behind the entry link's write.
		await first.changedSince(turn2.id);

		const resumed = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		expect((await resumed.listSnapshotsAsync()).map(s => s.id)).toEqual([turn1.id, turn2.id]);
		expect((await resumed.snapshotForEntryAsync("u2"))?.id).toBe(turn2.id);
		expect((await resumed.findLatestRestorableTurn(new Set(["u1", "u2"])))?.checkpoint.id).toBe(turn2.id);

		// The hydrated history still tells the user's edits from the agent's.
		await put(root, "a.txt", "user\n");
		expect(await conflictsOf(resumed.restoreTo(turn1.id))).toEqual(["a.txt"]);
		await put(root, "a.txt", "v3\n");
		expect((await resumed.restoreTo(turn1.id)).restored).toEqual(["a.txt"]);
		expect(await text(root, "a.txt")).toBe("v1\n");

		const otherSession = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s2", storeRoot: store.path() });
		expect(await otherSession.listSnapshotsAsync()).toEqual([]);
	});

	it("pairs a baseline only with the checkpoint it closed", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		await put(root, "notes.md", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		// Turn 1 runs only read-only tools, and the user edits notes before turn 2.
		const turn1 = required(await manager.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "notes.md", "v2 user\n");
		// Turn 2's checkpoint fails, so the baseline after it closes no checkpoint.
		const open = fs.open;
		const failing = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (String(file).endsWith("notes.md")) throw Object.assign(new Error("I/O error"), { code: "EIO" });
			return open(file, flags, mode);
		});
		expect(await manager.checkpoint({ label: "turn 2", entryId: "u2" })).toBeNull();
		failing.mockRestore();
		await put(root, "a.txt", "v2 agent\n");
		const orphan = required(await manager.capturePostTurnBaseline());
		expect(orphan.checkpointId).toBeUndefined();

		expect(await manager.findLatestRestorableTurn()).toBeUndefined();
		expect(await conflictsOf(manager.restoreTo(turn1.id))).toEqual(["a.txt", "notes.md"]);
		expect(await text(root, "notes.md")).toBe("v2 user\n");

		const turn3 = required(await manager.checkpoint({ label: "turn 3", entryId: "u3" }));
		await put(root, "a.txt", "v3 agent\n");
		expect(required(await manager.capturePostTurnBaseline()).checkpointId).toBe(turn3.id);
		expect((await manager.findLatestRestorableTurn())?.checkpoint).toBe(turn3);
	});

	it("never lets the records around a lost one read as adjacent", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		const first = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const turn1 = required(await first.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "v2\n");
		const baseline1 = required(await first.capturePostTurnBaseline());
		await first.restoreTo(turn1.id);
		expect(await first.findLatestRestorableTurn()).toBeUndefined();

		// The record of that undo goes missing.
		const snapshotsDir = path.join(await onlyStoreDir(store.path()), "snapshots");
		const lost = (await fs.readdir(snapshotsDir)).filter(
			name => name !== `${turn1.id}.json` && name !== `${baseline1.id}.json`,
		);
		expect(lost).toHaveLength(1);
		await fs.rm(path.join(snapshotsDir, lost[0]));

		const resumed = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		expect((await resumed.listSnapshotsAsync()).map(s => s.id)).toEqual([turn1.id]);
		expect(await resumed.findLatestRestorableTurn()).toBeUndefined();

		const turn2 = required(await resumed.checkpoint({ label: "turn 2", entryId: "u2" }));
		await put(root, "a.txt", "v3\n");
		required(await resumed.capturePostTurnBaseline());
		expect((await resumed.findLatestRestorableTurn())?.checkpoint).toBe(turn2);
	});

	it.skipIf(!posixModes)("refuses a store directory redirected through a symlink before touching it", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		using outside = TempDir.createSync("@omp-ws-snap-outside-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		await fs.chmod(outside.path(), 0o755);
		const hash = new Bun.CryptoHasher("sha256")
			.update(await fs.realpath(root))
			.digest("hex")
			.slice(0, 16);
		const storeDir = path.join(store.path(), hash);

		await fs.symlink(outside.path(), storeDir);
		const redirected = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		expect(await redirected.checkpoint({ label: "turn 1" })).toBeNull();
		expect((await fs.stat(outside.path())).mode & 0o777).toBe(0o755);
		expect(await fs.readdir(outside.path())).toEqual([]);

		await fs.rm(storeDir);
		await fs.mkdir(storeDir);
		await fs.symlink(outside.path(), path.join(storeDir, "blobs"));
		const redirectedChild = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		expect(await redirectedChild.checkpoint({ label: "turn 1" })).toBeNull();
		expect((await fs.stat(outside.path())).mode & 0o777).toBe(0o755);
		expect(await fs.readdir(outside.path())).toEqual([]);
	});

	it("ignores persisted history recorded for another directory at the same path", async () => {
		using parent = TempDir.createSync("@omp-ws-snap-parent-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = path.join(parent.path(), "ws");
		await put(root, "a.txt", "v1\n");
		const first = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		required(await first.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "v2\n");
		required(await first.capturePostTurnBaseline());

		// A different checkout now lives at the same path.
		await fs.rename(root, path.join(parent.path(), "ws-old"));
		await put(root, "a.txt", "replacement\n");
		const resumed = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		expect(await resumed.listSnapshotsAsync()).toEqual([]);
		expect(await resumed.findLatestRestorableTurn()).toBeUndefined();

		// History recorded from here on belongs to the new directory.
		const turn2 = required(await resumed.checkpoint({ label: "turn 2" }));
		const again = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		expect((await again.listSnapshotsAsync()).map(s => s.id)).toEqual([turn2.id]);
	});

	it("answers history queries only after queued captures finish", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		required(await manager.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "v2\n");

		const baseline = manager.capturePostTurnBaseline();
		const found = await manager.findLatestRestorableTurn();
		expect(found?.baseline).toBe(required(await baseline));

		const pending = manager.checkpointAsync({ label: "turn 2", entryId: "u2" });
		expect((await manager.listSnapshotsAsync()).map(s => s.label)).toEqual(["turn 1", "turn 2"]);
		expect(await manager.snapshotForEntryAsync("u2")).toBe(required(await pending));
	});

	it("keeps a partially restored turn undoable until a restore completes it", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, ".gitignore", "*.tmp\n");
		await put(root, "out", "a file\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		await fs.rm(path.join(root, "out"));
		await put(root, "out/gen/code.txt", "generated\n");
		await put(root, "out/cache.tmp", "ignored\n");
		required(await manager.capturePostTurnBaseline());

		const partial = await manager.restoreTo(turn1.id, { force: true });
		expect(partial.skipped).toEqual(["out"]);
		expect(partial.deleted).toEqual(["out/gen/code.txt"]);
		expect((await manager.findLatestRestorableTurn())?.checkpoint).toBe(turn1);

		await fs.rm(path.join(root, "out/cache.tmp"));
		expect((await manager.restoreTo(turn1.id)).restored).toEqual(["out"]);
		expect(await text(root, "out")).toBe("a file\n");
		expect(await manager.findLatestRestorableTurn()).toBeUndefined();
	});

	it("prunes ignored directories before applying the scan entry cap", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using crowded = TempDir.createSync("@omp-ws-snap-crowded-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, ".gitignore", "*.log\n");
		await put(root, "a.ts", "a\n");
		await put(root, "sub/b.ts", "b\n");
		await put(root, "sub/debug.log", "ignored\n");
		// Glob syntax in directory names, and a sibling a loose escape would also match.
		await put(root, "we[i]rd{1}/c.ts", "c\n");
		await put(root, "we[i]rdX1X/d.ts", "d\n");
		for (let i = 0; i < 30; i++) await put(root, `.venv/lib/m${i}.py`, "venv\n");
		for (let i = 0; i < 30; i++) await put(root, `sub/target/o${i}.o`, "build\n");

		const options = { workdir: root, sessionId: "s1", storeRoot: store.path(), maxScanEntries: 12 };
		const manager = new WorkspaceSnapshotManager(options);
		for (const label of ["turn 1", "turn 2"]) {
			const record = required(await manager.checkpoint({ label }));
			expect(Object.keys(record.files)).toEqual([
				".gitignore",
				"a.ts",
				"sub/b.ts",
				"we[i]rdX1X/d.ts",
				"we[i]rd{1}/c.ts",
			]);
			expect(record.dirs).toEqual(["sub", "we[i]rdX1X", "we[i]rd{1}"]);
		}

		for (let i = 0; i < 14; i++) await put(crowded.path(), `f${i}.ts`, "x\n");
		const tooMany = new WorkspaceSnapshotManager({ ...options, workdir: crowded.path() });
		expect(await tooMany.checkpoint({ label: "turn 1" })).toBeNull();
	});

	it("stores each distinct tree once as a content-addressed manifest and rejects records without manifestSha256", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		const turn2 = required(await manager.checkpoint({ label: "turn 2" }));
		expect(turn1.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(turn2.manifestSha256).toBe(turn1.manifestSha256);
		const storeDir = await onlyStoreDir(store.path());
		expect(await fs.readdir(path.join(storeDir, "manifests"))).toEqual([`${turn1.manifestSha256}.json`]);
		const persisted = await Bun.file(path.join(storeDir, "snapshots", `${turn2.id}.json`)).json();
		expect(persisted.files).toBeUndefined();
		expect(persisted.manifestSha256).toBe(turn1.manifestSha256);

		await put(root, "a.txt", "v2\n");
		const turn3 = required(await manager.checkpoint({ label: "turn 3" }));
		expect(turn3.manifestSha256).not.toBe(turn1.manifestSha256);
		expect(await fs.readdir(path.join(storeDir, "manifests"))).toHaveLength(2);

		const legacyId = "00000000000000aa";
		await Bun.write(
			path.join(storeDir, "snapshots", `${legacyId}.json`),
			JSON.stringify({
				id: legacyId,
				sessionId: "legacy",
				kind: "checkpoint",
				label: "legacy",
				createdAt: 1,
				files: { "a.txt": turn1.files["a.txt"] },
				excluded: [],
			}),
		);
		const fresh = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s3", storeRoot: store.path() });
		await expect(fresh.changedSince(legacyId)).rejects.toThrow(/Unknown workspace snapshot/);
		expect(await fresh.changedSince(turn1.id)).toEqual([{ path: "a.txt", status: "modified" }]);
	});

	it("plans a restore without touching the disk and reports paths it left in place", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });
		const turn1 = required(await manager.checkpoint({ label: "turn 1" }));
		await put(root, "a.txt", "v2\n");
		await put(root, "b.txt", "created\n");
		required(await manager.capturePostTurnBaseline());

		const plan = await manager.restoreTo(turn1.id, { dryRun: true });
		expect(plan).toEqual({ restored: ["a.txt"], deleted: ["b.txt"], unchanged: 0, skipped: [] });
		expect(formatWorkspaceRestorePlan(plan)).toBe("restore 1 file (a.txt), delete 1 created file (b.txt)");
		expect(await text(root, "a.txt")).toBe("v2\n");
		expect(await exists(root, "b.txt")).toBe(true);
		expect((await manager.findLatestRestorableTurn())?.checkpoint).toBe(turn1);

		await put(root, "a.txt", "user\n");
		expect(await conflictsOf(manager.restoreTo(turn1.id, { dryRun: true }))).toEqual(["a.txt"]);
		expect(await text(root, "a.txt")).toBe("user\n");

		const partial = { restored: ["a.txt"], deleted: [], unchanged: 0, skipped: ["x", "y", "z", "w"] };
		expect(summarizeWorkspaceRestore(partial)).toEqual({
			outcome: "partial",
			text: "restored 1 file, left 4 paths in place (x, y, z and 1 more)",
		});
		expect(describeWorkspaceUndo(partial)).toEqual({
			message: "Partially undid last turn (restored 1 file, left 4 paths in place (x, y, z and 1 more))",
			partial: true,
		});
		expect(summarizeWorkspaceRestore({ restored: [], deleted: [], unchanged: 3, skipped: [] }).outcome).toBe(
			"unchanged",
		);
		expect(describeWorkspaceUndo({ ...partial, skipped: [] })).toEqual({
			message: "Undid last turn (restored 1 file)",
			partial: false,
		});
	});

	it("gates mutations on background checkpoints and records them in call order", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "f.txt", "before\n");
		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s1", storeRoot: store.path() });

		await manager.waitForPendingCheckpoint();

		const first = manager.checkpointAsync({ label: "one" });
		const second = manager.checkpointAsync({ label: "two" });
		await manager.waitForPendingCheckpoint();
		// The tool mutation runs only once both snapshots hold the pre-mutation bytes.
		await put(root, "f.txt", "after\n");

		const [one, two] = [required(await first), required(await second)];
		expect(manager.listSnapshots()).toEqual([one, two]);
		expect(two.files["f.txt"]).toEqual(one.files["f.txt"]);
		expect(await manager.changedSince(two.id)).toEqual([{ path: "f.txt", status: "modified" }]);
		await manager.restoreTo(two.id, { force: true });
		expect(await text(root, "f.txt")).toBe("before\n");

		const aborted = new AbortController();
		aborted.abort();
		const pending = manager.checkpointAsync({ label: "three" });
		await expect(manager.waitForPendingCheckpoint(aborted.signal)).rejects.toThrow();
		required(await pending);

		manager.linkEntryId(two.id, "assistant-2");
		expect(manager.snapshotForEntry("assistant-2")).toBe(two);
	});

	it("refuses to snapshot the home directory, a directory holding it, or the filesystem root", async () => {
		using users = TempDir.createSync("@omp-ws-snap-users-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const home = path.join(users.path(), "me");
		await put(home, "notes.txt", "personal\n");
		vi.spyOn(os, "homedir").mockReturnValue(home);

		const atHome = new WorkspaceSnapshotManager({ workdir: home, sessionId: "s1", storeRoot: store.path() });
		expect(await atHome.checkpointAsync({ label: "turn 1" })).toBeNull();
		await atHome.waitForPendingCheckpoint();
		expect(await atHome.capturePostTurnBaseline()).toBeNull();
		expect(atHome.latestSnapshot()).toBeUndefined();
		await expect(atHome.changedSince("0000000000000000")).rejects.toThrow(/disabled/);

		for (const workdir of [users.path(), path.parse(home).root]) {
			const manager = new WorkspaceSnapshotManager({ workdir, sessionId: "s1", storeRoot: store.path() });
			expect(await manager.checkpoint({ label: "turn 1" })).toBeNull();
		}
		expect(await fs.readdir(store.path())).toEqual([]);

		// A project inside the home directory is an ordinary workspace.
		await put(home, "project/main.ts", "main\n");
		const project = new WorkspaceSnapshotManager({
			workdir: path.join(home, "project"),
			sessionId: "s1",
			storeRoot: store.path(),
		});
		expect(Object.keys(required(await project.checkpoint({ label: "turn 1" })).files)).toEqual(["main.ts"]);
	});

	it("binds approvedPlan confirmation to observed disk state and formats every affected path without truncation", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");

		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-plan", storeRoot: store.path() });
		const turn1 = required(await manager.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "agent\n");
		for (const name of ["gen1.ts", "gen2.ts", "gen3.ts", "gen4.ts", "notes.md"]) {
			await put(root, name, `${name}\n`);
		}
		await manager.capturePostTurnBaseline();

		// External edit to a.txt creates one conflict.
		await put(root, "a.txt", "human-v1\n");
		const plan = await manager.planRestore(turn1.id);
		expect(plan.conflicts).toEqual(["a.txt"]);
		expect(plan.deleted).toEqual(["gen1.ts", "gen2.ts", "gen3.ts", "gen4.ts", "notes.md"]);

		// Confirmation text lists EVERY file without truncating notes.md behind "and N more".
		const confirmation = formatWorkspaceRestoreConfirmation("Undo last turn", plan);
		for (const name of ["a.txt", "gen1.ts", "gen2.ts", "gen3.ts", "gen4.ts", "notes.md"]) {
			expect(confirmation).toContain(`  - ${name}`);
		}

		// While confirmation is open, a brand-new file appears on disk -> approvedPlan must reject instead of deleting it.
		await put(root, "late.md", "created while dialog open\n");
		expect(await conflictsOf(manager.restoreTo(turn1.id, { approvedPlan: plan }))).toEqual(["late.md"]);
		expect(await text(root, "late.md")).toBe("created while dialog open\n");
		expect(await text(root, "a.txt")).toBe("human-v1\n");
		await fs.unlink(path.join(root, "late.md"));

		// While confirmation is open, the conflicting file changes again -> approvedPlan rejects!
		await put(root, "a.txt", "human-v2\n");
		expect(await conflictsOf(manager.restoreTo(turn1.id, { approvedPlan: plan }))).toEqual(["a.txt"]);
		expect(await text(root, "a.txt")).toBe("human-v2\n");

		// Re-plan against current disk state and confirm -> succeeds and applies exact plan.
		const freshPlan = await manager.planRestore(turn1.id);
		const applied = await manager.restoreTo(turn1.id, { approvedPlan: freshPlan });
		expect(applied.restored).toEqual(["a.txt"]);
		expect(applied.deleted).toEqual(["gen1.ts", "gen2.ts", "gen3.ts", "gen4.ts", "notes.md"]);
		expect(await text(root, "a.txt")).toBe("v1\n");
	});

	it("rejects headerless session indexes as stale and turns malformed index entries into history gaps", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");

		const first = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-idx", storeRoot: store.path() });
		const turn1 = required(await first.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "a.txt", "v2\n");
		const base1 = required(await first.capturePostTurnBaseline());
		expect(changedPathsBetween(turn1, base1)).toEqual(["a.txt"]);

		const [storeName] = await fs.readdir(store.path());
		const sessionsDir = path.join(store.path(), storeName!, "sessions");
		const [idxName] = await fs.readdir(sessionsDir);
		const idxPath = path.join(sessionsDir, idxName!);
		const originalIdx = await Bun.file(idxPath).text();
		const [header, ...idLines] = originalIdx.trim().split("\n");

		// Trailing malformed line (e.g. truncated restore ID) must create a gap and prevent re-offering turn 1.
		await Bun.write(idxPath, `${header}\n${idLines.join("\n")}\ntruncated-corrupt-id\n`);
		const withMalformed = new WorkspaceSnapshotManager({
			workdir: root,
			sessionId: "s-idx",
			storeRoot: store.path(),
		});
		expect(await withMalformed.findLatestRestorableTurn()).toBeUndefined();

		// Headerless legacy index must be treated as stale (ignored on open and rewritten with identity on next capture).
		await Bun.write(idxPath, `${idLines.join("\n")}\n`);
		const headerless = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-idx", storeRoot: store.path() });
		expect(await headerless.listSnapshotsAsync()).toEqual([]);
		expect(await headerless.findLatestRestorableTurn()).toBeUndefined();
		await headerless.checkpoint({ label: "fresh turn", entryId: "u2" });
		const rewritten = (await Bun.file(idxPath).text()).split("\n");
		expect(rewritten[0]?.startsWith("{")).toBe(true);
	});

	it("disables snapshots gracefully without rejecting when the store directory is unreadable", async () => {
		if (!posixModes || process.getuid?.() === 0) return;
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "a.txt", "v1\n");

		const first = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-perm", storeRoot: store.path() });
		required(await first.checkpoint({ label: "turn 1", entryId: "u1" }));
		const [storeName] = await fs.readdir(store.path());
		const storeDir = path.join(store.path(), storeName!);
		await fs.chmod(storeDir, 0o000);
		try {
			const locked = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-perm", storeRoot: store.path() });
			expect(await locked.checkpoint({ label: "turn 2" })).toBeNull();
			expect(await locked.snapshotForEntryAsync("u1")).toBeUndefined();
			expect(await locked.findLatestRestorableTurn()).toBeUndefined();
		} finally {
			await fs.chmod(storeDir, 0o700);
		}
	});

	it("retires only the selected turn on a scoped undo, keeping later untouched turns restorable", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();

		const manager = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-scoped", storeRoot: store.path() });
		const turnA = required(await manager.checkpoint({ label: "turn A", entryId: "uA" }));
		await put(root, "a.txt", "from-a\n");
		const baseA = required(await manager.capturePostTurnBaseline());

		const turnB = required(await manager.checkpoint({ label: "turn B", entryId: "uB" }));
		await put(root, "b.txt", "from-b\n");
		await manager.capturePostTurnBaseline();

		// Scoped undo of Turn A removes only a.txt and retires only turnA (not turnB).
		const pathsA = new Set(changedPathsBetween(turnA, baseA));
		const undoneA = await manager.restoreTo(turnA.id, { paths: pathsA, baselineId: baseA.id });
		expect(undoneA.deleted).toEqual(["a.txt"]);
		expect(await exists(root, "a.txt")).toBe(false);
		expect(await text(root, "b.txt")).toBe("from-b\n");

		// Turn A is retired on branch A, while Turn B stays restorable on branch B (even after reload).
		expect(await manager.findLatestRestorableTurn(new Set(["uA"]))).toBeUndefined();
		expect((await manager.findLatestRestorableTurn(new Set(["uA", "uB"])))?.checkpoint.id).toBe(turnB.id);

		const reloaded = new WorkspaceSnapshotManager({ workdir: root, sessionId: "s-scoped", storeRoot: store.path() });
		expect(await reloaded.findLatestRestorableTurn(new Set(["uA"]))).toBeUndefined();
		expect((await reloaded.findLatestRestorableTurn(new Set(["uA", "uB"])))?.checkpoint.id).toBe(turnB.id);
	});

	it("rejects an approvedPlan when a planned deletion grows past maxFileBytes during confirmation and bounds oversized fingerprinting", async () => {
		using work = TempDir.createSync("@omp-ws-snap-work-");
		using store = TempDir.createSync("@omp-ws-snap-store-");
		const root = work.path();
		await put(root, "small.txt", "v1\n");

		const manager = new WorkspaceSnapshotManager({
			workdir: root,
			sessionId: "s-oversized",
			storeRoot: store.path(),
			maxFileBytes: 128,
		});
		const turn1 = required(await manager.checkpoint({ label: "turn 1", entryId: "u1" }));
		await put(root, "small.txt", "v2\n");
		await put(root, "gen.txt", "small generated\n");
		await manager.capturePostTurnBaseline();

		const plan = await manager.planRestore(turn1.id);
		expect(plan.deleted).toEqual(["gen.txt"]);
		expect(plan.restored).toEqual(["small.txt"]);

		// While dialog is open, gen.txt grows past maxFileBytes (128): rescan drops it from tracked candidates,
		// so approvedPlan MUST reject rather than silently leaving gen.txt behind and modifying small.txt!
		await put(root, "gen.txt", "x".repeat(256));
		expect(await conflictsOf(manager.restoreTo(turn1.id, { approvedPlan: plan }))).toEqual(["gen.txt"]);
		expect(await text(root, "small.txt")).toBe("v2\n");

		// Planning against an oversized replacement for small.txt fingerprints in bounded memory and tracks changes.
		await put(root, "small.txt", "y".repeat(512));
		const bigPlan = await manager.planRestore(turn1.id);
		expect(bigPlan.conflicts).toContain("small.txt");
		expect(bigPlan.observedStates["small.txt"]).toMatch(/^oversized:/);
	});

	it("sanitizes control characters, tabs, ANSI escapes, and newlines in formatted paths and bounds confirmation previews", () => {
		const spoof = "ok.txt\n  - spoof.txt";
		const crPath = "cr\rfile.txt";
		const tabPath = "tab\tfile.txt";
		const ansiPath = "\x1b[31mred.txt\x1b[0m";
		const plan: WorkspaceRestorePlan = {
			snapshotId: "snap1",
			restored: [spoof, crPath],
			deleted: [tabPath],
			unchanged: 0,
			skipped: [ansiPath],
			conflicts: [spoof, ansiPath],
			observedStates: {},
		};

		const summary = formatWorkspaceRestorePlan(plan);
		expect(summary).not.toContain("\n");
		expect(summary).not.toContain("\r");
		expect(summary).not.toContain("\t");
		expect(summary).not.toContain("\x1b");
		expect(summary).toContain("ok.txt\\n  - spoof.txt");
		expect(summary).toContain("cr\\rfile.txt");
		expect(summary).toContain("red.txt");

		const conflictError = new SnapshotConflictError([spoof, tabPath, ansiPath]);
		expect(conflictError.message).not.toContain("\n");
		expect(conflictError.message).not.toContain("\t");
		expect(conflictError.message).not.toContain("\x1b");
		expect(conflictError.message).toContain("ok.txt\\n  - spoof.txt");

		const confirmation = formatWorkspaceRestoreConfirmation("Undo\nspoof", plan);
		expect(confirmation).not.toContain("\r");
		expect(confirmation).not.toContain("\t");
		expect(confirmation).not.toContain("\x1b");
		const lines = confirmation.split("\n");
		expect(lines[0]).toStartWith("Undo\\nspoof:");
		expect(lines.some(line => line === "  - spoof.txt")).toBe(false);
		expect(lines.some(line => line === "  - ok.txt\\n  - spoof.txt")).toBe(true);

		const manyRestored = Array.from({ length: PREVIEW_LIMITS.COLLAPSED_ITEMS + 4 }, (_, i) => `file-${i}.ts`);
		const manyConflicts = Array.from({ length: PREVIEW_LIMITS.COLLAPSED_ITEMS + 2 }, (_, i) => `conflict-${i}.ts`);
		const largePlan: WorkspaceRestorePlan = {
			snapshotId: "snap2",
			restored: manyRestored,
			deleted: [],
			unchanged: 0,
			skipped: [],
			conflicts: manyConflicts,
			observedStates: {},
		};
		const bounded = formatWorkspaceRestoreConfirmation("Undo last turn", largePlan);
		expect(bounded).toContain(`Overwrite external edits (${manyConflicts.length}):`);
		expect(bounded).toContain("  ... (+2 more)");
		expect(bounded).toContain(`Restore (${manyRestored.length}):`);
		expect(bounded).toContain("  ... (+4 more)");
		expect(bounded).not.toContain(`file-${PREVIEW_LIMITS.COLLAPSED_ITEMS}.ts`);

		const unbounded = formatWorkspaceRestoreConfirmation("Undo last turn", largePlan, { maxPerSection: Infinity });
		expect(unbounded).not.toContain("... (+");
		expect(unbounded).toContain(`file-${manyRestored.length - 1}.ts`);
	});

	it("gcWorkspaceSnapshots sweeps orphaned sessions, unreferenced manifests/blobs, and empty workspace dirs while preserving live sessions", async () => {
		using work1 = TempDir.createSync("@omp-ws-snap-gc-w1-");
		using work2 = TempDir.createSync("@omp-ws-snap-gc-w2-");
		using store = TempDir.createSync("@omp-ws-snap-gc-store-");
		const root1 = work1.path();
		const root2 = work2.path();

		await put(root1, "shared.txt", "shared-bytes\n");
		await put(root1, "live-only.txt", "live-bytes\n");
		const liveMgr = new WorkspaceSnapshotManager({ workdir: root1, sessionId: "live-s", storeRoot: store.path() });
		const liveTurn = required(await liveMgr.checkpoint({ label: "live turn" }));

		await put(root1, "orphan-only.txt", "orphan-bytes\n");
		const orphanMgr = new WorkspaceSnapshotManager({
			workdir: root1,
			sessionId: "orphan-s",
			storeRoot: store.path(),
		});
		const orphanTurn = required(await orphanMgr.checkpoint({ label: "orphan turn" }));

		await put(root2, "gone.txt", "gone-workspace-bytes\n");
		const goneMgr = new WorkspaceSnapshotManager({ workdir: root2, sessionId: "gone-s", storeRoot: store.path() });
		required(await goneMgr.checkpoint({ label: "gone turn" }));

		const workspaceDirs = (await fs.readdir(store.path())).sort();
		expect(workspaceDirs).toHaveLength(2);

		// Add a stray unreferenced blob and manifest inside work1's store to verify mark-and-sweep.
		const w1StoreDir = (
			await Promise.all(
				workspaceDirs.map(async name => {
					const dir = path.join(store.path(), name);
					const recs = await fs.readdir(path.join(dir, "snapshots"));
					return recs.includes(`${liveTurn.id}.json`) ? dir : undefined;
				}),
			)
		).find(dir => dir !== undefined)!;
		const strayBlobHash = "a".repeat(64);
		const strayManifestHash = "b".repeat(64);
		await Bun.write(path.join(w1StoreDir, "blobs", strayBlobHash), "stray-blob");
		await Bun.write(
			path.join(w1StoreDir, "manifests", `${strayManifestHash}.json`),
			JSON.stringify({ files: {}, dirs: [] }),
		);

		const dryRun = await gcWorkspaceSnapshots({
			storeRoot: store.path(),
			liveSessionIds: new Set(["live-s"]),
			apply: false,
		});
		expect(dryRun.workspaces).toBe(2);
		expect(dryRun.wouldRemoveWorkspaces).toBe(1);
		expect(dryRun.removedWorkspaces).toBe(0);
		expect(dryRun.wouldDeleteIndexes).toBe(2);
		expect(dryRun.deletedIndexes).toBe(0);
		expect(dryRun.wouldDeleteRecords).toBe(2);
		expect(dryRun.deletedRecords).toBe(0);
		expect(dryRun.wouldDeleteManifests).toBe(3); // orphan-s + gone-s + stray manifest
		expect(dryRun.deletedManifests).toBe(0);
		expect(dryRun.wouldDeleteBlobs).toBe(3); // orphan-only.txt + gone.txt + stray blob
		expect(dryRun.deletedBlobs).toBe(0);
		expect(dryRun.bytes).toBeGreaterThan(0);
		expect(dryRun.errors).toEqual([]);
		// Dry-run leaves everything untouched.
		expect(await Bun.file(path.join(w1StoreDir, "snapshots", `${orphanTurn.id}.json`)).exists()).toBe(true);
		expect(await Bun.file(path.join(w1StoreDir, "blobs", strayBlobHash)).exists()).toBe(true);

		const applied = await gcWorkspaceSnapshots({
			storeRoot: store.path(),
			liveSessionIds: new Set(["live-s"]),
			apply: true,
		});
		expect(applied.wouldRemoveWorkspaces).toBe(1);
		expect(applied.removedWorkspaces).toBe(1);
		expect(applied.deletedIndexes).toBe(2);
		expect(applied.deletedRecords).toBe(2);
		expect(applied.deletedManifests).toBe(3);
		expect(applied.deletedBlobs).toBe(3);
		expect(applied.bytes).toBe(dryRun.bytes);
		expect(applied.errors).toEqual([]);

		// Empty second workspace directory was removed; live workspace remains intact.
		expect(await fs.readdir(store.path())).toEqual([path.basename(w1StoreDir)]);
		expect(await Bun.file(path.join(w1StoreDir, "snapshots", `${orphanTurn.id}.json`)).exists()).toBe(false);
		expect(await Bun.file(path.join(w1StoreDir, "blobs", strayBlobHash)).exists()).toBe(false);
		expect(await Bun.file(path.join(w1StoreDir, "manifests", `${strayManifestHash}.json`)).exists()).toBe(false);

		// Live session still restores cleanly from its preserved shared and live blobs.
		await put(root1, "shared.txt", "modified\n");
		await put(root1, "live-only.txt", "modified\n");
		const resumedLive = new WorkspaceSnapshotManager({
			workdir: root1,
			sessionId: "live-s",
			storeRoot: store.path(),
		});
		const restored = await resumedLive.restoreTo(liveTurn.id, { force: true });
		expect(restored.restored).toEqual(["live-only.txt", "shared.txt"]);
		expect(await text(root1, "shared.txt")).toBe("shared-bytes\n");
		expect(await text(root1, "live-only.txt")).toBe("live-bytes\n");
	});
});
