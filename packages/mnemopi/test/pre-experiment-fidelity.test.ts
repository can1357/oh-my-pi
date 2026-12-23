import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { owned as closing } from "./helpers/Umnemopi1";

it("returns the lexical match over a high-importance distraction without extraction or vectors", async () => {
	using beam = closing(
		new BeamMemory({
			dbPath: ":memory:",
			config: { localLlmEnabled: false, vecWeight: 0, ftsWeight: 1, importanceWeight: 0 },
		}),
	);
	const options = { source: "fixture", extract: false, extractEntities: false };
	const exact = beam.remember("cedar backup target is vault-seven", { ...options, importance: 0.1 });
	beam.remember("cedar backup target is stale-vault", { ...options, importance: 1 });
	const [hit] = await beam.recall("cedar backup target vault-seven", 2);
	expect(hit).toMatchObject({ id: exact, dense_score: 0 });
	expect(hit?.fts_score ?? 0).toBeGreaterThan(0);
});

it.each([
	["unknown", "true"],
	["true", "unknown"],
] as const)("keeps stronger veracity after duplicate ingest (%s then %s)", (previous, next) => {
	using beam = closing(new BeamMemory({ dbPath: ":memory:" }));
	const content = "same content reasserted with a different signal";
	const id = beam.remember(content, { source: "conversation", veracity: previous });
	beam.remember(content, { source: "conversation", veracity: next });
	expect(beam.db.query("SELECT veracity FROM working_memory WHERE id = ?").get(id)).toEqual({ veracity: "true" });
});
