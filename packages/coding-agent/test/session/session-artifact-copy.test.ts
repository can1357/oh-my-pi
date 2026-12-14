import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { writeJsonl } from "../helpers/session-dirs-3";
import { SYMLINKS_USABLE } from "../helpers/symlink-support";

const spill = path.join("local", "1.log");

class ContendedStorage extends FileSessionStorage {
	contested?: string;

	override claimSession(...args: Parameters<FileSessionStorage["claimSession"]>) {
		return args[0] === this.contested ? null : super.claimSession(...args);
	}

	override hasSessionClaim(sessionId: string): boolean {
		return sessionId !== this.contested && super.hasSessionClaim(sessionId);
	}
}

async function openContested(dir: TempDir, link?: string) {
	const storage = new ContendedStorage();
	const id = Bun.randomUUIDv7();
	storage.contested = id;
	const source = await writeJsonl(dir.join("source.jsonl"), [
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-10-15T00:00:00Z", cwd: dir.path() },
	]);
	await Bun.write(dir.join("source", spill), "original output");
	if (link) await fs.promises.symlink(source, link, "file");
	const manager = await SessionManager.open(link ?? source, dir.path(), storage, { suppressBreadcrumb: true });
	return { manager, storage, id };
}

function continuationRoot(manager: SessionManager, previousId: string): string {
	expect(manager.getHeader()?.continuationOf).toBe(previousId);
	const root = manager.getArtifactsDir();
	if (!root) throw new Error("Missing continuation artifact directory");
	return root;
}

async function withBlockedContinuation(
	dir: TempDir,
	run: (manager: SessionManager, root: string, release: () => void, storage: ContendedStorage) => Promise<void>,
) {
	const source = path.join(await fs.promises.realpath(dir.path()), "source");
	const { manager, storage, id } = await openContested(dir);
	const release = Promise.withResolvers<void>();
	const cp = fs.promises.cp.bind(fs.promises);
	let firstCopy: Promise<void> | undefined;
	const copy = spyOn(fs.promises, "cp").mockImplementation((from, to, options) => {
		if (from !== source || firstCopy) return cp(from, to, options);
		firstCopy = release.promise.then(() => cp(from, to, options));
		return firstCopy;
	});
	try {
		await manager.rewriteEntries();
		const root = continuationRoot(manager, id);
		await waitFor(() => firstCopy !== undefined, "first artifact copy", 2_000);
		await run(manager, root, release.resolve, storage);
	} finally {
		release.resolve();
		copy.mockRestore();
		await Promise.all([firstCopy, manager.close()]);
	}
}

async function expectPending<T>(operation: Promise<T>) {
	const pending = new Error("Still waiting for the blocked artifact copy");
	await expect(withTimeout(operation, 250, pending)).rejects.toBe(pending);
}

