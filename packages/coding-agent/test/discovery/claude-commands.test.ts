import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type SlashCommand, slashCommandCapability } from "@oh-my-pi/pi-coding-agent/capability/slash-command";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

describe("Claude Code slash command discovery", () => {
	const dirs = useDiscoveryDirs("omp-claude-commands-");

	test("names subdirectory commands by namespace and basename, keeping root commands ahead of nested duplicates", async () => {
		const commands = path.join(dirs.project, ".claude", "commands");
		writeFile(path.join(commands, "apply.md"), "Root apply prompt\n");
		writeFile(path.join(commands, "agent", "apply.md"), "Nested apply prompt\n");
		writeFile(path.join(commands, "opsx", "review.md"), "Review prompt\n");

		const result = await loadCapability<SlashCommand>(slashCommandCapability.id, {
			cwd: dirs.project,
			providers: ["claude"],
		});
		const byName = (name: string) => result.items.find(command => command.name === name);

		expect(result.warnings).toEqual([]);
		expect(byName("apply")).toMatchObject({ path: path.join(commands, "apply.md"), content: "Root apply prompt\n" });
		expect(byName("agent:apply")).toMatchObject({
			path: path.join(commands, "agent", "apply.md"),
			content: "Nested apply prompt\n",
		});
		expect(byName("review")?.path).toBe(path.join(commands, "opsx", "review.md"));
		expect(byName("opsx:review")?.path).toBe(path.join(commands, "opsx", "review.md"));
	});
});
