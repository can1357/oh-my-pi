import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	SessionFileReplacedError,
	SessionLockError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

it("excludes rewrites and raw appends while a different daemon connection owns the publish key", async () => {
	await using _daemon = await IsolatedDaemon.running();
	using dir = TempDir.createSync("omp-publish-lease-");
	const storage = new FileSessionStorage();
	const file = dir.join("session.jsonl");
	const params = { profile: getSessionsDir(), key: `publish:${file}` };
	storage.writeTextSync(file, "original\n");
	const writer = storage.openWriter(file);
	const peer = await daemonClient();
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	try {
		expect(() => writer.appendSync!("lost\n")).toThrow(SessionLockError);
		await expect(storage.writeTextAtomic(file, "overwritten\n")).rejects.toBeInstanceOf(SessionLockError);
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.readFileSync(file, "utf8")).toBe("original\n");
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
	const managed = storage.openWriter(file, { managed: true });
	try {
		expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(false);
		managed.appendSync!("next\n");
		expect(fs.readFileSync(file, "utf8")).toBe("original\nnext\n");
	} finally {
		await managed.close();
	}
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	await peer.call(SESSION_LEASES_KIND, "release", params);
	expect(fs.readdirSync(dir.path())).toEqual(["session.jsonl"]);
}, 15_000);

it.each(["existing", "missing"])(
	"rejects an async publish when a peer replaces the %s journal during staging",
	async journal => {
		using dir = TempDir.createSync("omp-async-identity-");
		const storage = new FileSessionStorage();
		const file = dir.join("session.jsonl");
		const other = dir.join("peer.jsonl");
		if (journal === "existing") await Bun.write(file, "ours\n");
		await Bun.write(other, "peer\n");
		const expectedIdentity = fs.statSync(file, { bigint: true, throwIfNoEntry: false }) ?? null;
		const pending = storage.writeTextAtomic(file, "replacement\n", {
			requireDirectory: true,
			expectedIdentity,
			expectedSize: expectedIdentity ? 5 : undefined,
		});
		// The stage has yielded, but the locked checks and rename cannot have run yet.
		fs.renameSync(other, file);
		await expect(pending).rejects.toBeInstanceOf(SessionFileReplacedError);
		expect(await Bun.file(file).text()).toBe("peer\n");
		expect(await fs.promises.readdir(dir.path())).toEqual(["session.jsonl"]);
	},
	15_000,
);

it.each(["sync", "async"])(
	"acknowledges a committed %s EPERM retry when ownership changes after publication",
	async mode => {
		using dir = TempDir.createSync("omp-committed-rename-");
		const file = dir.join("session.jsonl");
		const storage = new FileSessionStorage();
		fs.writeFileSync(file, "old");
		let refusedOnce = false;
		let committed = false;
		const rename = storage.renameSync.bind(storage);
		storage.renameSync = (from, to) => {
			if (!refusedOnce && from.endsWith(".tmp")) {
				refusedOnce = true;
				throw Object.assign(new Error("retry"), { code: "EPERM" });
			}
			rename(from, to);
			if (to === file) committed = true;
		};
		const options = { commitGuard: () => !committed };
		if (mode === "sync") storage.writeTextSync(file, "new", options);
		else await storage.writeTextAtomic(file, "new", options);
		expect(refusedOnce).toBe(true);
		expect(fs.readFileSync(file, "utf8")).toBe("new");
		expect(fs.readdirSync(dir.path())).toEqual(["session.jsonl"]);
	},
);

it("a refused synchronous rewrite does not recreate the missing directory", () => {
	using dir = TempDir.createSync("omp-dir-refused-");
	const missing = dir.join("gone");
	const storage = new FileSessionStorage();
	expect(() =>
		storage.writeTextSync(path.join(missing, "session.jsonl"), "refused", { commitGuard: () => false }),
	).toThrow(SessionFileReplacedError);
	expect(fs.existsSync(missing)).toBe(false);
});

it("discards the staged file when the post-staging commit guard throws", async () => {
	using dir = TempDir.createSync("omp-guard-throw-");
	const storage = new FileSessionStorage();
	const file = dir.join("session.jsonl");
	await expect(
		storage.writeTextAtomic(file, "body\n", {
			commitGuard: () => {
				if (fs.readdirSync(dir.path()).some(name => name.endsWith(".tmp"))) throw new Error("enrollment refused");
				return true;
			},
		}),
	).rejects.toThrow("enrollment refused");
	expect(fs.readdirSync(dir.path())).toEqual([]);
}, 15_000);

function failFirstRename(file: string) {
	const storage = new FileSessionStorage();
	const rename = storage.renameSync.bind(storage);
	let refused = false;
	storage.renameSync = (from, to) => {
		if (!refused && from.endsWith(".tmp") && to === file) {
			refused = true;
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		}
		rename(from, to);
	};
	return storage;
}

