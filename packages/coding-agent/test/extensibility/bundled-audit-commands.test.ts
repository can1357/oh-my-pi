import { expect, test } from "bun:test";
import { expandSlashCommand, loadSlashCommands } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import { useFixtureDirs } from "../helpers/tcodingagen27";

const writeProject = useFixtureDirs("omp-audit-cmd-");

// Embedded templates render once at load, without arguments, and again on use. The paths the user
// typed must survive the first pass and land on the line the audit reads its scope from; a lost
// placeholder appends them after the report format instead.
test.each(["prompt-audit", "harness-audit"])("/%s puts the typed request in its request line", async name => {
	const commands = await loadSlashCommands({ cwd: await writeProject() });
	const requestLine = (text: string) =>
		expandSlashCommand(text, commands)
			.split("\n")
			.find(line => line.startsWith("Request"));

	expect(requestLine(`/${name} docs/AGENTS.md "my dir"`)).toEndWith(": docs/AGENTS.md my dir");
	expect(requestLine(`/${name}`)?.trimEnd()).toEndWith(":");
});

test("a project's own prompt-audit command replaces the bundled one", async () => {
	const cwd = await writeProject({ ".omp/commands/prompt-audit.md": "---\ndescription: ours\n---\nOurs: $@\n" });
	const matches = (await loadSlashCommands({ cwd })).filter(command => command.name === "prompt-audit");

	expect(matches).toHaveLength(1);
	expect(expandSlashCommand("/prompt-audit x", matches).trim()).toBe("Ours: x");
});
