import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { type DiagnosticSummary, inspectDatabase, runDiagnostics } from "@oh-my-pi/pi-mnemopi/diagnose";
import { TempDir } from "@oh-my-pi/pi-utils";
import { owned as closing } from "./helpers/Umnemopi1";

function status(summary: DiagnosticSummary, check: string): string | undefined {
	return summary.entries.find(entry => entry.check === check)?.status;
}

function detail(summary: DiagnosticSummary, check: string): string | undefined {
	return summary.entries.find(entry => entry.check === check)?.detail;
}

describe("diagnose helpers", () => {
	it("initializes and inspects Beam schema on a temporary DB", () => {
		using root = TempDir.createSync();
		const dbPath = root.join("mnemopi.db");
		using memory = closing(new BeamMemory({ dbPath }));
		const id = memory.remember("Diagnose working row", { source: "test" });
		memory.consolidateToEpisodic("Diagnose episodic row", [id], "test", 0.6);
		memory.scratchpadWrite("diagnose scratchpad row");
		memory.db.run("INSERT INTO triples (subject, predicate, object, source) VALUES (?, ?, ?, ?)", [
			"alice",
			"uses",
			"beam",
			"test",
		]);

		const summary = runDiagnostics({ dbPath, dataDir: root.path() });
		expect(summary.database).toBe(dbPath);
		expect(summary.checks_failed).toBe(0);
		for (const check of [
			"integrity_check",
			"table:working_memory",
			"table:episodic_memory",
			"table:triples",
			"columns:working_memory",
		]) {
			expect(status(summary, check)).toBe("OK");
		}
		for (const table of ["working_memory", "episodic_memory", "scratchpad", "triples"])
			expect(status(summary, `${table}_count`)).toBe("1");
	});

	it("reports missing schema on an in-memory DB when initialization is disabled", () => {
		using db = closing(new Database(":memory:"));
		const summary = inspectDatabase({ db, dbPath: ":memory:", initialize: false });
		expect(summary.checks_failed).toBeGreaterThan(0);
		expect(status(summary, "integrity_check")).toBe("OK");
		expect(status(summary, "table:working_memory")).toBe("MISSING");
		expect(status(summary, "working_memory_count")).toBe("MISSING");
		expect(summary.key_findings).toContain("table:working_memory missing");
	});

	it("detects incomplete required columns without reading memory content", () => {
		using db = closing(new Database(":memory:"));
		db.run("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT NOT NULL)");
		db.run("INSERT INTO working_memory VALUES ('test', 'Diagnose working row')");
		const summary = inspectDatabase({ db, dbPath: ":memory:", initialize: false });
		expect(status(summary, "columns:working_memory")).toBe("MISSING");
		expect(detail(summary, "columns:working_memory") ?? "").toContain("source");
		expect(summary.entries.some(entry => entry.detail?.includes("Diagnose working row"))).toBe(false);
	});
});
