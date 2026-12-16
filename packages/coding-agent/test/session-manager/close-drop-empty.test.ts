import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { openAnnotationDraft } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/draft-store";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AnnotationReviewModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/annotation-review-model";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_DIR_ENV } from "../../src/daemon/protocol";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const MODEL = "hai-proxy/anthropic--claude-4.6-opus";

class SignalingDeleteStorage extends FileSessionStorage {
	#attemptPath: string;
	constructor(attemptPath: string) {
		super();
		this.#attemptPath = attemptPath;
	}
	override deleteSessionWithArtifactsIf(sessionPath: string, shouldDelete: (content: string) => boolean) {
		fs.writeFileSync(this.#attemptPath, "");
		return super.deleteSessionWithArtifactsIf(sessionPath, shouldDelete);
	}
}

/** Session with a model change whose JSONL was materialized by saving (and then clearing) a draft. */
async function materialized(dir: string, opts: { keepDraft?: string; storage?: FileSessionStorage } = {}) {
	const session = SessionManager.create(dir, dir, opts.storage);
	session.appendModelChange(MODEL);
	await session.saveDraft(opts.keepDraft ?? "materialize");
	if (opts.keepDraft === undefined) await session.saveDraft("");
	return { session, file: session.getSessionFile()! };
}

describe("SessionManager close() drops empty metadata-only sessions", () => {
	// #4571: draft save/clear cycles used to leave a metadata-only zombie file per ctrl+D.
	it.each<[string, (s: SessionManager, file: string) => unknown, boolean]>([
		["drops after a cleared draft (#4571)", s => s.appendModelChange("litellm/x", "default"), false],
		// plan.defaultOnStartup records a mode_change before the draft restores; it is not durable conversation.
		[
			"drops when only mode changes precede",
			s => s.appendModeChange("plan", { planFilePath: "local://PLAN.md" }),
			false,
		],
		// #16868: every process start records an activation for `--restore`; it is not conversation either.
		["drops when only a session activation precedes", s => recordSessionActivation(s), false],
		["keeps a file with a malformed record", (_s, file) => fs.appendFileSync(file, "{partially-written\n"), true],
		["keeps a real user message", s => s.appendMessage({ role: "user", content: "hello", timestamp: 1 }), true],
		[
			"keeps an /annotate draft",
			async s => {
				const drafts = path.join(s.getArtifactsDir()!, "annotation-drafts", s.getSessionId());
				await fs.promises.mkdir(drafts, { recursive: true });
				await Bun.write(path.join(drafts, `draft-${"a".repeat(64)}.json`), "{}");
			},
			true,
		],
	])("%s", async (_name, mutate, kept) => {
		using tempDir = TempDir.createSync("pi-session-close-");
		const { session, file } = await materialized(tempDir.path());
		await mutate(session, file);
		await session.close();
		expect(fs.existsSync(file)).toBe(kept);
	});

	it("keeps a peer journal replaced after lease loss during close-time draft cleanup", async () => {
		await using daemon = await IsolatedDaemon.running();
		using tempDir = TempDir.createSync("pi-session-close-peer-");
		const { session, file } = await materialized(tempDir.path());
		const id = session.getSessionId();
		const artifactsDir = file.slice(0, -6);
		fs.mkdirSync(artifactsDir, { recursive: true });
		fs.writeFileSync(path.join(artifactsDir, "PLAN.md"), "peer plan");
		const foreign = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		foreign.appendModelChange(MODEL);
		await foreign.saveDraft("foreign");
		await foreign.saveDraft("");
		const foreignFile = foreign.getSessionFile();
		if (!foreignFile) throw new Error("Expected a foreign session journal");
		const peer = await daemon.restart(() => fs.promises.rename(foreignFile, file));
		const granted = await peer.call(SESSION_LEASES_KIND, "claim", {
			profile: getSessionsDir(),
			key: `session:${id}`,
			session: { id, file },
		});
		expect(granted).toBe(true);
		await foreign.close().catch(() => undefined);

		await session.close();
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.readFileSync(path.join(artifactsDir, "PLAN.md"), "utf8")).toBe("peer plan");
		expect(parseSessionContent(fs.readFileSync(file, "utf8")).entries[0]).toMatchObject({
			id: foreign.getSessionId(),
		});
	});

	it("keeps a peer journal after seal() when the peer holds the session lease", async () => {
		await using daemon = await IsolatedDaemon.running();
		using tempDir = TempDir.createSync("pi-session-close-sealed-");
		const { session, file } = await materialized(tempDir.path());
		const id = session.getSessionId();
		const original = fs.readFileSync(file, "utf8");
		const artifactsDir = file.slice(0, -6);
		fs.mkdirSync(artifactsDir, { recursive: true });
		fs.writeFileSync(path.join(artifactsDir, "PLAN.md"), "peer plan");
		const peer = await daemon.restart();
		const granted = await peer.call(SESSION_LEASES_KIND, "claim", {
			profile: getSessionsDir(),
			key: `session:${id}`,
			session: { id, file },
		});
		expect(granted).toBe(true);
		new FileSessionStorage().writeTextSync(file, original);

		session.seal();
		await session.close();
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.readFileSync(file, "utf8")).toBe(original);
		expect(fs.readFileSync(path.join(artifactsDir, "PLAN.md"), "utf8")).toBe("peer plan");
	});

