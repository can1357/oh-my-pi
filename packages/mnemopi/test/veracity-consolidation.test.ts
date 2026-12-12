import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { computeFactId, VeracityConsolidator } from "@oh-my-pi/pi-mnemopi/core/veracity-consolidation";

it("tracks single-valued contradictions and leaves the caller's database open", () => {
	using db = new Database(":memory:");
	const consolidator = new VeracityConsolidator(":memory:", db);
	const inputs = [
		["lives_in", "Paris"],
		["lives_in", "Rome"],
		["related_to", "Rust"],
		["related_to", "Go"],
	];
	for (const [index, [predicate, object]] of inputs.entries())
		consolidator.consolidateFact("Alice", predicate, object, "stated", `m${index}`);
	const conflicts = consolidator.getConflicts();
	expect(conflicts).toHaveLength(1);
	expect(conflicts[0]?.type).toBe("contradiction");
	expect([conflicts[0]?.fact_a_id, conflicts[0]?.fact_b_id].sort()).toEqual(
		[computeFactId("Alice", "lives_in", "Paris"), computeFactId("Alice", "lives_in", "Rome")].sort(),
	);
	consolidator.close();
	expect(db.query("SELECT COUNT(*) AS count FROM consolidated_facts").get()).toEqual({ count: 4 });
});
