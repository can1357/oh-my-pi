import { describe, expect, test } from "bun:test";
import { obfuscateRichText } from "@oh-my-pi/pi-coding-agent/atoms";
import {
	findPowerShellSkillBlocks,
	MAX_POWERSHELL_SKILL_BLOCKS,
	MAX_POWERSHELL_SKILL_SCAN_BYTES,
} from "@oh-my-pi/pi-coding-agent/extensibility/powershell-skill-blocks";
import {
	buildSkillPromptMessage,
	loadSkillPrompt,
	parseSkillInvocation,
	renderSkillPromptMessage,
	type Skill,
	splitSkillDraft,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { projectSkillPromptText } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { RichTextAtom } from "@oh-my-pi/pi-wire";

const header = "---\nname: reviewer\ndescription: Review code\n---";
async function skillFile(dir: TempDir, content: string): Promise<Skill> {
	const filePath = dir.join("SKILL.md");
	await Bun.write(filePath, content);
	return { name: "reviewer", description: "Review code", filePath, baseDir: dir.path(), source: "test" };
}

describe("buildSkillPromptMessage", () => {
	test("renders default user guidance without leaking the raw slash command to the model", async () => {
		await using dir = await TempDir.create("omp-skill-prompt-");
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

	test("ignores skill selectors inside collapsed pastes and preserves the surrounding draft atoms", async () => {
		await using dir = await TempDir.create("omp-skill-prompt-");
		const skill = await skillFile(dir, `${header}\n\nReview code carefully.`);
		const pasted: RichTextAtom = {
			type: "paste",
			n: 1,
			content: ["/skill:other example ", { type: "image", n: 1 }],
			wrapped: true,
		};
		const text = "  /skill:other example";
		expect(parseSkillInvocation(text, ["  ", pasted])).toBeUndefined();

		const selector: RichTextAtom = { type: "skill", name: skill.name };
		const secret: RichTextAtom = { type: "secret", id: "deploy-key" };
		const draft = ["  ", pasted, " with ", selector, "  ", secret, "  "];
		const parsed = parseSkillInvocation(text, draft)!;
		const built = await buildSkillPromptMessage(skill, parsed);
		expect(built.details.richText).toEqual([
			"  ",
			pasted,
			" with ",
			{ ...selector, path: skill.filePath },
			"  ",
			secret,
			"  ",
		]);
		expect(built.details.argsRichText).toEqual([pasted, " with ", secret]);
		expect(built.message).toContain("Review code carefully.");
		expect(built.message.endsWith("User: ")).toBe(true);
		expect(built.message).not.toContain("other example");
	});

	test("splits a masked body from plain user arguments and never stores its wire placeholder", () => {
		const value = "synthetic-private-skill-body-value-56";
		const obfuscator = new SecretObfuscator([], "b".repeat(43));
		const id = "build-key";
		const token = obfuscator.registerNamedSecret(id, value);
		const path = `/tmp/${value}`;
		const built = renderSkillPromptMessage(
			{ name: "review", filePath: `${path}/SKILL.md`, baseDir: path },
			{ args: "ordinary arguments", prompt: "/skill:review ordinary arguments" },
			`Use ${value} to review the code.`,
			"user",
			{ maskRichText: rich => obfuscateRichText(rich, obfuscator) },
		);

		expect(built.message).toBe("");
		expect(built.details.argsRichText).toEqual(["ordinary arguments"]);
		expect(JSON.stringify(built)).not.toContain(value);
		expect(JSON.stringify(built)).not.toContain(token);
		const projected = projectSkillPromptText(built.message, built.details, obfuscator);
		expect(projected).toContain(`Use ${token} to review the code.`);
		expect(projected).toContain("User: ordinary arguments");
	});

	test("removes only the first matching skill atom from the arguments", () => {
		const other: RichTextAtom = { type: "skill", name: "other" };
		const selector: RichTextAtom = { type: "skill", name: "review", path: "/old/SKILL.md" };
		const repeat: RichTextAtom = { ...selector, path: "/repeat/SKILL.md" };
		const split = splitSkillDraft([other, " ", selector, " and ", repeat], selector.name, "/new/SKILL.md");
		expect(split?.argsRichText).toEqual([other, " and ", repeat]);
		expect(split?.richText).toEqual([other, " ", { ...selector, path: "/new/SKILL.md" }, " and ", repeat]);
	});

	test("keeps an ephemeral argument whose editable plain text is empty", () => {
		const skill = { name: "review", filePath: "/tmp/SKILL.md", baseDir: "/tmp" };
		const atom: RichTextAtom = { type: "secret", id: "ephemeral", n: 1, ephemeral: true };
		const parsed = parseSkillInvocation("", [{ type: "skill", name: skill.name }, " ", atom])!;
		const built = renderSkillPromptMessage(skill, parsed, "Review the code.");
		expect(built.details.argsRichText).toEqual([atom]);
		expect(built.details.richText?.at(-1)).toEqual(atom);
	});

	test.each(["user", "autoload"] as const)(
		"strips CRLF frontmatter but retains body comments in %s mode",
		async mode => {
			await using dir = await TempDir.create("omp-skill-prompt-");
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
		await using dir = await TempDir.create("omp-skill-prompt-");
		const built = await buildSkillPromptMessage(await skillFile(dir, raw), { args: "" }, "autoload");
		expect(built.message).not.toContain("name: reviewer");
		if (prefix) expect(built.message.startsWith(prefix)).toBe(true);
		expect(built.details.lineCount).toBe(lines);
	});
});

describe("loadSkillPrompt shell frontmatter", () => {
	test("exposes shell frontmatter without changing the loaded body", async () => {
		await using dir = await TempDir.create("omp-skill-prompt-");
		const skill = await skillFile(
			dir,
			"---\nname: reviewer\ndescription: Review code\nshell: powershell\n---\n\nReview code carefully.",
		);
		const loaded = await loadSkillPrompt(skill);
		expect(loaded.shell).toBe("powershell");
		expect(loaded.body).toBe("Review code carefully.");
	});

	test("parses a quoted shell value with a YAML comment", async () => {
		await using dir = await TempDir.create("omp-skill-prompt-");
		const skill = await skillFile(
			dir,
			'---\nname: reviewer\ndescription: Review code\nshell: "pwsh" # PowerShell\n---\n\nReview code carefully.',
		);
		const loaded = await loadSkillPrompt(skill);
		expect(loaded.shell).toBe("pwsh");
	});

	test("omits shell when frontmatter does not declare one", async () => {
		await using dir = await TempDir.create("omp-skill-prompt-");
		const skill = await skillFile(dir, `${header}\n\nReview code carefully.`);
		const loaded = await loadSkillPrompt(skill);
		expect(loaded.shell).toBeUndefined();
		expect("shell" in loaded).toBe(false);
	});
});

describe("findPowerShellSkillBlocks", () => {
	test("returns the full span and command for a Claude shell block", () => {
		const body = "Before !`Get-Date` after";
		const blocks = findPowerShellSkillBlocks(body);
		expect(blocks).toEqual([{ start: 7, end: 18, command: "Get-Date" }]);
		expect(body.slice(blocks[0]!.start, blocks[0]!.end)).toBe("!`Get-Date`");
	});

	test("supports multi-backtick inline command delimiters", () => {
		expect(findPowerShellSkillBlocks("Run !``Get-Date`` now")).toEqual([{ start: 4, end: 17, command: "Get-Date" }]);
	});

	test("ignores an escaped exclamation mark and an escaped opening backtick", () => {
		expect(findPowerShellSkillBlocks("Escaped \\!`Get-Date`")).toEqual([]);
		expect(findPowerShellSkillBlocks("Escaped !\\`Get-Date`")).toEqual([]);
	});

	test("ignores an exclamation mark after backslashes even when their count is even", () => {
		expect(findPowerShellSkillBlocks("Escaped \\\\!`Get-Date`")).toEqual([]);
	});

	test("requires inline exclamation marks at whitespace or segment boundaries", () => {
		expect(findPowerShellSkillBlocks("KEY=!`Get-Date`")).toEqual([]);
		expect(findPowerShellSkillBlocks("C:/path/!`Get-Date`")).toEqual([]);
		expect(findPowerShellSkillBlocks("word!`Get-Date`")).toEqual([]);
		expect(findPowerShellSkillBlocks("!`Get-Date`").map(block => block.command)).toEqual(["Get-Date"]);
		expect(findPowerShellSkillBlocks("Output:\t!`Get-Date`").map(block => block.command)).toEqual(["Get-Date"]);
	});

	test("extracts a correctly closed synthetic fence verbatim", () => {
		const body = ["```!", "  Get-Date", "", "\tWrite-Output 'done'  ", "```", "After !`Get-Location`"].join("\n");
		const blocks = findPowerShellSkillBlocks(body);
		expect(blocks).toEqual([
			{
				start: 0,
				end: body.indexOf("\nAfter") + 1,
				command: "  Get-Date\n\n\tWrite-Output 'done'  \n",
			},
			{ start: body.indexOf("!`Get-Location`"), end: body.length, command: "Get-Location" },
		]);
	});

	test("keeps normal, non-backtick, malformed, and unclosed synthetic fences inert", () => {
		expect(findPowerShellSkillBlocks("```powershell\n!`Get-Date`\n```")).toEqual([]);
		expect(findPowerShellSkillBlocks("~~~!\n!`Get-Date`\n~~~")).toEqual([]);
		expect(findPowerShellSkillBlocks("```! extra\n!`Get-Date`\n```")).toEqual([]);
		expect(findPowerShellSkillBlocks("```!\n!`Get-Date`")).toEqual([]);
	});

	test("ignores synthetic fences nested inside normal fences", () => {
		const body = ["````markdown", "```!", "Get-Date", "```", "````", "!`Get-ChildItem`"].join("\n");
		expect(findPowerShellSkillBlocks(body).map(block => block.command)).toEqual(["Get-ChildItem"]);
	});

	test("ignores inline markers in comments, quoted lines, and indented code examples", () => {
		const body = [
			"<!-- !`Get-Date` -->",
			"> !`Get-ChildItem`",
			"    !`Get-Location`",
			"\t!`Get-Item`",
			"After !`Get-Process`",
		].join("\n");
		expect(findPowerShellSkillBlocks(body).map(block => block.command)).toEqual(["Get-Process"]);
	});

	test("ignores multiline comments and commented synthetic fences", () => {
		const body = [
			"Before !`Get-Location`",
			"<!--",
			"!`Get-Date`",
			"```!",
			"Get-ChildItem",
			"```",
			"-->",
			"After !`Get-Process`",
		].join("\n");
		expect(findPowerShellSkillBlocks(body).map(block => block.command)).toEqual(["Get-Location", "Get-Process"]);
	});

	test("ignores examples inside surrounding inline code spans", () => {
		expect(findPowerShellSkillBlocks("Example: `` !`Get-Date` ``")).toEqual([]);
		expect(findPowerShellSkillBlocks("Example: `!`Get-Date`")).toEqual([]);
	});

	test("ignores commands inside multiline fenced examples", () => {
		const body = [
			"Before !`Get-Location`",
			"```powershell",
			"!`Get-Date`",
			"# example output",
			"```",
			"After !`Get-ChildItem`",
		].join("\n");
		expect(findPowerShellSkillBlocks(body).map(block => block.command)).toEqual(["Get-Location", "Get-ChildItem"]);
	});

	test("tracks longer outer fences around nested markdown examples", () => {
		const body = ["````markdown", "```powershell", "!`Get-Date`", "```", "````", "!`Get-ChildItem`"].join("\n");
		expect(findPowerShellSkillBlocks(body)).toEqual([
			{ start: body.indexOf("!`Get-ChildItem`"), end: body.length, command: "Get-ChildItem" },
		]);
	});

	test("treats an unclosed fence as consuming the remainder", () => {
		const body = "Before !`Get-Location`\n```powershell\n!`Get-Date`";
		expect(findPowerShellSkillBlocks(body).map(block => block.command)).toEqual(["Get-Location"]);
	});

	test("bounds the number of collected blocks", () => {
		const body = Array.from({ length: MAX_POWERSHELL_SKILL_BLOCKS + 5 }, (_, index) => `!\`echo ${index}\``).join(
			"\n",
		);
		const blocks = findPowerShellSkillBlocks(body);
		expect(blocks).toHaveLength(MAX_POWERSHELL_SKILL_BLOCKS);
		expect(blocks.at(-1)?.command).toBe(`echo ${MAX_POWERSHELL_SKILL_BLOCKS - 1}`);
	});

	test("bounds the scanned input by UTF-8 bytes", () => {
		const body = `${"x".repeat(MAX_POWERSHELL_SKILL_SCAN_BYTES)}!` + "`Get-Date`";
		expect(findPowerShellSkillBlocks(body)).toEqual([]);
	});
});
