import { withDb } from "./helpers/Umnemopi1";
import { afterEach, describe, expect, it, vi } from "bun:test";

afterEach(() => {
	vi.restoreAllMocks();
});
describe("VeracityConsolidator sibling write methods", () => {
	it("resolve_conflict has first-writer-wins semantics", () => {
		withDb((_path, cons) => {
			cons.consolidateFact("Alice", "is", "engineer", "stated", "src_a");
			cons.consolidateFact("Alice", "is", "manager", "inferred", "src_b");
			const conflict = cons.getConflicts()[0];
			if (conflict === undefined) throw new Error("expected Alice conflict");

			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			cons.resolveConflict(conflict.id, conflict.fact_a_id);
			cons.resolveConflict(conflict.id, conflict.fact_b_id);
			expect(warnSpy).toHaveBeenCalledTimes(1);
			expect(warnSpy.mock.calls[0]?.[0]).toContain("already resolved");

			const facts = cons.conn
				.query("SELECT id, superseded_by FROM consolidated_facts WHERE subject = 'Alice'")
				.all() as Array<{ id: string; superseded_by: string | null }>;
			expect(facts.filter(row => row.superseded_by !== null)).toHaveLength(1);
			const conflictRow = cons.conn.query("SELECT resolution FROM conflicts WHERE id = ?").get(conflict.id) as {
				resolution: string | null;
			};
			expect(conflictRow.resolution).toBe(`superseded_by_${conflict.fact_a_id}`);
		});
	});

	it("_serialized_write commits, rolls back, and respects caller-owned transactions", () => {
		withDb((_path, cons) => {
			cons.serializedWrite(() => {
				cons.conn.run(`
					INSERT INTO consolidated_facts
					(id, subject, predicate, object, confidence, mention_count, first_seen, last_seen, sources_json, veracity)
					VALUES ('cf_committed', 's', 'p', 'o', 0.5, 1, datetime('now'), datetime('now'), '[]', 'stated')
				`);
			});
			expect(cons.conn.query("SELECT id FROM consolidated_facts WHERE id = 'cf_committed'").get()).not.toBeNull();

			expect(() =>
				cons.serializedWrite(() => {
					cons.conn.run(`
						INSERT INTO consolidated_facts
						(id, subject, predicate, object, confidence, mention_count, first_seen, last_seen, sources_json, veracity)
						VALUES ('cf_doomed', 's', 'p', 'doomed', 0.5, 1, datetime('now'), datetime('now'), '[]', 'stated')
					`);
					throw new Error("simulated mid-write failure");
				}),
			).toThrow("simulated");
			expect(cons.conn.query("SELECT id FROM consolidated_facts WHERE id = 'cf_doomed'").get()).toBeNull();

			cons.conn.exec("BEGIN");
			try {
				cons.serializedWrite(() => {
					cons.conn.run(`
						INSERT INTO consolidated_facts
						(id, subject, predicate, object, confidence, mention_count, first_seen, last_seen, sources_json, veracity)
						VALUES ('cf_nested', 's', 'p', 'nested', 0.5, 1, datetime('now'), datetime('now'), '[]', 'stated')
					`);
				});
				cons.conn.exec("ROLLBACK");
			} catch (error) {
				cons.conn.exec("ROLLBACK");
				throw error;
			}
			expect(cons.conn.query("SELECT id FROM consolidated_facts WHERE id = 'cf_nested'").get()).toBeNull();
		});
	});
});
