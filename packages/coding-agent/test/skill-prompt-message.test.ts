import { describe, expect, test } from "bun:test";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { TempDir } from "@oh-my-pi/pi-utils";

const header = "---\nname: reviewer\ndescription: Review code\n---";
async function skillFile(dir: TempDir, content: string): Promise<Skill> {
	const filePath = dir.join("SKILL.md");
	await Bun.write(filePath, content);
	return { name: "reviewer", description: "Review code", filePath, baseDir: dir.path(), source: "test" };
}

describe("buildSkillPromptMessage", () => {
	test("renders default user guidance without leaking the raw slash command to the model", async () => {
		await using dir = await TempDir.create("@omp-skill-prompt-");
		const skill = await skillFile(dir, `${header}\n\nReview code carefully.`);
		const args = "focus on risks";
		const prompt = `/skill:reviewer ${args}`;
		const built = await buildSkillPromptMessage(skill, { args, prompt });
		expect(built.message).toContain("Review code carefully.");
		expect(built.message).toContain(`[Skill directory: ${dir.path()}]`);
		expect(built.message).toContain(args);
		expect(built.message).not.toContain("/skill:reviewer");
		expect(built.details).toMatchObject({ path: skill.filePath, args, prompt, lineCount: 1 });
	});

	test.each(["user", "autoload"] as const)(
		"strips CRLF frontmatter but retains body comments in %s mode",
		async mode => {
			await using dir = await TempDir.create("@omp-skill-prompt-");
			const body = "Review code carefully.\n<!-- Never skip tests. -->";
			const skill = await skillFile(dir, `${header}\n\n${body}\n`.replaceAll("\n", "\r\n"));
			const built = await buildSkillPromptMessage(skill, { args: "" }, mode);
			expect(built.message).toContain(body);
			expect(built.message).not.toContain("description: Review code");
			expect(built.message).not.toContain("name: reviewer");
			if (mode === "autoload") {
				expect(built.message).toContain(`Skill: ${skill.filePath}`);
				expect(built.message).not.toContain("The user has invoked");
				expect(built.message).not.toContain("[Skill directory:");
			}
		},
	);

	test.each([
		[header, "", 0],
		["Plain skill body.\n", "Plain skill body.\n\n---\n", 1],
	] as const)("accepts frontmatter-only and frontmatter-free input", async (raw, prefix, lines) => {
		await using dir = await TempDir.create("@omp-skill-prompt-");
		const built = await buildSkillPromptMessage(await skillFile(dir, raw), { args: "" }, "autoload");
		expect(built.message).not.toContain("name: reviewer");
		if (prefix) expect(built.message.startsWith(prefix)).toBe(true);
		expect(built.details.lineCount).toBe(lines);
	});
});
