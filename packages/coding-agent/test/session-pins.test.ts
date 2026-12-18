import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	loadPinnedSessionIds,
	setSessionPinned,
	sortPinnedFirst,
	toggleSessionPin,
} from "@oh-my-pi/pi-coding-agent/session/session-pins";

describe("session-pins", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-pins-test-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("returns an empty set when the pins file is missing or corrupt", async () => {
		expect((await loadPinnedSessionIds(tempDir)).size).toBe(0);
		await Bun.write(path.join(tempDir, "session-pins.json"), "invalid json {");
		expect((await loadPinnedSessionIds(tempDir)).size).toBe(0);
	});

	it("toggles pin state and persists to disk", async () => {
		expect(await toggleSessionPin("a", tempDir)).toBe(true);
		expect(await toggleSessionPin("b", tempDir)).toBe(true);
		expect(await loadPinnedSessionIds(tempDir)).toEqual(new Set(["a", "b"]));
		expect(await toggleSessionPin("a", tempDir)).toBe(false);
		expect(await loadPinnedSessionIds(tempDir)).toEqual(new Set(["b"]));
	});

	it("sets an explicit pin state instead of toggling when repeated", async () => {
		await setSessionPinned("kept", true, tempDir);
		await setSessionPinned("s", true, tempDir);
		await setSessionPinned("s", true, tempDir);
		expect(await loadPinnedSessionIds(tempDir)).toEqual(new Set(["kept", "s"]));

		await setSessionPinned("s", false, tempDir);
		await setSessionPinned("s", false, tempDir);
		expect(await loadPinnedSessionIds(tempDir)).toEqual(new Set(["kept"]));
	});

	it("sorts pinned sessions first while preserving relative recency order", () => {
		const all = ["s1", "s2", "s3", "s4"].map((id, i): SessionInfo => ({
			id,
			path: `/${id}`,
			cwd: "/cwd",
			created: new Date(1000),
			modified: new Date(4000 - i * 1000),
			messageCount: 1,
			size: 100,
			firstMessage: id,
			allMessagesText: id,
		}));
		expect(sortPinnedFirst(all, new Set(["s3", "s1"])).map(s => s.id)).toEqual(["s1", "s3", "s2", "s4"]);
		expect(sortPinnedFirst(all, new Set())).toEqual(all);
		expect(sortPinnedFirst(all, new Set(["unknown-id"]))).toEqual(all);
	});

	it("keeps every pin when many toggles race concurrently", async () => {
		// Regression: unlocked load-modify-write let overlapping toggles drop each other's pins.
		const ids = Array.from({ length: 24 }, (_, i) => `session-race-${i}`);
		await Promise.all(ids.map(id => toggleSessionPin(id, tempDir)));
		expect(await loadPinnedSessionIds(tempDir)).toEqual(new Set(ids));
	});

	it("never exposes a truncated pins file while writes are in flight", async () => {
		// Regression: in-place truncating writes could strand a torn file. The sampler reads
		// concurrently with the toggles; every observed state must parse or be absent.
		const ids = Array.from({ length: 12 }, (_, i) => `session-torn-${i}`);
		const pinsFile = path.join(tempDir, "session-pins.json");
		let settledCount = 0;
		const toggles = ids.map(id =>
			toggleSessionPin(id, tempDir).finally(() => {
				settledCount++;
			}),
		);
		let samples = 0;
		const sampler = (async () => {
			while (settledCount < toggles.length) {
				try {
					JSON.parse(await fs.readFile(pinsFile, "utf-8"));
					samples++;
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				}
			}
		})();
		await Promise.all([sampler, ...toggles]);
		expect(samples).toBeGreaterThan(0);
		expect((JSON.parse(await fs.readFile(pinsFile, "utf-8")) as string[]).length).toBe(ids.length);
		expect((await fs.readdir(tempDir)).some(f => f.endsWith(".tmp"))).toBe(false);
	});
});
