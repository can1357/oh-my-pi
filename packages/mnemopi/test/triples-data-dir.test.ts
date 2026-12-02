import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { defaultTripleDbPath, TripleStore } from "@oh-my-pi/pi-mnemopi/core/triples";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closing, env } from "./helpers/Umnemopi2";

describe("TripleStore default data-directory handling", () => {
	it.each([true, false])("uses the configured directory, migrating when legacy data exists: %s", withLegacy => {
		using root = TempDir.createSync();
		const legacy = root.join("home", ".hermes", "mnemopi", "data", "triples.db");
		const expected = root.join("configured-data", "triples.db");
		using _settings = env({ HOME: root.join("home"), MNEMOPI_DATA_DIR: root.join("configured-data") });
		if (withLegacy) {
			using store = closing(new TripleStore(legacy));
			store.add("legacy-subject", "legacy-predicate", "legacy-object", { validFrom: "2026-05-08" });
		}
		using store = closing(new TripleStore());
		expect(store.dbPath).toBe(expected);
		expect(defaultTripleDbPath()).toBe(expected);
		expect(fs.existsSync(expected)).toBe(true);
		expect(fs.existsSync(legacy)).toBe(withLegacy);
		expect(store.query({ subject: "legacy-subject" }).map(row => row.object)).toEqual(
			withLegacy ? ["legacy-object"] : [],
		);
	});

	it("supports single-current-truth CRUD and historical queries", () => {
		using root = TempDir.createSync();
		using store = closing(new TripleStore(root.join("triples.db")));
		const first = store.add("Maya", "assigned_to", "auth-migration", {
			validFrom: "2026-01-15",
			source: "stated",
		});
		const second = store.add("Maya", "assigned_to", "billing", {
			validFrom: "2026-03-01",
			source: "stated",
			confidence: 0.9,
		});
		expect(second).toBeGreaterThan(first);
		expect(
			store.query({ subject: "Maya", predicate: "assigned_to", asOf: "2026-02-01" }).map(row => row.object),
		).toEqual(["auth-migration"]);
		expect(store.query("Maya", "assigned_to", null, "2026-04-01").map(row => row.object)).toEqual(["billing"]);
		expect(store.queryByPredicate("assigned_to", "billing").map(row => row.subject)).toEqual(["Maya"]);
		expect(store.getDistinctObjects("assigned_to")).toEqual(["auth-migration", "billing"]);
		expect(store.exportAll()).toHaveLength(2);
	});
});
