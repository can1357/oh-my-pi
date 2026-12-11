import { expect, test } from "bun:test";
import { loadSlashCommands } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import { useFixtureDirs } from "../helpers/tcodingagen27";

const writeCommands = useFixtureDirs("omp-slash-cmd-");
const command = (frontmatter: string) => `---\ndescription: d\n${frontmatter}\n---\nBody $ARGUMENTS\n`;

test("parses argument-hint and side frontmatter; a quoted side flag stays a main-session prompt", async () => {
	const cwd = await writeCommands({
		".agent/commands/git-sync-branch.md": command('argument-hint: "[base-branch]"'),
		".agent/commands/sitrep.md": command("side: true"),
		".agent/commands/quoted.md": command('side: "true"'),
	});
	const commands = await loadSlashCommands({ cwd });
	const byName = (name: string) => commands.find(entry => entry.name === name);

	expect(byName("git-sync-branch")?.argumentHint).toBe("[base-branch]");
	expect(byName("sitrep")).toMatchObject({ side: true, argumentHint: undefined });
	expect(byName("quoted")?.side).toBeUndefined();
});
