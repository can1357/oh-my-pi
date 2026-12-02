import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { BunFile } from "bun";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

/** Latch-cache bound enforced by `ensurePersistedRoster` (see MAX_PERSISTED_ROSTER_LATCHES). */
const MAX_PERSISTED_ROSTER_LATCHES = 32;

const header = (id: string, extra: object = {}) =>
	JSON.stringify({
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: "2026-08-25T10:00:00.000Z",
		cwd: "/tmp",
		...extra,
	});
const INIT = JSON.stringify({
	type: "session_init",
	id: "si",
	parentId: null,
	timestamp: "2026-08-25T10:00:01.000Z",
	systemPrompt: "review",
	task: "review the diff",
	tools: ["read"],
});
/** A complete, parkable subagent transcript. */
const transcript = (id = "worker") => `${header(id)}\n${INIT}\n`;
/** One oversized first record: a capped metadata read still streams many chunks. */
const SLOW = `${header("slow", { pad: "x".repeat(8 * 1024 * 1024) })}\n`;
/** A slow transcript that still registers: the oversized record is followed by a `session_init`. */
const SLOW_WITH_INIT = `${header("slow")}\n${header("pad", { pad: "x".repeat(8 * 1024 * 1024) })}\n${INIT}\n`;

/**
 * Fail `file`'s stat, which the scan reads through the session storage, with a
 * transient coded fault while `active()` holds. `fired` counts the faults
 * raised, so a test proves its fault reached the scan.
 */
function spyOnStatFault(file: string, code: string, active: () => boolean = () => true): { fired: number } {
	const faults = { fired: 0 };
	const realStatSync = FileSessionStorage.prototype.statSync;
	vi.spyOn(FileSessionStorage.prototype, "statSync").mockImplementation(function (
		this: FileSessionStorage,
		target: string,
	) {
		if (target === file && active()) {
			faults.fired++;
			throw Object.assign(new Error(`${code}: ${file}`), { code });
		}
		return realStatSync.call(this, target);
	});
	return faults;
}

/** Collects unhandled rejections raised until the returned stop function runs. */
function captureUnhandledRejections(): () => string[] {
	const reports: unknown[] = [];
	const listener = (reason: unknown) => reports.push(reason);
	process.on("unhandledRejection", listener);
	return () => {
		process.off("unhandledRejection", listener);
		return reports.map(String);
	};
}

/**
 * Writes `files` (relative to a temp dir), records every directory a scan lists, and returns roster probes.
 * A scan finds a root's transcripts through the session storage's entry listing, once per scan whether or
 * not the root has children: a latch that holds shows one listing, a re-scan two or more.
 */
async function roster(files: Record<string, string>) {
	const dir = await tempDir("omp-roster-");
	const at = (file: string) => path.join(dir, file);
	for (const file in files) await Bun.write(at(file), files[file]);
	const listings: string[] = [];
	const realListEntriesSync = FileSessionStorage.prototype.listEntriesSync;
	vi.spyOn(FileSessionStorage.prototype, "listEntriesSync").mockImplementation(function (
		this: FileSessionStorage,
		target: string,
	) {
		listings.push(target);
		return realListEntriesSync.call(this, target);
	});
	const registry = new AgentRegistry();
	return {
		at,
		registry,
		ensure: (root: string) => ensurePersistedRoster(registry, at(root)),
		/** How many times the scan listed `root`'s transcript dir (`<root>` minus `.jsonl`). */
		scans: (root: string) => listings.filter(target => target === at(root).slice(0, -".jsonl".length)).length,
		fileOf: (id: string) => registry.get(id)?.sessionFile,
	};
}

