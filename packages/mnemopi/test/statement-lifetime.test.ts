import { expect, it } from "bun:test";
import * as fs from "node:fs";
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
