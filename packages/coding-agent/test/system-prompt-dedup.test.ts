import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	loadProjectContextFiles,
	loadSystemPromptFiles,
	type SystemPromptToolMetadata,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const READ_TOOL = new Map<string, SystemPromptToolMetadata>([
	[
		"read",
		{
			label: "Read",
			description: "Reads files from disk.",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			readsSkillUris: true,
		},
	],
]);

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe("SYSTEM.md prompt assembly", () => {
	let tempDir = "";
	let tempHomeDir = "";
	let originalHome: string | undefined;
	let projectDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-system-prompt-"));
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-system-home-"));
		originalHome = process.env.HOME;
		process.env.HOME = tempHomeDir;
		projectDir = path.join(tempDir, "project");
	});

	afterEach(cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome })));

	/** Writes `files` under the project dir. */
	function writeProject(files: Record<string, string>): void {
		for (const file in files) {
			fs.mkdirSync(path.dirname(path.join(projectDir, file)), { recursive: true });
			fs.writeFileSync(path.join(projectDir, file), files[file]);
		}
	}

	async function prompt(options: Partial<BuildSystemPromptOptions> = {}) {
		const cwd = options.cwd ?? projectDir;
		const { systemPrompt } = await buildSystemPrompt({
			cwd,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		return { blocks: systemPrompt, text: systemPrompt.join("\n\n") };
	}

	it("keeps per-request date/cwd out of the system prompt footer (#7404)", async () => {
		// Any byte that changes per request at the tail invalidates the tool-schema prefix cache.
		const cwd = path.join(os.homedir(), "project");
		const { text } = await prompt({ cwd, activeRepoContext: null });
		expect(text).not.toContain(cwd.replace(/\\/g, "/"));
		expect(text).not.toContain("Today");
		expect(text).not.toContain("current working directory");
	});

	it("renders SYSTEM.md exactly once when it is used as the custom base prompt", async () => {
		const system = "You are the project SYSTEM prompt.";
		writeProject({ ".omp/SYSTEM.md": system });
		const skill = {
			name: "focused-work",
			description: "Focused work instructions",
			filePath: "skills/focused-work/SKILL.md",
			baseDir: "skills/focused-work",
			source: "test",
		};

		const { text } = await prompt({ customPrompt: system, skills: [skill], toolNames: ["read"], tools: READ_TOOL });
		expect(occurrences(text, system)).toBe(1);
		expect(text).toContain('<skill name="focused-work">');
	});

	it("does not resolve already-loaded prompt text as a path", async () => {
		const readable = path.join(projectDir, "README.md");
		writeProject({ "README.md": "File content that must not replace the prompt." });

		const { text } = await prompt({
			resolvedCustomPrompt: readable,
			resolvedAppendSystemPrompt: readable,
			toolNames: ["read"],
			tools: READ_TOOL,
		});
		expect(text).toContain(readable);
		expect(text).not.toContain("File content that must not replace the prompt.");
	});

	it("suppresses discovered SYSTEM.md while preserving the project footer", async () => {
		const append = "Extra append instructions";
		writeProject({ ".omp/SYSTEM.md": "Discovered project SYSTEM prompt" });

		const { blocks, text } = await prompt({
			resolvedCustomPrompt: "CLI custom prompt",
			resolvedAppendSystemPrompt: append,
			toolNames: ["read"],
			tools: READ_TOOL,
			includeWorkspaceTree: true,
			workspaceTree: {
				rootPath: projectDir,
				rendered: ".\n  - nested/",
				truncated: false,
				totalLines: 2,
				agentsMdFiles: ["nested/AGENTS.md"],
			},
		});
		expect(blocks).toHaveLength(2);
		expect(text).toContain("CLI custom prompt");
		expect(text).toContain("<workspace-tree>");
		expect(text).toContain("<dir-context>");
		// <workstation> is rendered only by the project/environment footer.
		expect(text).toContain("<workstation>");
		expect(occurrences(text, append)).toBe(1);
		expect(text).not.toContain("Discovered project SYSTEM prompt");
	});

	it("renders active child repo context in the main system prompt", async () => {
		writeProject({ "active-project/.git/HEAD": "ref: refs/heads/main\n" });
		expect((await prompt()).text).toContain("`active-project/`");
	});

	it("prefers project SYSTEM.md over user SYSTEM.md", async () => {
		fs.mkdirSync(path.join(tempHomeDir, ".omp", "agent"), { recursive: true });
		fs.writeFileSync(path.join(tempHomeDir, ".omp", "agent", "SYSTEM.md"), "User SYSTEM prompt");
		writeProject({ ".omp/SYSTEM.md": "Project SYSTEM prompt" });

		expect(await loadSystemPromptFiles({ cwd: projectDir })).toBe("Project SYSTEM prompt");
	});

	it("drops identical explicit context entries even when file names differ, keeping the closest copy", async () => {
		const farPath = path.join(tempDir, "far", "AGENTS.md");
		const nearPath = path.join(tempDir, "near", "CLAUDE.md");
		const render = async (far: string, near: string) =>
			(
				await prompt({
					cwd: tempDir,
					customPrompt: "Base prompt",
					contextFiles: [
						{ path: farPath, content: far, depth: 2 },
						{ path: nearPath, content: near, depth: 0 },
					],
				})
			).text;

		const shared = await render("Shared context instructions", "Shared context instructions");
		expect(occurrences(shared, "Shared context instructions")).toBe(1);
		expect(shared).not.toContain(`<file path="${farPath}">`);
		expect(shared).toContain(`<file path="${nearPath}">`);

		const distinct = await render("Root context instructions", "Near context instructions");
		expect(distinct).toContain("Root context instructions");
		expect(distinct).toContain("Near context instructions");
	});

	it("drops identical discovered context entries and keeps the closest copy", async () => {
		writeProject({
			"AGENTS.md": "Shared context instructions",
			"packages/app/AGENTS.md": "Shared context instructions",
		});

		const contextFiles = await loadProjectContextFiles({ cwd: path.join(projectDir, "packages", "app") });
		expect(contextFiles.filter(file => file.path.startsWith(projectDir)).map(file => file.path)).toEqual([
			path.join(projectDir, "packages", "app", "AGENTS.md"),
		]);
	});

	it("drops always-apply rule content already present through expanded context imports", async () => {
		const instructionPath = path.join(projectDir, ".github", "instructions", "shared.instructions.md");
		const shared = "Shared imported guidance";
		writeProject({
			"AGENTS.md": "Use @.github/instructions/shared.instructions.md\n",
			".github/instructions/shared.instructions.md": `---\napplyTo: '**'\n---\n\n${shared}\n`,
		});

		const { text } = await prompt({
			customPrompt: "Base prompt",
			contextFiles: await loadProjectContextFiles({ cwd: projectDir }),
			alwaysApplyRules: [{ name: "shared", path: instructionPath, content: shared }],
		});
		expect(occurrences(text, shared)).toBe(1);
	});
});
