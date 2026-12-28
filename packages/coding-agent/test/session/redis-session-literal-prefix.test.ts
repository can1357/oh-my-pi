/**
 * Redis key prefixes that contain Redis glob syntax, on a real Redis named by `OMP_TEST_REDIS_URL`.
 * Each case writes under two prefixes tagged with a new hex id and removes their keys afterwards.
 */
import { describe, expect, it } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { RedisClient } from "bun";

const redisUrl = process.env.OMP_TEST_REDIS_URL || undefined;
const dir = "/literal";
const ownFile = `${dir}/own.jsonl`;
const ownBody = "own session\n";
const neighborFile = `${dir}/neighbor.jsonl`;
const neighborBody = "neighbor session\n";

/** Delete every key that matches `pattern`, one SCAN batch at a time. */
async function deleteMatching(admin: RedisClient, pattern: string): Promise<void> {
	let cursor = "0";
	do {
		const [next, keys] = await admin.scan(cursor, "MATCH", pattern, "COUNT", "1000");
		cursor = next;
		if (keys.length > 0) await admin.del(...keys);
	} while (cursor !== "0");
}

/** Each session `storage` lists under `dir`, with the byte size it reports. */
function listing(storage: RedisSessionStorage): { path: string; size: number }[] {
	return storage.listFilesSync(dir, "*").map(path => ({ path, size: storage.statSync(path).size }));
}

describe.skipIf(!redisUrl)("RedisSessionStorage prefixes with Redis glob syntax", () => {
	// Each glob construct, with the neighbor prefix text that it matches when SCAN reads the prefix as a pattern.
	for (const [construct, lookalike] of [
		["*", "Z"],
		["?", "Z"],
		["[qa]", "q"],
		["\\", ""],
	] as const) {
		for (const scopedMetadata of [false, true]) {
			it(`keeps a project${construct}: session across refresh and imports no lookalike prefix (scopedMetadata=${scopedMetadata})`, async () => {
				const id = Bun.randomUUIDv7().replaceAll("-", "").slice(-12);
				const own = `omp-test-${id}-project${construct}:`;
				const neighbor = `omp-test-${id}-project${lookalike}:`;
				const admin = new RedisClient(redisUrl);
				try {
					const peer = await RedisSessionStorage.create({ client: admin, prefix: neighbor });
					await peer.writeText(neighborFile, neighborBody);
					const storage = await RedisSessionStorage.create({ client: admin, prefix: own, scopedMetadata });
					await storage.writeText(ownFile, ownBody);
					expect(await admin.get(`${own}file:${ownFile}`)).toBe(ownBody);

					// A scoped store reads the directory's keys again, through its own scan.
					await (scopedMetadata ? storage.refresh({ type: "directory", path: dir }) : storage.refresh());
					expect(listing(storage)).toEqual([{ path: ownFile, size: Buffer.byteLength(ownBody) }]);
					expect(await storage.readText(ownFile)).toBe(ownBody);
					expect(await admin.get(`${neighbor}file:${neighborFile}`)).toBe(neighborBody);
				} finally {
					// The id is hex, so the pattern's only glob syntax is its final `*`.
					await deleteMatching(admin, `omp-test-${id}-*`);
					admin.close();
				}
			});
		}
	}
});
