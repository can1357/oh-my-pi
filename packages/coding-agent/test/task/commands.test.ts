import { describe, expect, it } from "bun:test";
import {
	discoverCommands,
	expandCommand,
	getCommand,
	type WorkflowCommand,
} from "@oh-my-pi/pi-coding-agent/task/commands";
import { useFixtureDirs } from "../helpers/tcodingagen27";

const createDir = useFixtureDirs("omp-workflow-commands-");

function makeCommand(instructions: string): WorkflowCommand {
	return { name: "test", description: "test", instructions, source: "project", filePath: "test.md" };
}

describe("expandCommand", () => {
	it("expands the supplied mistake into a seppuku ritual without a posting flow", async () => {
		const commands = await discoverCommands(await createDir());
		const seppuku = getCommand(commands, "seppuku");
		expect(seppuku?.source).toBe("bundled");
		const prompt = expandCommand(seppuku!, "deleted the wrong fixture");
		expect(prompt).toContain("mistake named in `deleted the wrong fixture`");
		expect(prompt).toContain("`~/.seppuku`");
		expect(prompt).toContain("Present the poem only in the current conversation.");
		expect(prompt).not.toMatch(/\b(?:post|posting|poster|graveyard)\b/i);
	});

	it("substitutes $@ with the input", () => {
		expect(expandCommand(makeCommand("Do: $@ and again $@"), "fix the bug")).toBe(
			"Do: fix the bug and again fix the bug",
		);
	});

	it("keeps $-patterns in user input literal", () => {
		expect(expandCommand(makeCommand("Run $@"), "echo $$ $& $' $` $@")).toBe("Run echo $$ $& $' $` $@");
	});
});
