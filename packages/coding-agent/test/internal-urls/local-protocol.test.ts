import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	InternalUrlRouter,
	LocalProtocolHandler,
	resolveLocalRoot,
	listLocalFiles,
	resolveLocalUrlToPath,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { sessionLocalProtocolOptions } from "@oh-my-pi/pi-coding-agent/internal-urls/context";
import {
	resolveCanonicalMissingPath,
	UrlContainmentError,
} from "@oh-my-pi/pi-coding-agent/internal-urls/filesystem-resource";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import * as evalBackend from "../../src/eval/backend";
import { resolveEvalUrlRoots } from "../../src/eval/backend";
import { resetVmContext } from "../../src/eval/js/context-manager";
import jsBackend, { namespaceSessionId as namespaceJsSessionId } from "../../src/eval/js/index";
import { createHelpers } from "../../src/eval/js/shared/helpers";
import { disposeKernelSessionsByOwner } from "../../src/eval/py/executor";
import pyBackend from "../../src/eval/py/index";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { toolSession } from "../helpers/ucodingagen7";

describe("LocalProtocolHandler", () => {
	let tmp: TempDir;
	let router: InternalUrlRouter;

	function reset() {
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
	}

	beforeEach(() => {
		reset();
		tmp = TempDir.createSync("local-protocol-");
		router = InternalUrlRouter.instance();
	});

	afterEach(async () => {
		reset();
		await tmp.remove();
	});

	const options = (dir = tmp.path()) => ({ getArtifactsDir: () => dir, getSessionId: () => "test-session" });
	const context = (dir?: string) => ({ localProtocolOptions: options(dir) });

	it("lists the root and reads a nested file through the session override", async () => {
		await Bun.write(tmp.join("local", "subtasks", "trace.txt"), "trace");
		LocalProtocolHandler.setOverride(options());
		const listing = await router.resolve("local://");
		expect(listing.contentType).toBe("text/markdown");
		expect(listing.content).toContain("subtasks/trace.txt");
		const file = await router.resolve("local://subtasks/trace.txt");
		expect(file).toMatchObject({ content: "trace", contentType: "text/plain" });
	});

	it("locates files and the root directory, and nothing for missing entries", async () => {
		const localFile = tmp.join("local", "report.json");
		await Bun.write(localFile, '{"report":true}');
		expect(await router.locate("local://report.json", context())).toBe(await fs.realpath(localFile));
		expect(await router.locate("local://", context())).toBe(await fs.realpath(path.dirname(localFile)));
		expect(await router.locate("local://missing.json", context())).toBeNull();
	});

	it("blocks plain and encoded path traversal", async () => {
		for (const segment of ["..", "%2E%2E"]) {
			await expect(router.resolve(`local://${segment}/secret.txt`, context())).rejects.toThrow(
				"Path traversal (..) is not allowed in local:// URLs",
			);
		}
	});

	it("uses session id fallback root when artifacts dir is unavailable", async () => {
		const root = resolveLocalRoot({ getSessionId: () => "session-fallback", getArtifactsDir: () => null });
		expect(root).toContain(path.join("omp-local", "session-fallback"));
		expect(resolveLocalUrlToPath("local://memo.txt", { getSessionId: () => "session-fallback" })).toBe(
			path.join(root, "memo.txt"),
		);
	});

	it("keeps the fallback root inside its own session dir under omp-local", () => {
		for (const sessionId of ["..", "."]) {
			const getSessionId = () => sessionId;
			expect(resolveLocalRoot({ getSessionId, getArtifactsDir: () => null })).toBe(
				path.join(os.tmpdir(), "omp-local", "session"),
			);
		}
	});

	it("uses a stable short temp root for long Windows artifact paths", async () => {
		const longArtifactsDir = path.join(os.tmpdir(), "a".repeat(220), "artifacts");
		const expectedRoot = path.join(os.tmpdir(), "omp-local", "session_long");
		const options = {
			getArtifactsDir: () => longArtifactsDir,
			getSessionId: () => "session:long",
		};
		const root = resolveLocalRoot(options, "win32");
		const resolved = resolveLocalUrlToPath("local://memo.txt", options, "win32");

		expect(root).toBe(expectedRoot);
		expect(resolved).toBe(path.join(expectedRoot, "memo.txt"));

		// The short root must survive moves of the artifact directory so
		// `local://PLAN.md` and handoff files written pre-move stay reachable
		// after `SessionManager.moveTo()` updates `getArtifactsDir()`.
		const movedOptions = {
			getArtifactsDir: () => path.join(os.tmpdir(), "b".repeat(220), "artifacts"),
			getSessionId: () => "session:long",
		};
		expect(resolveLocalRoot(movedOptions, "win32")).toBe(expectedRoot);
	});

	it("refuses reads and writes through escaping symlinks but permits missing safe paths", async () => {
		if (process.platform === "win32") return;
		const root = tmp.join("local");
		const outside = tmp.join("outside");
		await fs.mkdir(root);
		await Bun.write(path.join(outside, "secret.txt"), "secret");
		await fs.symlink(outside, path.join(root, "link"));
		await fs.symlink(path.join(outside, "victim.txt"), path.join(root, "dangling"));
		await expect(router.resolve("local://link/secret.txt", context())).rejects.toThrow(
			"local:// URL escapes local root",
		);
		await expect(router.locate("local://link/newdir/f", context(), { create: true })).rejects.toThrow(
			"local:// URL escapes local root",
		);
		await expect(router.locate("local://dangling", context(), { create: true })).rejects.toThrow(
			"local:// URL goes through a dangling symlink",
		);
		expect(await router.locate("local://fresh/dir/f", context(), { create: true })).toBe(
			path.join(root, "fresh", "dir", "f"),
		);
	});

	it("names the URL, never the host path, when a write target cannot be created", async () => {
		if (process.platform === "win32") return;

		const tempDir = tmp.path();
		const localRoot = path.join(tempDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await fs.symlink(path.join(localRoot, "loopB"), path.join(localRoot, "loopA"));
		await fs.symlink(path.join(localRoot, "loopA"), path.join(localRoot, "loopB"));
		await Bun.write(path.join(localRoot, "file.txt"), "x");
		const failure = async (url: string) => {
			const error = await router.locate(url, context(), { create: true }).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(Error);
			return error instanceof Error ? error.message : "";
		};

		const loop = await failure("local://loopA/x.md");
		expect(loop).toBe("local:// URL goes through a symlink loop: local://loopA/x.md");
		const notDir = await failure("local://file.txt/x.md");
		expect(notDir).toBe("local:// URL goes through a file, not a directory: local://file.txt/x.md");
	});

	it("refuses write targets under a local root that is a dangling symlink", async () => {
		if (process.platform === "win32") return;

		const tempDir = tmp.path();
		await fs.symlink(path.join(tempDir, "gone"), path.join(tempDir, "local"));

		await expect(router.locate("local://x.md", context(), { create: true })).rejects.toThrow(
			"local:// URL goes through a dangling symlink: local://x.md",
		);
		expect(await router.locate("local://x.md", context())).toBeNull();
		// A merely missing root is created by the write.
		const missing = { localProtocolOptions: { getArtifactsDir: () => path.join(tempDir, "fresh") } };
		expect(await router.locate("local://x.md", missing, { create: true })).toBe(
			path.join(tempDir, "fresh", "local", "x.md"),
		);
	});

	it("uses the caller’s local root for both hits and misses, never the installed override (#1608)", async () => {
		const stale = tmp.join("override");
		const caller = tmp.join("caller");
		const plan = path.join(caller, "local", "PLAN.md");
		await Bun.write(path.join(stale, "local", "PLAN.md"), "# wrong session");
		LocalProtocolHandler.setOverride(options(stale));
		await Bun.write(plan, "# caller session");
		const resource = await router.resolve("local://PLAN.md", context(caller));
		expect(resource).toMatchObject({ content: "# caller session", sourcePath: await fs.realpath(plan) });
		await fs.rm(plan);
		await expect(router.resolve("local://PLAN.md", context(caller))).rejects.toThrow(
			"Local file not found: local://PLAN.md",
		);
	});

	it("listLocalFiles returns nested files newest first and [] for a missing root", async () => {
		const tempDir = tmp.path();
		const options = { getArtifactsDir: () => tempDir, getSessionId: () => "s" };
		expect(await listLocalFiles(options)).toEqual([]);

		const root = path.join(tempDir, "local");
		const base = Date.now() / 1000 - 60;
		for (const [name, offset] of [
			["old.md", 0],
			["sub/new.md", 2],
			["mid.md", 1],
		] as const) {
			const filePath = path.join(root, name);
			await Bun.write(filePath, name);
			await fs.utimes(filePath, base + offset, base + offset);
		}

		const files = await listLocalFiles(options);
		expect(files.map(file => file.url)).toEqual(["local://sub/new.md", "local://mid.md", "local://old.md"]);
		expect(files[0]?.path).toBe(path.join(root, "sub", "new.md"));
	});

	/** `linkBase` symlinks to `realBase`, standing in for a temp prefix such as macOS `/var` → `/private/var`. */
	async function makeSymlinkedParent() {
		const realBase = tmp.join("real-base");
		const linkBase = tmp.join("link-base");
		await fs.mkdir(realBase);
		await fs.symlink(realBase, linkBase);
		return { realBase, linkBase, canonicalBase: await fs.realpath(realBase) };
	}

	it("canonicalizes a missing root behind a symlinked parent to its real location", async () => {
		if (process.platform === "win32") return;
		const { linkBase, canonicalBase } = await makeSymlinkedParent();

		const missingRoot = path.join(linkBase, "session", "local");
		expect(await resolveCanonicalMissingPath(missingRoot, "local", "local://x.md")).toBe(
			path.join(canonicalBase, "session", "local"),
		);
	});

	it("keeps a write under a missing root valid when another writer creates the root mid-check behind a symlinked parent", async () => {
		if (process.platform === "win32") return;
		const { linkBase, canonicalBase } = await makeSymlinkedParent();
		const artifactsDir = path.join(linkBase, "session");
		const localRoot = path.join(artifactsDir, "local");
		const target = path.join(localRoot, "notes", "x.md");

		// The root appears right after `locate` found it missing, as when two writers start a session together.
		const enoent = await fs.realpath(localRoot).then(
			() => {
				throw new Error("expected missing localRoot");
			},
			(error: unknown) => error,
		);
		let created = false;
		const realpath = spyOn(fs, "realpath").mockImplementationOnce(async () => {
			created = true;
			await fs.mkdir(localRoot, { recursive: true });
			throw enoent;
		});
		const located = await router
			.locate("local://notes/x.md", context(artifactsDir), { create: true })
			.finally(() => realpath.mockRestore());

		expect(created).toBe(true);
		expect(located).toBe(target);
		await Bun.write(target, "written");
		expect(await Bun.file(path.join(canonicalBase, "session", "local", "notes", "x.md")).text()).toBe("written");
	});

	it("fails closed on a dangling symlink, a symlink loop, or a file ancestor behind a symlinked parent", async () => {
		if (process.platform === "win32") return;
		const { realBase, linkBase } = await makeSymlinkedParent();
		await fs.symlink(path.join(realBase, "gone"), path.join(realBase, "dangling"));
		await fs.symlink(path.join(realBase, "loopB"), path.join(realBase, "loopA"));
		await fs.symlink(path.join(realBase, "loopA"), path.join(realBase, "loopB"));
		await Bun.write(path.join(realBase, "file.txt"), "x");
		const failure = async (name: string): Promise<Error> => {
			const error = await resolveCanonicalMissingPath(
				path.join(linkBase, name, "x.md"),
				"local",
				`local://${name}/x.md`,
			).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			if (!(error instanceof Error)) throw new Error(`expected ${name} to fail closed`);
			return error;
		};

		const dangling = await failure("dangling");
		expect(dangling).toBeInstanceOf(UrlContainmentError);
		expect(dangling.message).toBe("local:// URL goes through a dangling symlink: local://dangling/x.md");
		const loop = await failure("loopA");
		expect(loop).toBeInstanceOf(UrlContainmentError);
		expect(loop.message).toBe("local:// URL goes through a symlink loop: local://loopA/x.md");
		const notDir = await failure("file.txt");
		expect(notDir).not.toBeInstanceOf(UrlContainmentError);
		expect(notDir.message).toBe("local:// URL goes through a file, not a directory: local://file.txt/x.md");

		// A session root under the dangling link is refused by `locate` before anything is created.
		await expect(
			router.locate("local://x.md", context(path.join(linkBase, "dangling")), { create: true }),
		).rejects.toThrow("local:// URL goes through a dangling symlink: local://x.md");
	});

	it("waits for a branched session's background artifact copy before resolving, locating, listing, and completing", async () => {
		const manager = SessionManager.create(tmp.path(), path.join(tmp.path(), "sessions"));
		const leafId = manager.appendMessage({ role: "user", content: "turn before branch", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const spillId = await manager.saveArtifact("spill body after branch");
		if (!spillId) throw new Error("expected persisted spill");
		const sourceArtifactsDir = manager.getArtifactsDir();
		if (!sourceArtifactsDir) throw new Error("expected persisted artifacts dir");
		await Bun.write(path.join(sourceArtifactsDir, "local", "owner-only.log"), "kept local note");

		const copyGate = Promise.withResolvers<void>();
		const copyStarted = Promise.withResolvers<void>();
		const inFlightCp: Promise<void>[] = [];
		let firstCopy = true;
		const realCp = nodeFs.promises.cp.bind(nodeFs.promises);
		const cpSpy = spyOn(nodeFs.promises, "cp").mockImplementation((src, dest, opts) => {
			const run = (async () => {
				if (firstCopy) {
					firstCopy = false;
					copyStarted.resolve();
					await copyGate.promise;
				}
				await realCp(src, dest, opts);
			})();
			inFlightCp.push(
				run.then(
					() => undefined,
					() => undefined,
				),
			);
			return run;
		});

		try {
			const branchFile = manager.createBranchedSession(leafId, { copyArtifacts: true });
			if (!branchFile) throw new Error("branch was not persisted");
			await copyStarted.promise;
			const opts = sessionLocalProtocolOptions(manager);
			expect(opts.getArtifactsDir?.()).toBe(branchFile.slice(0, -".jsonl".length));
			const ctx = { localProtocolOptions: opts };
			const handler = new LocalProtocolHandler();

			let settled = 0;
			const tasks: Promise<string>[] = [
				router.resolve("local://owner-only.log", ctx).then(resource => String(resource.content)),
				router.resolve(`local://${spillId}.log`, ctx).then(resource => String(resource.content)),
				router
					.locate("local://owner-only.log", ctx)
					.then(async located => (located ? Bun.file(located).text() : "<null>")),
				listLocalFiles(opts).then(entries =>
					entries
						.map(entry => entry.name)
						.sort()
						.join(","),
				),
				handler.complete(undefined, ctx).then(items =>
					items
						.map(item => item.value)
						.sort()
						.join(","),
				),
			];
			const tracked = tasks.map(task =>
				task.then(
					value => {
						settled++;
						return value;
					},
					(error: unknown) => `ERROR: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect(settled).toBe(0);

			copyGate.resolve();
			const names = [`${spillId}.log`, "owner-only.log"].sort().join(",");
			expect(await Promise.all(tracked)).toEqual([
				"kept local note",
				"spill body after branch",
				"kept local note",
				names,
				names,
			]);
		} finally {
			copyGate.resolve();
			await Promise.all(inFlightCp);
			cpSpy.mockRestore();
		}
	});

	it("uses an adopted in-memory parent's folder for local:// reads, eval writes, and spills alike", async () => {
		const parent = SessionManager.inMemory(tmp.path(), undefined, { sessionId: `parent-${crypto.randomUUID()}` });
		const child = SessionManager.inMemory(tmp.path(), undefined, { sessionId: `child-${crypto.randomUUID()}` });
		const parentRoot = parent.getArtifactManager().dir;
		const childFallbackRoot = path.join(os.tmpdir(), "omp-local", child.getSessionId());
		child.adoptArtifactManager(parent.getArtifactManager());

		try {
			const toolSession = {
				cwd: tmp.path(),
				getArtifactsDir: () => child.getArtifactsDir(),
				getSessionId: () => child.getSessionId(),
				localProtocolOptions: sessionLocalProtocolOptions(child),
			} as unknown as ToolSession;
			expect(resolveLocalRoot(sessionLocalProtocolOptions(child))).toBe(path.resolve(parentRoot));
			const roots = await resolveEvalUrlRoots(toolSession);
			expect(roots.local).toBe(path.resolve(parentRoot));

			const helpers = createHelpers({
				cwd: () => tmp.path(),
				env: new Map(),
				localRoots: () => roots,
				writeText: async (file, text) => {
					await Bun.write(file, text);
				},
				emitStatus: () => {},
			});

			await helpers.writeFile("local://eval-note.md", "written by eval");
			const fromEval = await router.resolve("local://eval-note.md", {
				localProtocolOptions: sessionLocalProtocolOptions(child),
			});
			expect(fromEval.content).toBe("written by eval");
			expect(await Bun.file(path.join(parentRoot, "eval-note.md")).text()).toBe("written by eval");

			const located = await router.locate(
				"local://local-note.md",
				{ localProtocolOptions: sessionLocalProtocolOptions(child) },
				{ create: true },
			);
			if (!located) throw new Error("locate with create returned null");
			await Bun.write(located, "written via local locate");
			expect(await helpers.read("local://local-note.md")).toBe("written via local locate");
			expect(await Bun.file(path.join(parentRoot, "local-note.md")).text()).toBe("written via local locate");

			const spillId = await child.saveArtifact("child spill in parent root");
			if (!spillId) throw new Error("expected child spill id");
			const spill = await router.resolve(`local://${spillId}.log`, {
				localProtocolOptions: sessionLocalProtocolOptions(child),
			});
			expect(spill.content).toBe("child spill in parent root");
		} finally {
			await fs.rm(parentRoot, { recursive: true, force: true });
			await fs.rm(childFallbackRoot, { recursive: true, force: true });
		}
	});

	it("waits for an adopted parent's pending artifact copy when a persisted child session reads local://", async () => {
		const parent = SessionManager.create(tmp.path(), path.join(tmp.path(), "parent-sessions"));
		const leafId = parent.appendMessage({ role: "user", content: "parent before branch", timestamp: Date.now() });
		await parent.ensureOnDisk();
		const spillId = await parent.saveArtifact("parent spill body");
		if (!spillId) throw new Error("expected persisted parent spill");
		const sourceArtifactsDir = parent.getArtifactsDir();
		if (!sourceArtifactsDir) throw new Error("expected persisted parent artifacts dir");
		await Bun.write(path.join(sourceArtifactsDir, "local", "owner-only.log"), "parent note");

		const child = SessionManager.create(tmp.path(), path.join(tmp.path(), "child-sessions"));
		child.appendMessage({ role: "user", content: "persisted subagent", timestamp: Date.now() });
		await child.ensureOnDisk();

		const copyGate = Promise.withResolvers<void>();
		const copyStarted = Promise.withResolvers<void>();
		const inFlightCp: Promise<void>[] = [];
		let firstCopy = true;
		const realCp = nodeFs.promises.cp.bind(nodeFs.promises);
		const cpSpy = spyOn(nodeFs.promises, "cp").mockImplementation((src, dest, opts) => {
			const run = (async () => {
				if (firstCopy) {
					firstCopy = false;
					copyStarted.resolve();
					await copyGate.promise;
				}
				await realCp(src, dest, opts);
			})();
			inFlightCp.push(
				run.then(
					() => undefined,
					() => undefined,
				),
			);
			return run;
		});

		try {
			const branchFile = parent.createBranchedSession(leafId, { copyArtifacts: true });
			if (!branchFile) throw new Error("parent branch was not persisted");
			await copyStarted.promise;

			// Revived persisted subagents adopt the parent's ArtifactManager and inherit SDK default options.
			child.adoptArtifactManager(parent.getArtifactManager());
			const childOpts = child.getLocalProtocolOptions();
			const ctx = { localProtocolOptions: childOpts };
			const handler = new LocalProtocolHandler();

			let settled = 0;
			const tasks: Promise<string>[] = [
				router.resolve("local://owner-only.log", ctx).then(resource => String(resource.content)),
				router.resolve(`local://${spillId}.log`, ctx).then(resource => String(resource.content)),
				router
					.locate("local://owner-only.log", ctx)
					.then(async located => (located ? Bun.file(located).text() : "<null>")),
				listLocalFiles(childOpts).then(entries =>
					entries
						.map(entry => entry.name)
						.sort()
						.join(","),
				),
				handler.complete(undefined, ctx).then(items =>
					items
						.map(item => item.value)
						.sort()
						.join(","),
				),
			];
			const tracked = tasks.map(task =>
				task.then(
					value => {
						settled++;
						return value;
					},
					(error: unknown) => `ERROR: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect(settled).toBe(0);

			copyGate.resolve();
			const names = [`${spillId}.log`, "owner-only.log"].sort().join(",");
			expect(await Promise.all(tracked)).toEqual(["parent note", "parent spill body", "parent note", names, names]);
		} finally {
			copyGate.resolve();
			await Promise.all(inFlightCp);
			cpSpy.mockRestore();
		}
	});

	it("chains consecutive branched artifact copies so a second rapid fork inherits files from the first", async () => {
		const manager = SessionManager.create(tmp.path(), path.join(tmp.path(), "chained-sessions"));
		const leaf0 = manager.appendMessage({ role: "user", content: "turn before rapid forks", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const spillId = await manager.saveArtifact("chained spill body");
		if (!spillId) throw new Error("expected persisted spill");
		const sourceArtifactsDir = manager.getArtifactsDir();
		if (!sourceArtifactsDir) throw new Error("expected persisted artifacts dir");
		await Bun.write(path.join(sourceArtifactsDir, "local", "owner-only.log"), "chained local note");

		const copyAGate = Promise.withResolvers<void>();
		const copyAStarted = Promise.withResolvers<void>();
		const inFlightCp: Promise<void>[] = [];
		let firstCopy = true;
		const realCp = nodeFs.promises.cp.bind(nodeFs.promises);
		const cpSpy = spyOn(nodeFs.promises, "cp").mockImplementation((src, dest, opts) => {
			const run = (async () => {
				if (firstCopy) {
					firstCopy = false;
					copyAStarted.resolve();
					await copyAGate.promise;
				}
				await realCp(src, dest, opts);
			})();
			inFlightCp.push(
				run.then(
					() => undefined,
					() => undefined,
				),
			);
			return run;
		});

		try {
			const fileA = manager.createBranchedSession(leaf0, { copyArtifacts: true });
			if (!fileA) throw new Error("branch A was not persisted");
			await copyAStarted.promise;

			// Fork again to B while A's copy from the original session is still gated.
			const leafA = manager.getLeafId() ?? leaf0;
			const fileB = manager.createBranchedSession(leafA, { copyArtifacts: true });
			if (!fileB) throw new Error("branch B was not persisted");
			expect(fileB).not.toBe(fileA);

			const optsB = sessionLocalProtocolOptions(manager);
			const ctxB = { localProtocolOptions: optsB };
			const handler = new LocalProtocolHandler();

			let settled = 0;
			const tasks: Promise<string>[] = [
				router.resolve("local://owner-only.log", ctxB).then(resource => String(resource.content)),
				router.resolve(`local://${spillId}.log`, ctxB).then(resource => String(resource.content)),
				listLocalFiles(optsB).then(entries =>
					entries
						.map(entry => entry.name)
						.sort()
						.join(","),
				),
				handler.complete(undefined, ctxB).then(items =>
					items
						.map(item => item.value)
						.sort()
						.join(","),
				),
			];
			const tracked = tasks.map(task =>
				task.then(
					value => {
						settled++;
						return value;
					},
					(error: unknown) => `ERROR: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect(settled).toBe(0);

			copyAGate.resolve();
			const names = [`${spillId}.log`, "owner-only.log"].sort().join(",");
			expect(await Promise.all(tracked)).toEqual(["chained local note", "chained spill body", names, names]);
		} finally {
			copyAGate.resolve();
			await Promise.all(inFlightCp);
			cpSpy.mockRestore();
		}
	});

	it("runs non-local eval cells without waiting on or failing from local:// readiness, gating only local:// I/O", async () => {
		const artifactsDir = path.join(tmp.path(), "eval-artifacts");
		const copyGate = Promise.withResolvers<void>();
		const pyCopyGate = Promise.withResolvers<void>();
		const evalId = `eval-local-gate-${crypto.randomUUID()}`;
		const ownerId = `owner-${evalId}`;
		const settings = Settings.isolated({ "eval.autoProvision": false });

		const makeSession = (ready: () => Promise<void>): ToolSession =>
			toolSession(tmp.path(), {
				settings,
				getSessionId: () => evalId,
				getEvalSessionId: () => evalId,
				getEvalKernelOwnerId: () => ownerId,
				getArtifactsDir: () => artifactsDir,
				localProtocolOptions: {
					getArtifactsDir: () => artifactsDir,
					getSessionId: () => evalId,
					ready,
				},
			});

		const gatedSession = makeSession(() => copyGate.promise);
		const failingSession = makeSession(() => Promise.reject(new Error("copy readiness boom")));
		const throwingGetterSession = toolSession(tmp.path(), {
			settings,
			getSessionId: () => evalId,
			getEvalSessionId: () => evalId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => artifactsDir,
			localProtocolOptions: {
				getArtifactsDir: () => {
					throw new Error("eval getter boom");
				},
			},
		});

		const runCell = (
			backend: typeof jsBackend | typeof pyBackend,
			session: ToolSession,
			code: string,
			opts: { signal?: AbortSignal; onChunk?: (chunk: string) => void } = {},
		) =>
			backend.execute(code, {
				cwd: tmp.path(),
				sessionId: evalId,
				sessionFile: undefined,
				kernelOwnerId: ownerId,
				signal: opts.signal,
				session,
				reset: false,
				onChunk: chunk => opts.onChunk?.(chunk),
			});

		try {
			// Plain non-local cells do not wait for the pending artifact copy and do not fail on broken hooks.
			const nonLocalGated = await runCell(jsBackend, gatedSession, "1 + 1");
			expect(nonLocalGated.exitCode).toBe(0);
			expect(nonLocalGated.output).toContain("2");

			const nonLocalFailing = await runCell(jsBackend, failingSession, "1 + 1");
			expect(nonLocalFailing.exitCode).toBe(0);
			expect(nonLocalFailing.output).toContain("2");

			const nonLocalThrowing = await runCell(jsBackend, throwingGetterSession, "1 + 1");
			expect(nonLocalThrowing.exitCode).toBe(0);
			expect(nonLocalThrowing.output).toContain("2");

			const pyAvailable = (await pyBackend.checkAvailability(gatedSession)).ok;
			if (pyAvailable) {
				const pyNonLocalGated = await runCell(pyBackend, gatedSession, "print(1 + 1)");
				expect(pyNonLocalGated.exitCode).toBe(0);
				expect(pyNonLocalGated.output.trim()).toBe("2");

				const pyNonLocalFailing = await runCell(pyBackend, failingSession, "print(1 + 1)");
				expect(pyNonLocalFailing.exitCode).toBe(0);
				expect(pyNonLocalFailing.output.trim()).toBe("2");
			}

			// A cell that reads local:// surfaces a rejected ready() hook or throwing getter.
			const localFailing = await runCell(jsBackend, failingSession, 'await read("local://copied.txt")');
			expect(localFailing.exitCode).toBe(1);
			expect(localFailing.output).toContain("copy readiness boom");

			const localThrowing = await runCell(jsBackend, throwingGetterSession, 'await read("local://copied.txt")');
			expect(localThrowing.exitCode).toBe(1);
			expect(localThrowing.output).toContain("eval getter boom");

			// A cell waiting inside read("local://...") observes its abort signal before the copy settles.
			const abortController = new AbortController();
			const abortingEntered = Promise.withResolvers<void>();
			const abortingRead = runCell(
				jsBackend,
				gatedSession,
				'console.log("entered-abort-read"); await read("local://copied.txt")',
				{
					signal: abortController.signal,
					onChunk: chunk => {
						if (chunk.includes("entered-abort-read")) abortingEntered.resolve();
					},
				},
			);
			await abortingEntered.promise;
			abortController.abort();
			const abortedResult = await abortingRead;
			expect(abortedResult.cancelled).toBe(true);

			// A cell reading local:// waits until the gated copy populates the file, then reads it.
			let readSettled = false;
			const gatedEntered = Promise.withResolvers<void>();
			const gatedRead = runCell(
				jsBackend,
				gatedSession,
				'console.log("entered-gated-read"); await read("local://copied.txt")',
				{
					onChunk: chunk => {
						if (chunk.includes("entered-gated-read")) gatedEntered.resolve();
					},
				},
			).then(res => {
				readSettled = true;
				return res;
			});
			await gatedEntered.promise;
			for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
			expect(readSettled).toBe(false);

			await Bun.write(path.join(artifactsDir, "local", "copied.txt"), "copied for eval");
			copyGate.resolve();
			const readResult = await gatedRead;
			expect(readResult.exitCode).toBe(0);
			expect(readResult.output).toContain("copied for eval");

			if (pyAvailable) {
				const pyGatedSession = makeSession(() => pyCopyGate.promise);
				let pyReadSettled = false;
				const pyEntered = Promise.withResolvers<void>();
				const pyRead = runCell(
					pyBackend,
					pyGatedSession,
					'print("entered-py-read", flush=True)\nprint(read("local://py-copied.txt"))',
					{
						onChunk: chunk => {
							if (chunk.includes("entered-py-read")) pyEntered.resolve();
						},
					},
				).then(res => {
					pyReadSettled = true;
					return res;
				});
				await pyEntered.promise;
				for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
				expect(pyReadSettled).toBe(false);

				await Bun.write(path.join(artifactsDir, "local", "py-copied.txt"), "copied for py eval");
				pyCopyGate.resolve();
				const pyReadResult = await pyRead;
				expect(pyReadResult.exitCode).toBe(0);
				expect(pyReadResult.output).toContain("copied for py eval");
			}
		} finally {
			copyGate.resolve();
			pyCopyGate.resolve();
			await resetVmContext(namespaceJsSessionId(evalId));
			await disposeKernelSessionsByOwner(ownerId);
		}
	}, 30_000);

	it("keeps a late Python local:// root reply from overwriting another cell's cached root", async () => {
		const settings = Settings.isolated({ "eval.autoProvision": false });
		const probeSession = toolSession(tmp.path(), { settings });
		if (!(await pyBackend.checkAvailability(probeSession)).ok) return;

		const dirA = path.join(tmp.path(), "dir-a");
		const dirB = path.join(tmp.path(), "dir-b");
		const localA = path.join(dirA, "local");
		const localB = path.join(dirB, "local");
		const goFile = path.join(tmp.path(), "go-b2");
		await Bun.write(path.join(localA, "label.txt"), "A");
		await Bun.write(path.join(localB, "label.txt"), "B");

		const evalId = `eval-local-cache-${crypto.randomUUID()}`;
		const ownerId = `owner-${evalId}`;
		const gateA = Promise.withResolvers<void>();
		const gateB = Promise.withResolvers<void>();
		const aHitBridge = Promise.withResolvers<void>();
		const bHitBridge = Promise.withResolvers<void>();
		const b1Printed = Promise.withResolvers<void>();
		let urlRootCalls = 0;
		const origRunEvalUrlRoot = evalBackend.runEvalUrlRoot;
		const urlRootSpy = spyOn(evalBackend, "runEvalUrlRoot").mockImplementation(async (args, opts) => {
			urlRootCalls += 1;
			if (urlRootCalls === 1) aHitBridge.resolve();
			else if (urlRootCalls === 2) bHitBridge.resolve();
			return await origRunEvalUrlRoot(args, opts);
		});
		let currentDir = dirA;
		let currentReady = () => gateA.promise;
		const session = toolSession(tmp.path(), {
			settings,
			getSessionId: () => evalId,
			getEvalSessionId: () => evalId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => currentDir,
			localProtocolOptions: {
				getArtifactsDir: () => currentDir,
				getSessionId: () => evalId,
				ready: () => currentReady(),
			},
		});

		const runCell = (code: string, onChunk?: (chunk: string) => void) =>
			pyBackend.execute(code, {
				cwd: tmp.path(),
				sessionId: evalId,
				sessionFile: undefined,
				kernelOwnerId: ownerId,
				session,
				reset: false,
				onChunk: chunk => onChunk?.(chunk),
			});

		try {
			const aCell = runCell(
				'import asyncio, os\nprint(f"A_PID={os.getpid()}", flush=True)\nprint("A=" + await asyncio.to_thread(read, "local://label.txt"), flush=True)',
			);
			await aHitBridge.promise;

			currentDir = dirB;
			currentReady = () => gateB.promise;
			const bCell = runCell(
				[
					"import asyncio, os",
					'print(f"B_PID={os.getpid()}", flush=True)',
					'print("B1=" + await asyncio.to_thread(read, "local://label.txt"), flush=True)',
					`while not os.path.exists(${JSON.stringify(goFile)}):`,
					"    await asyncio.sleep(0.02)",
					'print("B2=" + read("local://label.txt"), flush=True)',
					'write("local://cell-b.txt", "from-b")',
				].join("\n"),
				chunk => {
					if (chunk.includes("B1=")) b1Printed.resolve();
				},
			);
			await bHitBridge.promise;
			gateB.resolve();
			await b1Printed.promise;
			gateA.resolve();
			const aResult = await aCell;
			await Bun.write(goFile, "1");
			const bResult = await bCell;

			expect(aResult.exitCode).toBe(0);
			expect(bResult.exitCode).toBe(0);
			const aPid = /A_PID=(\d+)/.exec(aResult.output)?.[1];
			const bPid = /B_PID=(\d+)/.exec(bResult.output)?.[1];
			expect(aPid).toBeDefined();
			expect(bPid).toBe(aPid);
			expect(aResult.output).toContain("A=A");
			expect(bResult.output).toContain("B1=B");
			expect(bResult.output).toContain("B2=B");
			expect(await Bun.file(path.join(localA, "cell-b.txt")).exists()).toBe(false);
			expect(await Bun.file(path.join(localB, "cell-b.txt")).text()).toBe("from-b");
		} finally {
			urlRootSpy.mockRestore();
			gateA.resolve();
			gateB.resolve();
			await disposeKernelSessionsByOwner(ownerId);
		}
	}, 30_000);

	it("writes a local:// checkpoint in a Python finally block when an idle session is interrupted", async () => {
		const settings = Settings.isolated({ "eval.autoProvision": false });
		const sm = SessionManager.create(tmp.path(), path.join(tmp.path(), "sessions"));
		const localDir = resolveLocalRoot(sm.getLocalProtocolOptions());
		const evalId = `eval-local-interrupt-${crypto.randomUUID()}`;
		const ownerId = `owner-${evalId}`;
		const session = toolSession(tmp.path(), {
			settings,
			getSessionId: () => sm.getSessionId(),
			getEvalSessionId: () => evalId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => sm.getArtifactsDir(),
			localProtocolOptions: sm.getLocalProtocolOptions(),
		});
		if (!(await pyBackend.checkAvailability(session)).ok) return;

		const controller = new AbortController();
		const sleeping = Promise.withResolvers<void>();
		try {
			const runPromise = pyBackend.execute(
				[
					"import asyncio",
					"try:",
					'    print("SLEEPING", flush=True)',
					"    await asyncio.sleep(10)",
					"finally:",
					'    write("ordinary.txt", "ok")',
					'    write("local://checkpoint.txt", "saved")',
				].join("\n"),
				{
					cwd: tmp.path(),
					sessionId: evalId,
					sessionFile: undefined,
					kernelOwnerId: ownerId,
					signal: controller.signal,
					session,
					reset: false,
					onChunk: chunk => {
						if (chunk.includes("SLEEPING")) sleeping.resolve();
					},
				},
			);
			await sleeping.promise;
			controller.abort();
			const result = await runPromise;

			expect(result.cancelled).toBe(true);
			expect(await Bun.file(path.join(tmp.path(), "ordinary.txt")).text()).toBe("ok");
			expect(await Bun.file(path.join(localDir, "checkpoint.txt")).text()).toBe("saved");
		} finally {
			controller.abort();
			await disposeKernelSessionsByOwner(ownerId);
		}
	}, 30_000);
});
