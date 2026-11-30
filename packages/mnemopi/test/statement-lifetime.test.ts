import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { AnnotationStore } from "@oh-my-pi/pi-mnemopi/core/annotations";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { TempDir } from "@oh-my-pi/pi-utils";

it("releases the database after store paths run so a closed bank can be deleted", () => {
	using root = TempDir.createSync();
	const dbPath = root.join("mnemopi.db");
	const beam = new BeamMemory({ sessionId: "lifetime", dbPath });
	const id = beam.remember("statement lifetime check", { source: "test" });
	beam.get(id);
	beam.scratchpadWrite("pad entry");
	beam.scratchpadRead();
	beam.updateWorking(id, "statement lifetime check, edited");
	beam.getWorkingStats();
	beam.exportToDict();
	beam.forgetWorking(id);
	beam.scratchpadClear();
	beam.close();
	expect(() => beam.db.run("SELECT 1")).toThrow(/closed/i);
	fs.rmSync(dbPath);
	expect(fs.existsSync(dbPath)).toBe(false);
});

it("leaves no statement holding annotation connections after an export/import round trip", () => {
	using root = TempDir.createSync();
	const source = new AnnotationStore(root.join("source.db"));
	const target = new AnnotationStore(root.join("target.db"));
	source.add("mem-1", "mentions", "Alice", "test");
	expect(target.importAll(source.exportAll()).inserted).toBe(1);
	expect(target.queryByMemory("mem-1", "mentions").map(row => row.value)).toEqual(["Alice"]);
	// Strict close throws for an unfinalized prepared statement.
	source.db.close(true);
	target.db.close(true);
});
