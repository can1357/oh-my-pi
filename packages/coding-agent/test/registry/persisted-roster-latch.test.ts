import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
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
/** A root transcript's record of a Vibe child spawn: `<id>.jsonl` is the Vibe runtime's, not a parked subagent's. */
const vibeSpawnRecord = (id: string) =>
	JSON.stringify({
		type: "custom",
		customType: "vibe-session-lifecycle",
		id: `vibe-spawn-${id}`,
		parentId: null,
		timestamp: "2026-08-25T10:00:02.000Z",
		data: {
			version: 1,
			ownerId: "Main",
			parentSessionId: "main",
			action: "spawn",
			id,
			cli: "fast",
			agent: "sonic",
			childSessionFile: `${id}.jsonl`,
			createdAt: 0,
		},
	});

/** Fails (`code`) or holds (`gate`) `fs.promises.stat` on `file` while `active()` holds. */
function spyOnStat(file: string, fault: { code?: string; gate?: Promise<void>; active?: () => boolean }): void {
	const realStat = fsp.stat;
	vi.spyOn(fs.promises, "stat").mockImplementation((async (target: fs.PathLike) => {
		if (target === file && (fault.active?.() ?? true)) {
			if (fault.code) throw Object.assign(new Error(`${fault.code}: ${file}`), { code: fault.code });
			await fault.gate;
		}
		return realStat(target);
	}) as typeof fs.promises.stat);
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

/** Milliseconds each directory listing takes in {@link roster}, as on a slow disk; 0 unless a test sets it. */
let listingDelayMs = 0;

/** Writes `files` (relative to a temp dir), records every directory a scan lists, and returns roster probes. */
async function roster(files: Record<string, string>) {
	const dir = await tempDir("omp-roster-");
	const at = (file: string) => path.join(dir, file);
	for (const file in files) await Bun.write(at(file), files[file]);
	const readdirs: string[] = [];
	const realReaddirSync = fs.readdirSync;
	vi.spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		readdirs.push(String(target));
		const end = performance.now() + listingDelayMs;
		while (performance.now() < end) {}
		return realReaddirSync(target, options as never);
	}) as unknown as typeof fs.readdirSync);
	const registry = new AgentRegistry();
	return {
		at,
		registry,
		ensure: (root: string) => ensurePersistedRoster(registry, at(root)),
		/** How many times the scan listed `root`'s transcript dir (`<root>` minus `.jsonl`). */
		scans: (root: string) => readdirs.filter(target => target === at(root).slice(0, -".jsonl".length)).length,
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
	listingDelayMs = 0;
	await cleanupTempDirs();
});

