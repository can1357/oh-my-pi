// Regression tests for #369: Phase 2 memory consolidation must be isolated per project working directory.
// A single global job key used to merge all projects' stage1 outputs into whichever project consolidated first.

import type { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import {
	closeMemoryDb,
	enqueueGlobalWatermark,
	listStage1OutputsForGlobal,
	normalizeScopeCwd,
	openMemoryDb,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";

/** Opens an in-memory db with one thread, stage1 output, and dirty Phase 2 job per `cwds` entry. */
function withProjects(cwds: string[], run: (db: Database) => void): void {
	const db = openMemoryDb(":memory:");
	try {
		upsertThreads(
			db,
			cwds.map((cwd, i) => ({
				id: `thread-${i}`,
				updatedAt: 1000 + i,
				rolloutPath: `/${i}.jsonl`,
				cwd,
				sourceKind: "cli",
			})),
		);
		for (const [i, cwd] of cwds.entries()) {
			db.run("INSERT INTO stage1_outputs VALUES (?, ?, ?, 'summary', null, 999)", [
				`thread-${i}`,
				1000 + i,
				`raw ${cwd}`,
			]);
			enqueueGlobalWatermark(db, 1000 + i, cwd, { forceDirtyWhenNotAdvanced: true });
		}
		run(db);
	} finally {
		closeMemoryDb(db);
	}
}
const claim = (db: Database, cwd: string, workerId = "test-worker") =>
	tryClaimGlobalPhase2Job(db, { workerId, leaseSeconds: 60, nowSec: 2000, cwd }).kind;

it("keeps stage1 outputs and Phase 2 jobs separate per project", () => {
	const [a, b] = ["/projects/alpha", "/projects/beta"];
	withProjects([a, b], db => {
		for (const cwd of [a, b]) {
			expect(listStage1OutputsForGlobal(db, 100, cwd).map(output => [output.rawMemory, output.cwd])).toEqual([
				[`raw ${cwd}`, normalizeScopeCwd(cwd)],
			]);
		}
		expect(
			db.query("SELECT job_key FROM jobs WHERE kind = 'memory_consolidate_global' ORDER BY job_key").all(),
		).toEqual([{ job_key: `global:${normalizeScopeCwd(a)}` }, { job_key: `global:${normalizeScopeCwd(b)}` }]);
		// Claiming A leaves B claimable; re-claiming A while it runs is skipped.
		expect([claim(db, a), claim(db, b), claim(db, a, "test-worker-2")]).toEqual([
			"claimed",
			"claimed",
			"skipped_running",
		]);
	});
});

// Regression for #12596: on case-insensitive filesystems (win32) the cwd casing drifts across launches while
// `encodeProjectPath` collapses both into one memory root; scope keys must fold casing too, or outputs strand
// in a sibling scope while an empty-input Phase 2 wipes the shared artifacts.
it("folds cwd casing into one scope on win32", () => {
	const original = process.platform;
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	try {
		withProjects(["C:\\Users\\Me\\Documents\\proj"], db => {
			const lower = "C:\\Users\\Me\\documents\\proj";
			expect(listStage1OutputsForGlobal(db, 100, lower)).toHaveLength(1);
			expect(claim(db, lower)).toBe("claimed");
		});
	} finally {
		Object.defineProperty(process, "platform", { value: original, configurable: true });
	}
});