	it("keeps another writer's journal when a sealed reader never held its claim", async () => {
		await using daemon = await IsolatedDaemon.running();
		using tempDir = TempDir.createSync("omp-sealed-reader-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		await session.ensureOnDisk();
		const file = session.getSessionFile()!;
		const id = session.getSessionId();
		const plan = path.join(session.getArtifactsDir()!, "PLAN.md");
		await session.close();
		const original = await Bun.file(file).text();
		await Bun.write(plan, "peer plan");
		const marker = path.join(path.dirname(plan), ".draft-only-session");
		await Bun.write(marker, "peer marker");
		const reader = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const claim = { profile: getSessionsDir(), key: `session:${id}`, session: { id, file } };
		const peer = await daemon.peer();
		expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		try {
			reader.dropOnCloseIfEmpty();
			reader.seal();
			await reader.close();
			expect(await Bun.file(file).text()).toBe(original);
			expect(await Bun.file(plan).text()).toBe("peer plan");
			expect(await Bun.file(marker).text()).toBe("peer marker");
		} finally {
			await peer.call(SESSION_LEASES_KIND, "release", claim);
		}
	}, 30_000);

	it.each([false, true])(
		"keeps the active local owner's empty journal when a reader seals (shared: %s)",
		async shared => {
			using dir = TempDir.createSync("omp-reader-close-");
			const owner = SessionManager.create(dir.path(), dir.path());
			try {
				await owner.ensureOnDisk();
				const file = owner.getSessionFile()!;
				const plan = path.join(owner.getArtifactsDir()!, "PLAN.md");
				await Bun.write(plan, "owner plan");
				const reader = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				if (shared) {
					reader.appendModelChange(MODEL);
					await reader.flush();
				}
				const bytes = await Bun.file(file).text();
				reader.dropOnCloseIfEmpty();
				reader.seal();
				await reader.close();
				expect(await Bun.file(file).text()).toBe(bytes);
				expect(await Bun.file(plan).text()).toBe("owner plan");
			} finally {
				await owner.close();
			}
		},
	);

	it("removes an unclaimed empty journal when its reader closes sealed", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-free-cleanup-");
		const owner = SessionManager.create(dir.path(), dir.path());
		await owner.ensureOnDisk();
		const file = owner.getSessionFile()!;
		await owner.close();
		const reader = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		reader.dropOnCloseIfEmpty();
		reader.seal();
		await reader.close();
		expect(fs.existsSync(file)).toBe(false);
	});