describe("persisted roster metadata fault settling", () => {
	it("settles an eager stat fault instead of leaving a rejecting promise pending", async () => {
		// The metadata read streams many chunks while the stat fault is immediate.
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": SLOW });
		spyOnStat(r.at("main/Worker.jsonl"), { code: "EMFILE" });
		const unhandled = captureUnhandledRejections();
		try {
			expect(await r.ensure("main.jsonl")).toBe(r.at("main.jsonl"));
		} finally {
			expect(unhandled()).toEqual([]);
		}
	}, 10_000);

	it("degrades gracefully and stays retryable when the stream and the stat fail together", async () => {
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
		const childFile = r.at("main/Worker.jsonl");
		spyOnStat(childFile, { code: "EMFILE" });
		// The stream-open error fires before the stat result is consumed.
		const realBunFile = Bun.file;
		vi.spyOn(Bun, "file").mockImplementation((target: string | URL | Uint8Array | ArrayBufferLike | number) => {
			if (target !== childFile) return realBunFile(target as string | URL);
			return {
				exists: async () => false,
				stream: () => {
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
		} finally {
			expect(unhandled()).toEqual([]);
		}
	}, 10_000);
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
		const childBGate = Promise.withResolvers<void>();
		spyOnStat(r.at("b/main/Worker.jsonl"), { gate: childBGate.promise });
		const pA = r.ensure("a/main.jsonl");
		const pB = r.ensure("b/main.jsonl");
		await pA;
		childBGate.resolve();
		await pB;

		// The later scan's registration is the current one, and B's latch settled with it.
		expect(r.registry.get("Worker")).toMatchObject({ sessionFile: r.at("b/main/Worker.jsonl"), status: "parked" });
		await r.ensure("b/main.jsonl");
		expect(r.scans("b/main.jsonl")).toBe(1);
	}, 10_000);

	it("keeps the scan queue moving after a failed root scan", async () => {
		const r = await roster(TWO_ROOTS);
		spyOnStat(r.at("a/main/Worker.jsonl"), { code: "EACCES" });

		expect(await Promise.all([r.ensure("a/main.jsonl"), r.ensure("b/main.jsonl")])).toEqual([
			r.at("a/main.jsonl"),
			r.at("b/main.jsonl"),
		]);
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
		// A's failed scan dropped its latch: a retry re-scans A.
		await r.ensure("a/main.jsonl");
		expect(r.scans("a/main.jsonl")).toBe(2);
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

	it("awaits filesystem calls in a rescan only for the transcripts it restores", async () => {
		const r = await roster({
			"main.jsonl": `${header("main")}\n`,
			"main/Worker.jsonl": transcript(),
			"main/Lead.jsonl": transcript("lead"),
			"main/Lead/Lead.Helper.jsonl": transcript("helper"),
		});
		await r.ensure("main.jsonl");
		expect(r.fileOf("Lead.Helper")).toBe(r.at("main/Lead/Lead.Helper.jsonl"));
		// Each awaited filesystem call is at least one event-loop turn. A rescan
		// follows each release of a restored ref (each time a subagent that is
		// not kept alive ends), and in a busy process with thousands of
		// transcripts one that awaited calls for every transcript and directory
		// took minutes, while every agent:// and history:// read, every message
		// to a parked agent and every subagent start waited for it.
		const awaited: string[] = [];
		const realReaddir = fsp.readdir;
		vi.spyOn(fs.promises, "readdir").mockImplementation(((target: fs.PathLike, options?: unknown) => {
			awaited.push(String(target));
			return realReaddir(target, options as never);
		}) as unknown as typeof fsp.readdir);
		const realAccess = fsp.access;
		vi.spyOn(fs.promises, "access").mockImplementation((target: fs.PathLike, mode?: number) => {
			awaited.push(String(target));
			return realAccess(target, mode);
		});
		// Written after the first scan: the rescan still finds them.
		await Bun.write(r.at("main/Late.jsonl"), transcript("late"));
		await Bun.write(r.at("main/Worker/Worker.Child.jsonl"), transcript("child"));
		expect(r.registry.unregister("Worker")).toBe(true);
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")).toMatchObject({ status: "parked", sessionFile: r.at("main/Worker.jsonl") });
		expect(r.registry.get("Late")).toMatchObject({ status: "parked", sessionFile: r.at("main/Late.jsonl") });
		expect(r.registry.get("Worker.Child")).toMatchObject({
			status: "parked",
			sessionFile: r.at("main/Worker/Worker.Child.jsonl"),
			parentId: "Worker",
		});
		expect(r.fileOf("Lead.Helper")).toBe(r.at("main/Lead/Lead.Helper.jsonl"));
		// Lead and Lead.Helper are registered and unchanged: nothing is awaited for them.
		expect(awaited.filter(target => target.includes(`${path.sep}Lead`))).toEqual([]);
		expect(awaited.length).toBeGreaterThan(0);
	}, 10_000);

	it("honors a Vibe spawn record the root transcript gained after an earlier read", async () => {
		const r = await roster({ "main.jsonl": `${header("main")}\n`, "main/Worker.jsonl": transcript() });
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")?.status).toBe("parked");
		// A Vibe child spawned after that read: its transcript is the Vibe
		// runtime's, never a parked subagent's.
		fs.appendFileSync(r.at("main.jsonl"), `${vibeSpawnRecord("Pair")}\n`);
		await Bun.write(r.at("main/Pair.jsonl"), transcript("pair"));
		expect(r.registry.unregister("Worker")).toBe(true);
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("Pair")).toBeUndefined();
	}, 10_000);

	it("reads a root transcript rewritten past its last read again from its start", async () => {
		const note = (bytes: number) =>
			JSON.stringify({ type: "custom", customType: "note", id: "n", data: "x".repeat(bytes) });
		const r = await roster({
			"main.jsonl": `${header("main")}\n${note(2000)}\n`,
			"main/Worker.jsonl": transcript(),
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")?.status).toBe("parked");
		// A whole-file rewrite (pruning, a header change) shortens an earlier
		// line, and the file grows past the last read's offset again: the
		// offset now falls inside the spawn record, which a read from there
		// would skip as a broken line.
		await Bun.write(r.at("main.jsonl"), `${header("main")}\n${note(1900)}\n${vibeSpawnRecord("Pair")}\n`);
		await Bun.write(r.at("main/Pair.jsonl"), transcript("pair"));
		expect(r.registry.unregister("Worker")).toBe(true);
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("Pair")).toBeUndefined();
	}, 10_000);

	it("yields to the event loop only after running 16 ms without awaiting", async () => {
		const files: Record<string, string> = { "main.jsonl": `${header("main")}\n` };
		for (let index = 0; index < 64; index++) files[`main/Worker${index}.Child.jsonl`] = transcript(`w${index}`);
		const r = await roster(files);
		// Each transcript the scan registers awaits reads, and in a busy process
		// each awaited read lasts a whole event-loop turn: here 20 ms. An awaited
		// read already gives the loop its turn, so a yield after it only costs
		// another, as did a yield for every 16 transcripts.
		const realAccess = fsp.access;
		vi.spyOn(fs.promises, "access").mockImplementation(async (target: fs.PathLike, mode?: number) => {
			await new Promise(resolve => setTimeout(resolve, 20));
			return realAccess(target, mode);
		});
		const realSleep = Bun.sleep;
		let yields = 0;
		vi.spyOn(Bun, "sleep").mockImplementation((ms: number | Date) => {
			if (ms === 0) yields++;
			return realSleep(ms);
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker63.Child")?.status).toBe("parked");
		expect(yields).toBeLessThanOrEqual(2);
	}, 30_000);

	it("lets a timer run during a rescan of many small registered directories", async () => {
		const files: Record<string, string> = { "main.jsonl": `${header("main")}\n` };
		for (let index = 0; index < 40; index++) {
			files[`main/Lead${index}.jsonl`] = transcript(`lead${index}`);
			files[`main/Lead${index}/Lead${index}.Helper.jsonl`] = transcript(`helper${index}`);
		}
		const r = await roster(files);
		await r.ensure("main.jsonl");
		expect(r.registry.get("Lead39.Helper")?.status).toBe("parked");
		// Every ref is registered, so the rescan awaits no read; each directory
		// takes 1 ms here. A clock that started again in each directory, or
		// after each child directory, never reached 16 ms, and the walk held the
		// event loop for all 41 directories.
		listingDelayMs = 1;
		let scanning = true;
		let ranDuringScan = false;
		setTimeout(() => {
			ranDuringScan = scanning;
		}, 0);
		await registerPersistedSubagents(r.registry, r.at("main.jsonl"), { hydrateHistory: false });
		scanning = false;
		expect(ranDuringScan).toBe(true);
	}, 20_000);

	it("reads a root transcript rewritten in place with the same length again from its start", async () => {
		const note = (bytes: number) =>
			JSON.stringify({ type: "custom", customType: "note", id: "n", data: "x".repeat(bytes) });
		const tail = note(200);
		const spawn = vibeSpawnRecord("Pair");
		// `note(spawn.length + 101)` is as long as the spawn record, a newline and `note(100)`.
		const r = await roster({
			"main.jsonl": `${header("main")}\n${note(spawn.length + 101)}\n${tail}\n`,
			"main/Worker.jsonl": transcript(),
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")?.status).toBe("parked");
		// Rewritten in place (same file, same length, same last line): a spawn
		// record now sits before every byte an earlier read covered.
		const before = fs.statSync(r.at("main.jsonl"));
		fs.writeFileSync(r.at("main.jsonl"), `${header("main")}\n${spawn}\n${note(100)}\n${tail}\n`);
		const after = fs.statSync(r.at("main.jsonl"));
		expect([after.ino, after.size]).toEqual([before.ino, before.size]);
		await Bun.write(r.at("main/Pair.jsonl"), transcript("pair"));
		expect(r.registry.unregister("Worker")).toBe(true);
		await r.ensure("main.jsonl");
		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("Pair")).toBeUndefined();
	}, 10_000);

	it("honors a Vibe spawn record that ends the root transcript without a newline", async () => {
		const r = await roster({
			"main.jsonl": `${header("main")}\n${vibeSpawnRecord("Pair")}`,
			"main/Pair.jsonl": transcript("pair"),
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("Pair")).toBeUndefined();
	}, 10_000);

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
		spyOnStat(r.at("a/main/Worker.jsonl"), { code: "EACCES", active: () => failChildA });
		await r.ensure("a/main.jsonl");
		await r.ensure("b/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));

		// A's refresh faults and drops the latch: B's ref stays current and the failure stays retryable.
		failChildA = true;
		await r.ensure("a/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("b/main/Worker.jsonl"));
		expect(r.scans("a/main.jsonl")).toBe(2);
		failChildA = false;
		await r.ensure("a/main.jsonl");
		expect(r.fileOf("Worker")).toBe(r.at("a/main/Worker.jsonl"));
		expect(r.scans("a/main.jsonl")).toBe(3);
	}, 10_000);
});