/** Two roots each holding a `Worker` child. */
const TWO_ROOTS = {
	"a/main.jsonl": `${header("a")}\n`,
	"b/main.jsonl": `${header("b")}\n`,
	"a/main/Worker.jsonl": transcript(),
	"b/main/Worker.jsonl": transcript(),
};

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("persisted roster metadata fault settling", () => {
	it("settles a stat fault instead of leaving a rejecting promise pending", async () => {
		// The metadata read streams many chunks while the stat fault is immediate: a stat left pending beside
		// the stream would hold its rejection unhandled for the whole stream, which Bun reports (and can
		// terminate on).
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": SLOW });
		const statFault = spyOnStatFault(r.at("main/Worker.jsonl"), "EMFILE");
		const unhandled = captureUnhandledRejections();
		try {
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
			expect(statFault.fired).toBe(1);
		} finally {
			expect(unhandled()).toEqual([]);
		}
	}, 10_000);

	it("degrades gracefully and re-scans when a transcript stream fails to open", async () => {
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
		const childFile = r.at("main/Worker.jsonl");
		// The scan reads the stat synchronously before it opens the stream, so a stat fault stops the read
		// before any stream exists (the case above). Here the stat succeeds and the stream open fails.
		let streamFaults = 0;
		const realBunFile = Bun.file;
		vi.spyOn(Bun, "file").mockImplementation((target: string | URL | Uint8Array | ArrayBufferLike | number) => {
			if (target !== childFile) return realBunFile(target as string | URL);
			return {
				stream: () => {
					streamFaults++;
					throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
				},
			} as unknown as BunFile;
		});
		const unhandled = captureUnhandledRejections();
		try {
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
			// The failed scan dropped its latch, so a retry re-scans.
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
			expect(r.scans("main.jsonl")).toBe(2);
			expect(streamFaults).toBe(2);
		} finally {
			expect(unhandled()).toEqual([]);
		}
	}, 10_000);

	// A transient fault listing the transcripts (the glob over `<root>/*.jsonl`) or the child directories (the
	// readdir that finds `<root>/Worker/`) must fail the scan, never read as "nothing there" and settle a roster
	// that is missing transcripts for the rest of the process.
	for (const listing of ["transcripts", "child directories"] as const) {
		it(`retries after one transient fault listing ${listing}`, async () => {
			const dir = await tempDir("omp-roster-listing-fault-");
			const rootFile = path.join(dir, "main.jsonl");
			const childFile = path.join(dir, "main", "Worker.jsonl");
			const grandchildFile = path.join(dir, "main", "Worker", "Worker.Helper.jsonl");
			await Bun.write(rootFile, `${header("main")}\n`);
			await Bun.write(childFile, transcript());
			await Bun.write(grandchildFile, transcript("helper"));
			const faultDir = rootFile.slice(0, -".jsonl".length);
			let faults = 0;
			const eio = () => Object.assign(new Error("transient scan I/O"), { code: "EIO" });
			if (listing === "transcripts") {
				// The scan lists transcripts through the storage's entry listing, which is where a
				// transcript-listing fault reaches it.
				const realListEntriesSync = FileSessionStorage.prototype.listEntriesSync;
				vi.spyOn(FileSessionStorage.prototype, "listEntriesSync").mockImplementation(function (
					this: FileSessionStorage,
					target: string,
				) {
					if (target === faultDir && faults++ === 0) throw eio();
					return realListEntriesSync.call(this, target);
				});
			} else {
				const realReaddirSync = fs.readdirSync;
				vi.spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
					if (String(args[0]) === faultDir && faults++ === 0) throw eio();
					return realReaddirSync(...args);
				}) as typeof fs.readdirSync);
			}
			const registry = new AgentRegistry();
			await ensurePersistedRoster(registry, rootFile);
			await ensurePersistedRoster(registry, rootFile);

			expect(faults).toBeGreaterThan(0);
			expect(registry.get("Worker")?.sessionFile).toBe(childFile);
			expect(registry.get("Worker.Helper")?.sessionFile).toBe(grandchildFile);
		}, 10_000);
	}
});