it.each(["absent", "recreated"])(
	"restores the EPERM backup only into an absent path after a guard throws (%s)",
	async state => {
		using dir = TempDir.createSync("omp-eperm-guard-");
		const file = dir.join("session.jsonl");
		fs.writeFileSync(file, "original\n");
		const storage = failFirstRename(file);
		let moved = false;
		await expect(
			storage.writeTextAtomic(file, "replacement\n", {
				commitGuard: () => {
					if (moved || !fs.readdirSync(dir.path()).some(name => name.endsWith(".bak"))) return true;
					moved = true;
					if (state === "recreated") fs.writeFileSync(file, "peer\n", { flag: "wx" });
					throw new Error("enrollment refused");
				},
			}),
		).rejects.toThrow("enrollment refused");
		expect(moved).toBe(true);
		const names = fs.readdirSync(dir.path());
		if (state === "absent") {
			expect(fs.readFileSync(file, "utf8")).toBe("original\n");
			expect(names).toEqual(["session.jsonl"]);
		} else {
			expect(fs.readFileSync(file, "utf8")).toBe("peer\n");
			expect(names).toContain("session.jsonl");
			expect(names.some(name => name.endsWith(".bak"))).toBe(true);
		}
	},
	15_000,
);

it("refuses a synchronous publish whose guard is lost during the EPERM fallback", async () => {
	using dir = TempDir.createSync("omp-sync-eperm-guard-");
	const file = dir.join("session.jsonl");
	fs.writeFileSync(file, "original\n");
	const storage = failFirstRename(file);
	expect(() => storage.writeTextSync(file, "replacement\n", { commitGuard: () => fs.existsSync(file) })).toThrow(
		SessionFileReplacedError,
	);
	expect(fs.existsSync(file)).toBe(false);
	const names = fs.readdirSync(dir.path());
	expect(names).toHaveLength(1);
	expect(names[0]?.endsWith(".bak")).toBe(true);
	expect(fs.readFileSync(path.join(dir.path(), names[0] as string), "utf8")).toBe("original\n");
}, 15_000);

for (const journal of ["existing", "missing"]) {
	for (const mode of ["sync", "async"]) {
		it(`${mode} EPERM retry refuses a newly occupied path (${journal} journal)`, async () => {
			using dir = TempDir.createSync("omp-eperm-peer-");
			const file = dir.join("session.jsonl");
			const storage = failFirstRename(file);
			if (journal === "existing") fs.writeFileSync(file, "original\n");
			let vacated = false;
			const rename = storage.renameSync.bind(storage);
			storage.renameSync = (from, to) => {
				try {
					rename(from, to);
				} finally {
					if (from === file) vacated = true;
				}
			};
			const options = {
				commitGuard: () => {
					if (vacated && !fs.existsSync(file)) fs.writeFileSync(file, "peer\n", { flag: "wx" });
					return true;
				},
			};
			if (mode === "sync") {
				expect(() => storage.writeTextSync(file, "replacement\n", options)).toThrow(SessionFileReplacedError);
			} else {
				await expect(storage.writeTextAtomic(file, "replacement\n", options)).rejects.toBeInstanceOf(
					SessionFileReplacedError,
				);
			}
			expect(fs.readFileSync(file, "utf8")).toBe("peer\n");
			expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".tmp"))).toEqual([]);
			if (journal === "existing") {
				const backup = fs.readdirSync(dir.path()).find(name => name.endsWith(".bak"));
				expect(fs.readFileSync(dir.join(backup!), "utf8")).toBe("original\n");
			}
		}, 15_000);

		it(`${mode} EPERM publish honors a one-time guard refusal (${journal} journal)`, async () => {
			using dir = TempDir.createSync("omp-eperm-refusal-");
			const file = dir.join("session.jsonl");
			const storage = new FileSessionStorage();
			if (journal === "existing") fs.writeFileSync(file, "original\n");

			let refuseNext = false;
			const renameSync = storage.renameSync.bind(storage);
			storage.renameSync = () => {
				storage.renameSync = renameSync;
				refuseNext = true;
				throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
			};
			const commitGuard = () => {
				if (!refuseNext) return true;
				refuseNext = false;
				fs.writeFileSync(file, "peer\n", { flag: "wx" });
				return false;
			};

			if (mode === "sync") {
				expect(() => storage.writeTextSync(file, "replacement\n", { commitGuard })).toThrow(
					SessionFileReplacedError,
				);
			} else {
				await storage.writeTextAtomic(file, "replacement\n", { commitGuard });
			}
			expect(fs.readFileSync(file, "utf8")).toBe("peer\n");
			const leftovers = fs.readdirSync(dir.path()).filter(name => name !== "session.jsonl");
			if (journal === "existing") {
				expect(leftovers).toHaveLength(1);
				expect(leftovers[0]).toEndWith(".bak");
				expect(fs.readFileSync(dir.join(leftovers[0]), "utf8")).toBe("original\n");
			} else {
				expect(leftovers).toEqual([]);
			}
		}, 15_000);
	}
}

it("keeps a peer journal recreated after move-aside when the fallback replace fails", async () => {
	using dir = TempDir.createSync("omp-eperm-rollback-");
	const file = dir.join("session.jsonl");
	const eperm = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
	class RollbackStorage extends FileSessionStorage {
		armed = false;
		tempAttempts = 0;

		override renameSync(from: string, to: string): void {
			if (this.armed && from.endsWith(".tmp") && to === file) {
				this.tempAttempts++;
				if (this.tempAttempts === 1) throw eperm;
				fs.writeFileSync(file, "peer\n");
				throw new Error("replace failed");
			}
			super.renameSync(from, to);
		}
	}
	const storage = new RollbackStorage();
	storage.writeTextSync(file, "original\n");
	storage.armed = true;
	await expect(storage.writeTextAtomic(file, "replacement\n")).rejects.toThrow("replace failed");
	expect(fs.readFileSync(file, "utf8")).toBe("peer\n");
	expect(fs.readdirSync(dir.path()).some(name => name.endsWith(".bak"))).toBe(true);
}, 15_000);
