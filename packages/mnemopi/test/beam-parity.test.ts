import { TempDir } from "@oh-my-pi/pi-utils";
import { environment, owned } from "./helpers/Umnemopi1";
import { describe, expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";

const WEIGHT_ENV = {
	MNEMOPI_STATED_WEIGHT: undefined,
	MNEMOPI_INFERRED_WEIGHT: undefined,
	MNEMOPI_TOOL_WEIGHT: undefined,
	MNEMOPI_IMPORTED_WEIGHT: undefined,
	MNEMOPI_UNKNOWN_WEIGHT: undefined,
};

describe("Beam TS parity integration", () => {
	it("constructs on string DB paths, creates parents, remembers, and recalls from an isolated file DB", async () => {
		using dir = TempDir.createSync();
		const dbPath = dir.join("nested", "beam.db");
		using beam = owned(new BeamMemory({ sessionId: "path-coercion", dbPath }));
		const id = beam.remember("Prefers Neovim for editing", {
			source: "preference",
			importance: 0.9,
			veracity: "stated",
		});
		expect(id.length).toBeGreaterThan(0);
		expect(beam.getContext(5)).toMatchObject([{ id, content: "Prefers Neovim for editing", source: "preference" }]);
		const recalled = await beam.recall("Neovim editing", 5);
		expect(recalled.some(row => row.id === id && row.tier === "working")).toBe(true);
	});

	it("rememberBatch performs always-on enrichment for every row and keeps per-row source annotations", () => {
		using beam = owned(new BeamMemory({ sessionId: "batch-enrichment", dbPath: ":memory:" }));

		const ids = beam.rememberBatch([
			{ content: "Alice deployed the service", source: "document" },
			{ content: "Bob filed a bug", source: "conversation" },
			{ content: "Carol approved the plan", source: "email" },
		]);
		expect(ids).toHaveLength(3);
		const [documentId, , emailId] = ids;
		for (const id of ids) {
			const kinds = beam.db.query("SELECT kind FROM annotations WHERE memory_id = ?").all(id);
			expect(kinds).toContainEqual({ kind: "occurred_on" });
		}
		const sourceRows = beam.db
			.query("SELECT memory_id, value FROM annotations WHERE kind = 'has_source' ORDER BY value")
			.all() as { memory_id: string; value: string }[];
		expect(sourceRows).toEqual([
			{ memory_id: documentId, value: "document" },
			{ memory_id: emailId, value: "email" },
		]);
	});

	it("rememberBatch threads veracity into storage and recall scoring", async () => {
		using _env = environment(WEIGHT_ENV);
		using beam = owned(new BeamMemory({ sessionId: "veracity", dbPath: ":memory:" }));

		const token = "veraxxxordtest";
		for (const label of ["stated", "unknown", "inferred", "imported", "tool"] as const) {
			beam.rememberBatch([{ content: `${token} ${label} tagged content`, source: "test" }], {
				veracity: label,
			});
		}
		const results = await beam.recall(token, 20);
		expect(results.map(row => row.veracity)).toEqual(["stated", "unknown", "inferred", "imported", "tool"]);
		for (let i = 1; i < results.length; i++)
			expect(results[i - 1]?.score ?? 0).toBeGreaterThan(results[i]?.score ?? 1);
	});
});
