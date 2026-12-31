import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, resolveRosterRoot } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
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

/** Writes `files` (relative to a temp dir), records every directory a scan lists, and returns roster probes. */
async function roster(files: Record<string, string>) {
	const dir = await tempDir("omp-roster-");
	const at = (file: string) => path.join(dir, file);
	for (const file in files) await Bun.write(at(file), files[file]);
	const readdirs: string[] = [];
	const realReaddir = fsp.readdir;
	vi.spyOn(fs.promises, "readdir").mockImplementation((async (target: fs.PathLike) => {
		readdirs.push(String(target));
		return realReaddir(target, { withFileTypes: true });
	}) as unknown as typeof fsp.readdir);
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
	await cleanupTempDirs();
});

it("uses the main transcript fallback with an explicit filesystem backend", async () => {
	const r = await roster(TWO_ROOTS);
	r.registry.register({
		id: MAIN_AGENT_ID,
		displayName: MAIN_AGENT_ID,
		kind: "main",
		session: null,
		sessionFile: r.at("a/main/Worker.jsonl"),
	});

	expect(await resolveRosterRoot(r.registry, undefined, new FileSessionStorage())).toBe(r.at("a/main.jsonl"));
	expect(r.scans("a/main.jsonl")).toBe(0);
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

describe("persisted roster refresh of the root's Vibe children", () => {
	const vibeSpawn = (id: string) =>
		JSON.stringify({
			type: "custom",
			customType: "vibe-session-lifecycle",
			id: `spawn-${id}`,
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
				createdAt: 1,
			},
		});
	const filler = (length: number) =>
		JSON.stringify({
			type: "message",
			id: "long",
			parentId: null,
			timestamp: "2026-08-25T10:00:03.000Z",
			message: { role: "user", content: [{ type: "text", text: "x".repeat(length) }] },
		});
	const HEADER_LINE = `${header("main")}\n`;
	/** Filler text that starts the line after it 32 bytes before the end of the scan's first 1 MiB read. */
	const FILLER_TEXT = 1024 * 1024 - 32 - HEADER_LINE.length - filler(0).length - 1;

	/** Counts the bytes every `FileHandle` reads from here on, however its reader opened it; `file` only supplies the prototype. */
	async function watchReads(file: string): Promise<() => Promise<number>> {
		const probe = await fsp.open(file);
		const proto: fs.promises.FileHandle = Object.getPrototypeOf(probe);
		await probe.close();
		const read = vi.spyOn(proto, "read");
		return async () => {
			let bytes = 0;
			for (const result of read.mock.results) bytes += ((await result.value) as { bytesRead: number }).bytesRead;
			return bytes;
		};
	}

	/** A root whose Vibe spawn record crosses a read boundary, and a live `Worker` the first scan records as this root's, already scanned. */
	async function scannedRoot() {
		const r = await roster({
			"main.jsonl": `${HEADER_LINE}${filler(FILLER_TEXT)}\n${vibeSpawn("EarlyVibe")}\n`,
			"main/Worker.jsonl": transcript(),
			"main/EarlyVibe.jsonl": transcript(),
		});
		r.registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: r.at("main/Worker.jsonl"),
			status: "running",
		});
		await r.ensure("main.jsonl");
		expect(r.registry.get("EarlyVibe")).toBeUndefined();
		await Bun.write(r.at("main/LateVibe.jsonl"), transcript());
		return r;
	}

	it("reads only what the root appended when a finished subagent's refresh rescans it", async () => {
		const r = await scannedRoot();
		// The session loader reads a record spread over several lines, with its tag spelled through escapes.
		const late = JSON.stringify(JSON.parse(vibeSpawn("LateVibe")), null, 2);
		await fsp.appendFile(
			r.at("main.jsonl"),
			`${late.replace("vibe-session-lifecycle", "vibe\\u002dsession-lifecycle")}\n`,
		);
		const bytesRead = await watchReads(r.at("main.jsonl"));
		// The one-shot worker finishes: the next refresh rescans the root's tree to park its transcript.
		r.registry.unregister("Worker");
		await r.ensure("main.jsonl");

		expect(r.scans("main.jsonl")).toBe(2);
		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("EarlyVibe")).toBeUndefined();
		expect(r.registry.get("LateVibe")).toBeUndefined();
		expect(await bytesRead()).toBeLessThan(FILLER_TEXT);
	});

	it("reads a root replaced by a rename afresh", async () => {
		const r = await scannedRoot();
		// A rewrite of the same length and ending moves a spawn record before where the last scan stopped reading.
		const late = vibeSpawn("LateVibe");
		const staged = r.at("main.jsonl.tmp");
		await Bun.write(
			staged,
			`${HEADER_LINE}${late}\n${filler(FILLER_TEXT - late.length - 1)}\n${vibeSpawn("EarlyVibe")}\n`,
		);
		await fsp.rename(staged, r.at("main.jsonl"));
		r.registry.unregister("Worker");
		await r.ensure("main.jsonl");

		expect(r.registry.get("Worker")?.status).toBe("parked");
		expect(r.registry.get("EarlyVibe")).toBeUndefined();
		expect(r.registry.get("LateVibe")).toBeUndefined();
	});
});
