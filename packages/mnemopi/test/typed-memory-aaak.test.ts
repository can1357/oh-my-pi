import { describe, expect, it } from "bun:test";
import { encode } from "@oh-my-pi/pi-mnemopi/core/aaak";
import {
	classifyBatch,
	classifyMemory,
	getDecayRate,
	getTypePriority,
	MemoryType,
	shouldConsolidate,
} from "@oh-my-pi/pi-mnemopi/core/typed-memory";

describe("typed memory classification", () => {
	it("classifies the Python integration test cases", () => {
		const fact = classifyMemory("The API is at https://example.com");
		expect(fact.memory_type).toBe(MemoryType.FACT);
		expect(fact.memoryType).toBe(MemoryType.FACT);
		expect(fact.confidence).toBeGreaterThan(0.5);

		expect(classifyMemory("I prefer dark mode").memory_type).toBe(MemoryType.PREFERENCE);
		expect(classifyMemory("I will deliver by Friday").memory_type).toBe(MemoryType.COMMITMENT);
		expect(classifyMemory("Alice decided to use PostgreSQL for the new project.").memory_type).toBe(
			MemoryType.DECISION,
		);
	});

	it.each([
		["   ", MemoryType.UNKNOWN, 0, ""],
		["blue kettle", MemoryType.FACT, 0.3, "default_short"],
		["blue kettle beside quiet window without known trigger words", MemoryType.CONTEXT, 0.3, "default_long"],
	] as const)("classifies unmatched text: %s", (text, type, confidence, pattern) => {
		expect(classifyMemory(text)).toMatchObject({
			memory_type: type,
			memoryType: type,
			confidence,
			matched_pattern: pattern,
			matchedPattern: pattern,
		});
	});

	it("keeps priority, consolidation, decay, and batch helpers aligned with Python", () => {
		expect(getTypePriority(MemoryType.INSTRUCTION)).toBeGreaterThan(getTypePriority(MemoryType.EVENT));
		expect(getDecayRate(MemoryType.CONTEXT)).toBeGreaterThan(getDecayRate(MemoryType.FACT));
		expect(shouldConsolidate(MemoryType.DECISION)).toBe(true);
		expect(shouldConsolidate(MemoryType.EVENT)).toBe(false);
		expect(
			classifyBatch(["I prefer dark mode", "Meeting with Alice yesterday"]).map(match => match.memory_type),
		).toEqual([MemoryType.PREFERENCE, MemoryType.EVENT]);
	});

	it("uses Python confidence boosts and type-order tie breaking", () => {
		const boosted = classifyMemory("The official API is at https://example.com and documented");
		expect(boosted.memory_type).toBe(MemoryType.FACT);
		expect(boosted.confidence).toBeCloseTo(0.9);

		const tieBroken = classifyMemory("This is a type of persistent error");
		expect(tieBroken.memory_type).toBe(MemoryType.ERROR);
		expect(tieBroken.priority).toBe("persistent");
	});
});

it.each([
	[
		"PREFERENCE: Imperial units for GPS, 12-hour time format ( 5:30 PM )",
		"PREF|Imperial units→GPS | 12-hour time format (5:30 PM)",
	],
	[
		"User asked for real-time transcription and translation using self-hosted automation",
		"ASK RT transc+transl→selfhost auto",
	],
	["User email is alice@example.com, GitHub: alice", "@alice@example.com | GH:alice"],
	["PREF|dark-mode", "PREF|dark-mode"],
	["TASK: backup working correctly, migration completed", "TASK: backup OK | migration DONE"],
	["The migration is incomplete; the tests completed.", "The migration is incomplete; the tests DONE."],
	["Nightly automations cover transcriptions", "Nightly automations cover transcriptions"],
])("encodes AAAK text: %s", (original, compacted) => {
	expect(encode(original)).toBe(compacted);
});
