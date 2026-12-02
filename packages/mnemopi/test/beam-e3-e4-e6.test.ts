import { describe, expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { TripleStore } from "@oh-my-pi/pi-mnemopi/core/triples";
import { TempDir } from "@oh-my-pi/pi-utils";
import { environment, owned } from "./helpers/Umnemopi1";

const SESSION = "s1";
const makeBeam = (dbPath = ":memory:") => owned(new BeamMemory({ sessionId: SESSION, dbPath }));

function markOld(beam: BeamMemory): void {
	beam.db.run("UPDATE working_memory SET timestamp = ?", [new Date(Date.now() - 20 * 3600_000).toISOString()]);
}

describe("Beam E3/E4/E6 parity", () => {
	it("sleep retains source recallability, marks consolidation, and is idempotent", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: "1" });
		using root = TempDir.createSync();
		using beam = makeBeam(root.join("bank.db"));
		const ids = ["delta", "quokka", "zebra"].map(token =>
			beam.remember(`sleep marker ${token}`, { source: "conversation" }),
		);
		markOld(beam);
		expect(beam.sleep(false)).toMatchObject({ status: "consolidated", items_consolidated: ids.length });
		const marked = beam.db
			.query<{ id: string; consolidated_at: string | null }, []>("SELECT id, consolidated_at FROM working_memory")
			.all();
		expect(marked.map(row => row.id).sort()).toEqual(ids.toSorted());
		for (const row of marked) expect(Date.parse(row.consolidated_at ?? "")).toBeGreaterThan(0);
		expect((await beam.recall("quokka", 10)).map(row => [row.id, row.tier])).toContainEqual([ids[1], "working"]);
		expect(beam.sleep(false).status).toBe("no_op");
		expect(beam.db.query("SELECT COUNT(*) AS count FROM episodic_memory").get()).toEqual({ count: 1 });
	});

	it("auto-migrates legacy annotation triples once and writes a backup", async () => {
		using _settings = environment({ MNEMOPI_AUTO_MIGRATE: undefined });
		using root = TempDir.createSync();
		const dbPath = root.join("bank.db");
		{
			using triples = owned(new TripleStore(dbPath));
			triples.add("mem-1", "mentions", "Alice");
			triples.add("mem-1", "mentions", "Bob");
			triples.add("mem-2", "fact", "Some fact about mem-2");
		}
		using first = makeBeam(dbPath);
		using second = makeBeam(dbPath);
		for (const beam of [first, second]) {
			expect(
				beam.db.query("SELECT memory_id, kind, value FROM annotations ORDER BY memory_id, value").all(),
			).toEqual([
				{ memory_id: "mem-1", kind: "mentions", value: "Alice" },
				{ memory_id: "mem-1", kind: "mentions", value: "Bob" },
				{ memory_id: "mem-2", kind: "fact", value: "Some fact about mem-2" },
			]);
		}
		expect(await Bun.file(`${dbPath}.pre_e6_backup`).exists()).toBe(true);
	});

	it("deduplicates summary/source pairs before attributing recall counts", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: "1" });
		using beam = makeBeam();
		const source = beam.remember("deployment script for prod release");
		const other = beam.remember("deployment notes for staging");
		const summary = beam.consolidateToEpisodic(
			"Summary: deployment script for prod release",
			[source],
			"consolidation",
			0.5,
		);
		const hits = (await beam.recall("deployment", 2)).map(row => row.id);
		expect(hits).toHaveLength(2);
		expect(hits).toContain(other);
		expect(hits.filter(id => id === source || id === summary)).toHaveLength(1);
		const counts = beam.db
			.query(`SELECT recall_count FROM working_memory WHERE id = ?
			UNION ALL SELECT recall_count FROM episodic_memory WHERE id = ?`)
			.all(source, summary);
		expect(counts).toHaveLength(2);
		expect(counts).toContainEqual({ recall_count: 1 });
		expect(counts).toContainEqual({ recall_count: 0 });
	});
});
