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
	it("includes the supplied mistake in the bundled seppuku prompt", async () => {
		const commands = await discoverCommands(await createDir());
		const seppuku = getCommand(commands, "seppuku");
		expect(seppuku?.source).toBe("bundled");
		expect(expandCommand(seppuku!, "deleted the wrong fixture")).toContain(
			"mistake named in `deleted the wrong fixture`",
		);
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
