import { describe, expect, it } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	DEFAULT_PRUNE_CONFIG,
	pruneSupersededToolResults,
	USELESS_NOTICE,
} from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { AGGRESSIVE_SHAKE_CONFIG, collectShakeRegions } from "@oh-my-pi/pi-agent-core/compaction/shake";
import { createAssistantMessage } from "./helpers";
import { messageEntry, toolResult } from "./helpers/uagent2";

const tokenizer = new Tokenizer();

/** A `read` of a skill:// URI and of a regular file, each followed by its result. */
function skillAndFileReads(skillText: string, fileText: string) {
	const skill = toolResult("read", skillText, { toolCallId: "skill-read" });
	const file = toolResult("read", fileText, { toolCallId: "file-read" });
	const read = (id: string, path: string) =>
		messageEntry(createAssistantMessage([{ type: "toolCall", id, name: "read", arguments: { path } }], "toolUse"));
	const fileEntry = messageEntry(file);
	const entries = [
		read("skill-read", "skill://session-memory"),
		messageEntry(skill),
		read("file-read", "src/index.ts"),
		fileEntry,
	];
	return { skill, file, fileEntry, entries };
}

describe("conditional tool-result protection", () => {
	it("prunes regular read results but keeps skill:// reads", () => {
		const skillText = "skill read output that must remain intact ".repeat(20);
		const { skill, file, entries } = skillAndFileReads(skillText, "file read output that can be pruned ".repeat(20));
		skill.useless = true;
		file.useless = true;

		const result = pruneSupersededToolResults(entries, tokenizer, {
			...DEFAULT_PRUNE_CONFIG,
			pruneUseless: true,
			// Treat the whole branch as uncached, as a compaction does.
			cacheColdFromId: entries[0]!.id,
		});

		expect(result.prunedCount).toBe(1);
		expect(skill.prunedAt).toBeUndefined();
		expect(skill.content).toEqual([{ type: "text", text: skillText }]);
		expect(typeof file.prunedAt).toBe("number");
		expect(file.content).toEqual([{ type: "text", text: USELESS_NOTICE }]);
	});

	it("shakes regular read results but excludes skill:// reads", () => {
		const { fileEntry, entries } = skillAndFileReads(
			"skill read output that must not be shaken ".repeat(20),
			"file read output that is eligible for shake ".repeat(20),
		);

		// protectTokens: 0 isolates the matcher from the aggressive preset's recent-tail window.
		const regions = collectShakeRegions(entries, tokenizer, { ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0 });

		expect(regions).toHaveLength(1);
		expect(regions[0]?.kind).toBe("toolResult");
		expect(regions[0]?.entry).toBe(fileEntry);
	});
});
