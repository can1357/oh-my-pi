import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { maximallyInformativeBinarization } from "@oh-my-pi/pi-mnemopi/core/binary-vectors";
import { closing } from "./helpers/Umnemopi2";

it.each([false, true])("invalidates vectors only when committing tier 2 degradation (dry run: %s)", dryRun => {
	using beam = closing(new BeamMemory({ dbPath: ":memory:" }));
	const original = "ORIGINAL_DETAILED_CONTEXT ".repeat(40).trim();
	const id = beam.consolidateToEpisodic(original, ["wm-1"], "test", 0.7);
	const binary = maximallyInformativeBinarization([1, -1, 1, -1]);
	beam.db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0,0,0]', 'test')", [
		id,
	]);
	beam.db.run(
		"UPDATE episodic_memory SET tier = 2, created_at = datetime('now', '-181 days'), binary_vector = ? WHERE id = ?",
		[binary, id],
	);

	const result = beam.degradeEpisodic(dryRun);
	const row = beam.db
		.query(`SELECT content, tier, binary_vector, embedding_json FROM episodic_memory
		LEFT JOIN memory_embeddings ON memory_id = id WHERE id = ?`)
		.get(id) as { content: string; tier: number; binary_vector: Uint8Array | null; embedding_json: string | null };
	if (dryRun) {
		expect(result.status).toBe("dry_run");
		expect(row).toEqual({ content: original, tier: 2, binary_vector: binary, embedding_json: "[1,0,0,0]" });
	} else {
		expect(result.tier2_to_tier3).toBe(1);
		expect(row).toMatchObject({ tier: 3, binary_vector: null, embedding_json: null });
		expect(row.content).not.toBe(original);
	}
});