describe("continuation artifacts", () => {
	it("publishes a normal append without blocking on a recursive copy and makes spills available at flush", async () => {
		using dir = TempDir.createSync("omp-artifacts-append-");
		const { manager, id } = await openContested(dir);
		const copy = spyOn(fs, "cpSync");
		try {
			manager.appendMessage({ role: "user", content: "continue here", timestamp: 1 });
			const root = continuationRoot(manager, id);
			expect(copy).not.toHaveBeenCalled();
			await manager.flush();
			expect(await Bun.file(path.join(root, spill)).text()).toBe("original output");
		} finally {
			copy.mockRestore();
			await manager.close();
		}
	});

	it("drains spills at flushSync even when the exit append already published the continuation", async () => {
		using dir = TempDir.createSync("omp-artifacts-exit-");
		const { manager, id } = await openContested(dir);
		try {
			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			const root = continuationRoot(manager, id);
			expect(fs.readFileSync(`${root}.jsonl`, "utf8")).toContain(SESSION_EXIT_CUSTOM_TYPE);
			manager.flushSync();
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
		} finally {
			await manager.close();
		}
	});

	it("carries both generations of artifacts through a second move while the first copy is blocked", async () => {
		using dir = TempDir.createSync("omp-artifacts-chain-");
		await withBlockedContinuation(dir, async (manager, middle, release, storage) => {
			await fs.promises.writeFile(path.join(middle, "plan.md"), "written in the middle session");
			const middleId = manager.getSessionId();
			storage.contested = middleId;
			manager.appendMessage({ role: "user", content: "move again", timestamp: 2 });
			const final = continuationRoot(manager, middleId);
			const flushing = manager.flush();
			await expectPending(flushing);
			release();
			await flushing;
			expect(await Bun.file(path.join(final, "plan.md")).text()).toBe("written in the middle session");
			expect(await Bun.file(path.join(final, spill)).text()).toBe("original output");
		});
	});

	it("moveTo waits for inherited artifacts instead of recreating the vacated directory", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-move-");
		await withBlockedContinuation(dir, async (manager, root, release, storage) => {
			const target = dir.join("moved", "sessions");
			const moving = manager.moveTo(dir.join("moved"), target);
			await expectPending(moving);
			release();
			await moving;

			const moved = path.join(target, path.basename(root));
			expect(manager.getArtifactsDir()).toBe(moved);
			expect(await Bun.file(path.join(moved, spill)).text()).toBe("original output");
			await manager.flush();
			expect(await storage.exists(root)).toBe(false);
		});
	}, 30_000);

	it("dropSession waits for inherited artifacts so the copy cannot recreate the deleted directory", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-drop-");
		await withBlockedContinuation(dir, async (manager, root, release, storage) => {
			const journal = manager.getSessionFile();
			if (!journal) throw new Error("Missing continuation journal");
			const dropping = manager.dropSession(journal);
			await expectPending(dropping);
			release();
			await dropping;
			await manager.flush();

			expect(await storage.exists(journal)).toBe(false);
			expect(await storage.exists(root)).toBe(false);
			expect(await Bun.file(dir.join("source", spill)).text()).toBe("original output");
		});
	}, 30_000);

	it("copies artifacts when hard links are unsupported", async () => {
		using dir = TempDir.createSync("omp-artifacts-nolink-");
		const source = dir.join("source.jsonl");
		const dest = dir.join("dest.jsonl");
		await Bun.write(dir.join("source", "keep.log"), "existing");
		await Bun.write(dir.join("source", "new.log"), "fresh");
		await Bun.write(dir.join("dest", "keep.log"), "original");
		const spy = spyOn(fs, "linkSync").mockImplementation(() => {
			const error = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
			error.code = "EPERM";
			throw error;
		});
		try {
			await copySessionArtifacts(source, dest);
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(dir.join("dest", "keep.log")).text()).toBe("original");
		expect(await Bun.file(dir.join("dest", "new.log")).text()).toBe("fresh");
	}, 30_000);

	it("does not let a superseded async copy recreate a draft consumed after flushSync", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-supersede-");
		await Bun.write(dir.join("source", "draft.txt"), "unsent message");
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const flushing = manager.flush();
			manager.flushSync();
			expect(await manager.consumeDraft()).toBe("unsent message");
			release();
			await flushing;
			expect(await Bun.file(path.join(root, "draft.txt")).exists()).toBe(false);
			expect(await manager.consumeDraft()).toBeNull();
		});
	}, 30_000);

	it("consumeDraft waits for the inherited draft and removes it after one read", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-draft-");
		await Bun.write(dir.join("source", "draft.txt"), "unsent message");
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const reading = manager.consumeDraft();
			await expectPending(reading);
			release();
			expect(await reading).toBe("unsent message");
			expect(await Bun.file(path.join(root, "draft.txt")).exists()).toBe(false);
			expect(await manager.consumeDraft()).toBeNull();
			expect(await Bun.file(dir.join("source", "draft.txt")).text()).toBe("unsent message");
		});
	}, 30_000);
});

describe("session artifact copy paths", () => {
	it("leaves the existing spill untouched when the source and destination resolve to the same directory", async () => {
		using dir = TempDir.createSync("omp-artifacts-same-");
		const file = dir.join("source", spill);
		await Bun.write(file, "keep this spill");
		const before = await fs.promises.stat(file, { bigint: true });
		await copySessionArtifacts(dir.join("source.jsonl"), `${dir.path()}/./source.jsonl`);
		const after = await fs.promises.stat(file, { bigint: true });
		expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
		expect(await Bun.file(file).text()).toBe("keep this spill");
	});

	it("lets a writer use the destination directory as soon as copying starts, including during exit", async () => {
		using dir = TempDir.createSync("omp-artifacts-merge-");
		const { manager, id } = await openContested(dir);
		const cp = fs.promises.cp.bind(fs.promises);
		const cpSync = fs.cpSync;
		const asyncCopy = spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
			if (typeof to === "string" && to.startsWith(dir.join("copy"))) {
				await fs.promises.writeFile(dir.join("copy", "plan.md"), "new plan");
			}
			return cp(from, to, options);
		});
		const syncCopy = spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
			if (typeof to === "string" && path.dirname(to) === dir.path()) {
				fs.mkdirSync(to, { recursive: true });
				fs.writeFileSync(path.join(to, "plan.md"), "exit plan");
			}
			cpSync(from, to, options);
		});
		try {
			await Bun.write(dir.join("source", "plan.md"), "superseded plan");
			await copySessionArtifacts(dir.join("source.jsonl"), dir.join("copy.jsonl"));
			expect(await Bun.file(dir.join("copy", "plan.md")).text()).toBe("new plan");
			expect(await Bun.file(dir.join("copy", spill)).text()).toBe("original output");

			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			manager.flushSync();
			const root = continuationRoot(manager, id);
			expect(fs.readFileSync(path.join(root, "plan.md"), "utf8")).toBe("exit plan");
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
		} finally {
			syncCopy.mockRestore();
			asyncCopy.mockRestore();
			await manager.close();
		}
	});

	it.skipIf(!SYMLINKS_USABLE)("copies from the real journal, not its link, on both async and exit paths", async () => {
		using dir = TempDir.createSync("omp-artifacts-link-");
		const link = dir.join("alias.jsonl");
		const { manager, id } = await openContested(dir, link);
		try {
			await Bun.write(dir.join("alias", spill), "wrong output");
			await copySessionArtifacts(link, dir.join("copy.jsonl"));
			expect(await Bun.file(dir.join("copy", spill)).text()).toBe("original output");

			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			manager.flushSync();
			const root = continuationRoot(manager, id);
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
		} finally {
			await manager.close();
		}
	});
});
