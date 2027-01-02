import { constants, Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useRegistryFixture, writeProviders } from "./helpers/t-model-3";

const fx = useRegistryFixture("catalog-save-");
const databases = () =>
	["models.db", "models-catalog.db"].map(name => fx.dir.join(name)).filter(file => fs.existsSync(file));

/** Waits until a composed catalog whose sources were read at `since` or later is on disk. */
async function savedSince(since: number): Promise<void> {
	for (;;) {
		for (const file of databases()) {
			try {
				using db = new Database(file, constants.SQLITE_OPEN_READONLY);
				const row = db.query<{ created_at: number }, []>("SELECT created_at FROM composed_catalog").get();
				if (row && row.created_at >= since) return;
			} catch {
				// Still being created, or a database without the catalog.
			}
		}
		await Bun.sleep(10);
	}
}

test("composing the catalog does not wait for another process that holds the database lock", async () => {
	const config = fx.dir.join("models.yml");
	const open = async (revision: number) => {
		await writeProviders(config, { anthropic: { baseUrl: `https://revision-${revision}.invalid/v1` } });
		return new ModelRegistry(fx.auth, config, { settings: Settings.isolated() });
	};
	const firstAt = Date.now();
	(await open(0)).getAll("all");
	await savedSince(firstAt);

	const peers = databases().map(file => new Database(file));
	for (const peer of peers) peer.run("BEGIN IMMEDIATE");
	// Each changed config composes and saves again. A busy machine can delay one round, but a save on
	// this thread makes every round wait the whole second of the model cache's busy timeout.
	let blockedMs = Number.POSITIVE_INFINITY;
	let lastAt = 0;
	try {
		for (let revision = 1; revision <= 3; revision++) {
			lastAt = Date.now();
			const registry = await open(revision);
			const startedAt = performance.now();
			registry.getAll("all");
			blockedMs = Math.min(blockedMs, performance.now() - startedAt);
		}
	} finally {
		for (const peer of peers) {
			peer.run("ROLLBACK");
			peer.close();
		}
	}
	expect(blockedMs).toBeLessThan(700);
	await savedSince(lastAt);
}, 20_000);