describe("persisted roster latch semantics", () => {
	it("keeps distinct roots latched independently while concurrent same-root calls share one scan", async () => {
		const r = await roster({ "a/main.jsonl": `${header("a")}\n`, "b/main.jsonl": `${header("b")}\n` });
		const firstA = r.ensure("a/main.jsonl");
		const firstB = r.ensure("b/main.jsonl");
		// A's scan is still in flight: a second A call joins it.
		const secondA = r.ensure("a/main.jsonl");

		expect(await Promise.all([firstA, firstB, secondA])).toEqual([
			r.at("a/main.jsonl"),
			r.at("b/main.jsonl"),
			r.at("a/main.jsonl"),
		]);
		expect(r.scans("a/main.jsonl")).toBe(1);
		expect(r.scans("b/main.jsonl")).toBe(1);
	});

	it("serializes scan bodies so a shared child basename is never latched-missed", async () => {
		// With interleaved scans, B would capture the shared id as unregistered, stall on its slow read until A
		// registers, then CAS-skip: a settled latch that never saw its own transcript.
		const r = await roster({ ...TWO_ROOTS, "a/main/Worker.jsonl": SLOW_WITH_INIT });
		const childB = r.at("b/main/Worker.jsonl");
		// Hold B's metadata read at the transcript stream it awaits, which comes after B has looked up the shared
		// id and before it registers: an interleaved B scan waits here with a stale lookup until A is done.
		const childBGate = Promise.withResolvers<void>();
		let childBReads = 0;
		const realBunFile = Bun.file;
		vi.spyOn(Bun, "file").mockImplementation((target: string | URL | Uint8Array | ArrayBufferLike | number) => {
			if (target !== childB) return realBunFile(target as string | URL);
			return {
				stream: () => {
					childBReads++;
					const reader = realBunFile(childB).stream().getReader();
					return new ReadableStream<Uint8Array>({
						async pull(controller) {
							await childBGate.promise;
							const { done, value } = await reader.read();
							if (done) controller.close();
							else controller.enqueue(value);
						},
					});
				},
			} as unknown as BunFile;
		});
		const pA = r.ensure("a/main.jsonl");
		const pB = r.ensure("b/main.jsonl");
		await pA;
		childBGate.resolve();
		await pB;

		// B's metadata read went through the held stream: the gate is on its path.
		expect(childBReads).toBe(1);
		// The later scan's registration is the current one, and B's latch settled with it.
		expect(r.registry.get("Worker")).toMatchObject({ sessionFile: childB, status: "parked" });
		await r.ensure("b/main.jsonl");
		expect(r.scans("b/main.jsonl")).toBe(1);
	}, 10_000);

	it("keeps the scan queue moving after a failed root scan", async () => {
		const r = await roster(TWO_ROOTS);
		const statFault = spyOnStatFault(r.at("a/main/Worker.jsonl"), "EACCES");

		expect(await Promise.all([r.ensure("a/main.jsonl"), r.ensure("b/main.jsonl")])).toEqual([
			r.at("a/main.jsonl"),
			r.at("b/main.jsonl"),
		]);
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
		// A's failed scan dropped its latch: a retry re-scans A, and its stat faults again, so B's ref stays
		// current — a scan that had swallowed the fault would have restored A's transcript here.
		await r.ensure("a/main.jsonl");
		expect(r.scans("a/main.jsonl")).toBe(2);
		expect(statFault.fired).toBe(2);
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
	});

	it("bounds remembered latches by evicting only settled ones", async () => {
		const rootCount = MAX_PERSISTED_ROSTER_LATCHES + 1;
		const root = (index: number) => `root-${index}/main.jsonl`;
		// Root 0 streams slowly, so every latch is inserted (unsettled) before the first scan settles.
		const files: Record<string, string> = {};
		for (let index = 0; index < rootCount; index++) files[root(index)] = index === 0 ? SLOW : "";
		const r = await roster(files);
		await Promise.all(Array.from({ length: rootCount }, (_, index) => r.ensure(root(index))));

		// None was evicted at the 33rd insertion, so root 0's settled latch still dedupes a repeat.
		await r.ensure(root(0));
		expect(r.scans(root(0))).toBe(1);
		// A new root overflows the bound: the oldest settled roots 0 and 1 are forgotten, root 2 is not.
		await r.ensure(root(rootCount));
		await r.ensure(root(2));
		expect(r.scans(root(2))).toBe(1);
		await r.ensure(root(0));
		expect(r.scans(root(0))).toBe(2);
	}, 10_000);

	it("refreshes only the superseded refs of a root when another root took them over (A→B→A)", async () => {
		const r = await roster({
			"a/main.jsonl": `${header("a")}\n`,
			"b/main.jsonl": `${header("b")}\n`,
			"a/main/Worker1.jsonl": transcript("worker1"),
			"a/main/Worker2.jsonl": transcript("worker2"),
			"b/main/Worker1.jsonl": transcript("worker1"),
		});
		const files = () => [r.fileOf("Worker1"), r.fileOf("Worker2")];
		await r.ensure("a/main.jsonl");
		expect(files()).toEqual([r.at("a/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		// B owns only Worker1: it replaces just that one.
		await r.ensure("b/main.jsonl");
		expect(files()).toEqual([r.at("b/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		// A's latch detects Worker1 moved and re-scans, restoring it without touching Worker2.
		await r.ensure("a/main.jsonl");
		expect(files()).toEqual([r.at("a/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		expect(r.registry.get("Worker1")?.status).toBe("parked");
		expect(r.scans("a/main.jsonl")).toBe(2);
		// A's restored latch is valid again.
		await r.ensure("a/main.jsonl");
		expect(r.scans("a/main.jsonl")).toBe(2);
		// B's latch is stale again; revisiting B refreshes it, still leaving Worker2 on A.
		await r.ensure("b/main.jsonl");
		expect(files()).toEqual([r.at("b/main/Worker1.jsonl"), r.at("a/main/Worker2.jsonl")]);
		expect(r.scans("b/main.jsonl")).toBe(2);
	}, 10_000);

	it("keeps a settled latch through a vanished transcript but re-scans once its restored ref was released", async () => {
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
		await r.ensure("main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("main/Worker.jsonl"));

		// The ref's id+file identity is intact even though the transcript is gone.
		await fsp.rm(r.at("main/Worker.jsonl"));
		await r.ensure("main.jsonl");
		expect(r.scans("main.jsonl")).toBe(1);

		await Bun.write(r.at("main/Worker.jsonl"), transcript());
		expect(r.registry.unregister("Worker")).toBe(true);
		await r.ensure("main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("main/Worker.jsonl"));
		expect(r.scans("main.jsonl")).toBe(2);
	}, 10_000);

	// chmod does not restrict root, and Windows has no POSIX mode bits.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"re-scans a root whose transcript directory could not be read",
		async () => {
			const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
			const scanDir = r.at("main");
			// The storage listing reads an unreadable directory as empty. The scan must still fail, so the latch
			// drops instead of settling an empty roster that a later call would reuse.
			await fsp.chmod(scanDir, 0o000);
			try {
				expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
				expect(r.registry.get("Worker")).toBeUndefined();
			} finally {
				await fsp.chmod(scanDir, 0o755);
			}
			await r.ensure("main.jsonl");
			expect(r.fileOf("Worker")).toBe(r.at("main/Worker.jsonl"));
			expect(r.scans("main.jsonl")).toBe(2);
		},
		10_000,
	);

	it("keeps a settled latch valid for a tombstoned transcript", async () => {
		const r = await roster({
			"main.jsonl": `${header("main")}\n`,
			"main/Worker.jsonl": transcript(),
			"main/Worker.jsonl.tombstone": "",
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")).toMatchObject({ status: "aborted", sessionFile: r.at("main/Worker.jsonl") });
		await r.ensure("main.jsonl");
		expect(r.scans("main.jsonl")).toBe(1);
	}, 10_000);

	it("retries a supersession refresh whose scan failed", async () => {
		const r = await roster(TWO_ROOTS);
		let failChildA = false;
		const statFault = spyOnStatFault(r.at("a/main/Worker.jsonl"), "EACCES", () => failChildA);
		await r.ensure("a/main.jsonl");
		await r.ensure("b/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));

		// A's refresh faults and drops the latch: B's ref stays current and the failure stays retryable.
		failChildA = true;
		await r.ensure("a/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
		expect(r.scans("a/main.jsonl")).toBe(2);
		expect(statFault.fired).toBe(1);
		failChildA = false;
		await r.ensure("a/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("a/main/Worker.jsonl"));
		expect(r.scans("a/main.jsonl")).toBe(3);
	}, 10_000);
});