	it("does not report a saved draft while collection holds the journal", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-blocked-draft-");
		const session = SessionManager.create(dir.path(), dir.path());
		await session.ensureOnDisk();
		const file = session.getSessionFile()!;
		const child = SessionManager.create(dir.path(), dir.path());
		await child.ensureOnDisk();
		child.adoptArtifactManager(session.getArtifactManager());
		const peer = await daemon.peer();
		const claim = { profile: getSessionsDir(), key: "publish:" + file };
		expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		try {
			await expect(session.saveDraft("incoming")).rejects.toBeInstanceOf(SessionLockError);
			await expect(child.saveDraft("linked")).rejects.toBeInstanceOf(SessionLockError);
			expect(await session.consumeDraft()).toBeNull();
		} finally {
			await peer.call(SESSION_LEASES_KIND, "release", claim);
		}
		await child.saveDraft("retry");
		expect(await session.consumeDraft()).toBe("retry");
		await child.close();
		await session.close();
	}, 30_000);

	it.each([false, true])(
		"keeps child draft cleanup off the parent journal (parent materialized: %s)",
		async materialized => {
			using dir = TempDir.createSync("omp-adopted-draft-");
			const parent = SessionManager.create(dir.path(), dir.path());
			const child = SessionManager.create(dir.path(), dir.path());
			if (materialized) await parent.ensureOnDisk();
			child.adoptArtifactManager(parent.getArtifactManager());
			await child.saveDraft("draft for parent");
			expect(parent.isSessionOnDisk()).toBe(materialized);
			const plan = path.join(parent.getArtifactsDir()!, "PLAN.md");
			await Bun.write(plan, "parent plan");
			await parent.ensureOnDisk();
			expect(await parent.consumeDraft()).toBe("draft for parent");
			await child.close();
			await parent.close();
			expect(parent.isSessionOnDisk()).toBe(true);
			expect(await Bun.file(plan).text()).toBe("parent plan");
			expect(child.isSessionOnDisk()).toBe(false);
		},
	);

	it("keeps a draft saved between the initial check and locked collection", async () => {
		using dir = TempDir.createSync("omp-draft-at-lock-");
		const storage = new FileSessionStorage();
		const { session, file } = await materialized(dir.path(), { storage });
		const draft = path.join(session.getArtifactsDir()!, "draft.txt");
		const collect = storage.deleteSessionWithArtifactsIf.bind(storage);
		storage.deleteSessionWithArtifactsIf = (journal, accept) => {
			fs.writeFileSync(draft, "just typed");
			return collect(journal, accept);
		};
		await session.close();
		expect(await Bun.file(draft).text()).toBe("just typed");
		expect(fs.existsSync(file)).toBe(true);
	});

	it("keeps the file and sidecar while a draft is still present", async () => {
		using tempDir = TempDir.createSync("pi-session-close-keep-draft-");
		const { session, file } = await materialized(tempDir.path(), { keepDraft: "queued" });
		const draftPath = path.join(session.getArtifactsDir()!, "draft.txt");
		await session.close();
		expect([fs.existsSync(file), fs.existsSync(draftPath)]).toEqual([true, true]);
	});

	it("does not rewrite or reject a legacy journal opened only for inspection", async () => {
		using tempDir = TempDir.createSync("pi-session-close-legacy-");
		const source = SessionManager.createEmptySessionFile(tempDir.path());
		const original = `${await Bun.file(source).text()}{malformed\n`;
		await Bun.write(source, original);
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		await session.setSessionFile(source);

		session.seal();
		await session.close();
		expect(await Bun.file(source).text()).toBe(original);
	});

	it("keeps an empty session while an /annotate overlay is open before its draft is written", async () => {
		using tempDir = TempDir.createSync("pi-session-close-open-annotation-");
		const { session, file } = await materialized(tempDir.path());
		const source = { kind: "text", source: { id: "p", kind: "prompt", label: "Prompt", text: "x" } } as const;
		const draft = await openAnnotationDraft(session, source);
		draft.restore({ getDraft: () => ({ kind: "text", annotations: [] }) } as unknown as AnnotationReviewModel);
		await session.close();
		expect(fs.existsSync(file)).toBe(true);
		await draft.close(undefined);
	});

	it.each([
		[false, false],
		[true, true],
	])("resumed draft-only session after consumeDraft (ensureOnDisk=%p) kept=%p", async (ensured, kept) => {
		using tempDir = TempDir.createSync("pi-session-close-resumed-");
		const dir = tempDir.path();
		const first = SessionManager.create(dir, dir);
		if (ensured) await first.ensureOnDisk();
		else first.appendModelChange(MODEL);
		await first.saveDraft("resume me");
		const file = first.getSessionFile()!;
		await first.close();
		expect(fs.existsSync(file)).toBe(true);

		const resumed = SessionManager.create(dir, dir);
		await resumed.setSessionFile(file);
		expect(await resumed.consumeDraft()).toBe("resume me");
		await resumed.saveDraft("");
		await resumed.close();
		expect(fs.existsSync(file)).toBe(kept);
	});

	it("keeps an explicitly ensured empty session; never materializes one that was not", async () => {
		using tempDir = TempDir.createSync("pi-session-close-explicit-");
		const ensured = SessionManager.create(tempDir.path(), tempDir.path());
		await ensured.ensureOnDisk();
		await ensured.close();
		expect(fs.existsSync(ensured.getSessionFile()!)).toBe(true);

		const lazy = SessionManager.create(tempDir.path(), tempDir.path());
		lazy.appendModelChange(MODEL);
		await lazy.close();
		expect(fs.existsSync(lazy.getSessionFile()!)).toBe(false);
	});

	// #11497: B consumed A's draft and wrote a conversation; A's stale close must re-read before deleting.
	it("serializes a concurrent append before the close-time draft GC decision", async () => {
		// The cross-process lock is a daemon publish lease; both processes share this isolated daemon.
		await using daemon = await IsolatedDaemon.running();
		using tempDir = TempDir.createSync("pi-session-close-lock-cross-writer-");
		const attemptPath = path.join(tempDir.path(), "delete-attempted");
		const { session: termA, file } = await materialized(tempDir.path(), {
			keepDraft: "draft A",
			storage: new SignalingDeleteStorage(attemptPath),
		});
		const termB = SessionManager.create(tempDir.path(), tempDir.path());
		await termB.setSessionFile(file);
		expect(await termB.consumeDraft()).toBe("draft A");

		const appender = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "fixtures/draft-gc-lock-appender.ts"), file, attemptPath],
			{
				cwd: path.resolve(import.meta.dir, "../../../.."),
				env: { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "", [DAEMON_DIR_ENV]: daemon.dir },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			},
		);
		try {
			const reader = appender.stdout.getReader();
			const ready = await reader.read();
			reader.releaseLock();
			expect(new TextDecoder().decode(ready.value)).toContain("ready");
			// The child holds the session lock until A reaches inspect-and-delete, then appends first.
			await termA.close();
			expect(await appender.exited).toBe(0);
			expect(await Bun.file(file).text()).toContain("real question from terminal B");
			await termB.close();
		} finally {
			if (appender.exitCode === null) {
				appender.kill();
				await appender.exited;
			}
		}
	});
});
