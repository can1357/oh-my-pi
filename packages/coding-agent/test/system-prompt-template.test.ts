import { describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgSystemPromptTemplates } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	discoverSystemPromptOverride,
	loadSystemPromptFiles,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { compileModelPatterns } from "@oh-my-pi/pi-coding-agent/utils/model-patterns";
import { __resetDirsFromEnvForTests, CONFIG_DIR_NAME, getAgentDir, logger, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import eagerTasksTemplate from "./fixtures/system-prompt-template/eager-tasks.md" with { type: "text" };
import literalDataTemplate from "./fixtures/system-prompt-template/literal-data.md" with { type: "text" };
import liveDataTemplate from "./fixtures/system-prompt-template/live-data.md" with { type: "text" };
import { beginSettingsTest, restoreEnvValue, restoreSettingsTestState } from "./helpers/settings-test-state";

const LITERAL = "literal prompt text";
const MALFORMED = "{% if eagerTasks %}";

interface DiscoveryPaths {
	cwd: string;
	projectConfig: string;
	userConfig: string;
}

/** Runs `fn` with HOME, the user config dir, and a project dir isolated under a temp root. */
async function withDiscoveryHome<T>(fn: (paths: DiscoveryPaths) => Promise<T>): Promise<T> {
	using tempDir = TempDir.createSync("@omp-system-prompt-template-discovery-");
	const home = tempDir.join("home");
	const homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
	const previous = {
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		PI: process.env.PI_CODING_AGENT_DIR,
	};
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	restoreEnvValue("PI_CODING_AGENT_DIR", undefined);
	__resetDirsFromEnvForTests();
	try {
		const cwd = tempDir.join("project");
		return await fn({ cwd, projectConfig: path.join(cwd, CONFIG_DIR_NAME), userConfig: getAgentDir() });
	} finally {
		homedirSpy.mockRestore();
		restoreEnvValue("HOME", previous.HOME);
		restoreEnvValue("USERPROFILE", previous.USERPROFILE);
		restoreEnvValue("PI_CODING_AGENT_DIR", previous.PI);
		__resetDirsFromEnvForTests();
	}
}

/** Builds the prompt for `cwd` with empty context and returns its joined text. */
async function render(cwd: string, overrides: Partial<BuildSystemPromptOptions> = {}) {
	const result = await buildSystemPrompt({
		cwd,
		contextFiles: [],
		skills: [],
		rules: [],
		toolNames: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		...overrides,
	});
	return { ...result, text: result.systemPrompt.join("\n\n") };
}

describe("system prompt templates", () => {
	type DiscoveryRow = { name: string; files: Record<string, string>; winner: string; nested: boolean };
	const ancestorRows: DiscoveryRow[] = [CONFIG_DIR_NAME, ".agents"].flatMap(dir => [
		{
			name: `ancestor ${dir}/SYSTEM.md over a user template`,
			files: { [`${dir}/SYSTEM.md`]: LITERAL, "user/SYSTEM_TEMPLATE.md": eagerTasksTemplate },
			winner: `${dir}/SYSTEM.md`,
			nested: true,
		},
		{
			name: `ancestor ${dir}/SYSTEM_TEMPLATE.md over a user SYSTEM.md`,
			files: { [`${dir}/SYSTEM_TEMPLATE.md`]: eagerTasksTemplate, "user/SYSTEM.md": LITERAL },
			winner: `${dir}/SYSTEM_TEMPLATE.md`,
			nested: true,
		},
	]);
	it.each<DiscoveryRow>([
		{
			name: "project SYSTEM.md over project SYSTEM_TEMPLATE.md",
			files: { "project/SYSTEM.md": LITERAL, "project/SYSTEM_TEMPLATE.md": eagerTasksTemplate },
			winner: "project/SYSTEM.md",
			nested: false,
		},
		{
			name: "project SYSTEM.md over user SYSTEM_TEMPLATE.md",
			files: { "project/SYSTEM.md": LITERAL, "user/SYSTEM_TEMPLATE.md": eagerTasksTemplate },
			winner: "project/SYSTEM.md",
			nested: false,
		},
		{
			name: "user SYSTEM.md over user SYSTEM_TEMPLATE.md",
			files: { "user/SYSTEM.md": LITERAL, "user/SYSTEM_TEMPLATE.md": eagerTasksTemplate },
			winner: "user/SYSTEM.md",
			nested: false,
		},
		...ancestorRows,
	])("discovers $name", async ({ files, winner, nested }) => {
		await withDiscoveryHome(async ({ cwd, projectConfig, userConfig }) => {
			const resolve = (file: string) =>
				file.startsWith("project/")
					? path.join(projectConfig, file.slice(8))
					: file.startsWith("user/")
						? path.join(userConfig, file.slice(5))
						: path.join(cwd, file);
			for (const file in files) await Bun.write(resolve(file), files[file]);
			const from = nested ? path.join(cwd, "nested") : cwd;
			await Bun.write(path.join(from, "file.txt"), "");
			const template = winner.endsWith("SYSTEM_TEMPLATE.md");

			const override = await discoverSystemPromptOverride(from);
			expect(override).toMatchObject({ kind: template ? "template" : "text", path: resolve(winner) });
			if (!template) expect(override?.content).toBe(LITERAL);
			if (nested && !template) expect(await loadSystemPromptFiles({ cwd: from })).toBe(LITERAL);
			const { text } = await render(from, { eagerTasks: true });
			if (template) expect(text).toContain("TASK_BRANCH=eager");
			else {
				expect(text).toContain(LITERAL);
				expect(text).not.toContain("TASK_BRANCH=");
			}
		});
	});

	it("lets explicit raw prompts suppress a discovered native template", async () => {
		await withDiscoveryHome(async ({ cwd, projectConfig }) => {
			await Bun.write(path.join(projectConfig, "SYSTEM_TEMPLATE.md"), liveDataTemplate);

			const explicitTemplate = await render(cwd, { systemPromptTemplate: eagerTasksTemplate, eagerTasks: true });
			expect(explicitTemplate.text).toContain("TASK_BRANCH=eager");
			expect(explicitTemplate.text).not.toContain("TOOLS=");
			const explicitCustom = await render(cwd, { customPrompt: "explicit custom prompt" });
			expect(explicitCustom.text).toContain("explicit custom prompt");
			expect(explicitCustom.text).not.toContain("TOOLS=");
		});
	});

	it.each(["customPrompt", "resolvedCustomPrompt"] as const)(
		"keeps always-apply rules when %s is explicitly empty",
		async key => {
			await withDiscoveryHome(async ({ cwd, projectConfig }) => {
				await Bun.write(path.join(projectConfig, "SYSTEM.md"), literalDataTemplate);
				const alwaysApplyRules = [
					{ name: "required", path: path.join(cwd, "required.md"), content: literalDataTemplate },
				];
				// Ignored SYSTEM.md content must not suppress the rule as a duplicate.
				expect((await render(cwd, { [key]: "", alwaysApplyRules })).text).toContain(literalDataTemplate.trim());
			});
		},
	);

	it.each([
		{ name: "malformed beside a literal", template: MALFORMED, literal: true },
		{ name: "malformed alone", template: MALFORMED, literal: false },
		{ name: "empty beside a literal", template: " \n\t", literal: true },
	])("falls back from a $name discovered template", async ({ template, literal }) => {
		await withDiscoveryHome(async ({ cwd, projectConfig }) => {
			await Bun.write(path.join(projectConfig, "SYSTEM_TEMPLATE.md"), template);
			if (literal) await Bun.write(path.join(projectConfig, "SYSTEM.md"), LITERAL);

			const { text } = await render(cwd);
			// The literal wins without the template rendering; otherwise the bundled prompt applies.
			expect(text.includes(LITERAL)).toBe(literal);
			expect(text.includes("⁂ Tool Policy")).toBe(!literal);
			expect(text).not.toContain("TASK_BRANCH=");
		});
	});

	it("uses the current eager-task flags to select the rendered branch", async () => {
		using tempDir = TempDir.createSync("@omp-system-prompt-template-branches-");
		const branch = async (flags: Partial<BuildSystemPromptOptions>) =>
			(await render(tempDir.path(), { systemPromptTemplate: eagerTasksTemplate, ...flags })).text.match(
				/TASK_BRANCH=\w+/g,
			);

		expect(await branch({})).toEqual(["TASK_BRANCH=default"]);
		expect(await branch({ eagerTasks: true })).toEqual(["TASK_BRANCH=eager"]);
		expect(await branch({ eagerTasksAlways: true })).toEqual(["TASK_BRANCH=always"]);
	});

	it("refreshes live tools and command docs while retaining the footer and prelude guidance", async () => {
		using tempDir = TempDir.createSync("@omp-system-prompt-template-live-");
		const live = (tool: string, command: string, summary: string, docs: string) =>
			render(tempDir.path(), {
				systemPromptTemplate: liveDataTemplate,
				toolNames: [tool],
				mountedCommands: [{ name: command, summary }],
				toolCommandDocs: docs,
				evalPreludes: [{ name: "computer", guidance: "COMPUTER-GUIDANCE" }],
			});

		const first = await live("read", "fetch", "fetches the first source", "command docs v1");
		const second = await live("edit", "search", "searches the second source", "command docs v2");

		for (const [result, tools, commands, docs, catalog] of [
			[first, "read,fetch", "fetch=fetches the first source", "command docs v1", "fetch"],
			[second, "edit,search", "search=searches the second source", "command docs v2", "search"],
		] as const) {
			expect(result.text).toContain(`TOOLS=${tools}`);
			expect(result.text).toContain(`COMMANDS=${commands}`);
			expect(result.text).toContain(`DOCS=${docs}`);
			expect(result.text).toContain("COMPUTER=enabled");
			expect(result.text).toContain("<workstation>");
			expect(result.text).toContain("COMPUTER-GUIDANCE");
			expect(result.toolCommandCatalogNames).toEqual([catalog]);
		}
		expect(second.text).not.toContain("command docs v1");
	});

	it("claims the tool command catalog when a template renders the docs", async () => {
		using tempDir = TempDir.createSync("@omp-system-prompt-template-tool-command-");
		const result = await render(tempDir.path(), {
			systemPromptTemplate: "commands:\n{{toolCommandDocs}}\nrun fetch as a command",
			mountedCommands: [{ name: "fetch", summary: "fetches a source" }],
			toolCommandDocs: "command docs",
		});
		expect(result.text).toContain("run fetch as a command");
		expect(result.toolCommandCatalogNames).toEqual(["fetch"]);
	});

	it("never expands template syntax in inserted data or a literal custom prompt", async () => {
		using tempDir = TempDir.createSync("@omp-system-prompt-template-literal-");
		const inserted = "literal data {{eagerTasks}}";
		const templated = await render(tempDir.path(), {
			systemPromptTemplate: literalDataTemplate,
			eagerTasks: true,
			toolCommandDocs: inserted,
		});
		expect(templated.text).toContain(`INSERTED=${inserted}`);

		const literal = "legacy custom {{eagerTasks}}";
		const custom = await render(tempDir.path(), { customPrompt: literal, eagerTasks: true });
		expect(custom.text).toContain(literal);
		expect(custom.text).not.toContain("legacy custom true");
	});

	it.each([
		{
			options: { systemPromptTemplate: eagerTasksTemplate, customPrompt: "x" },
			error: "systemPromptTemplate cannot be combined with a literal custom system prompt",
		},
		{
			options: { systemPromptTemplate: eagerTasksTemplate, resolvedCustomPrompt: "x" },
			error: "systemPromptTemplate cannot be combined with a literal custom system prompt",
		},
		{ options: { systemPromptTemplate: MALFORMED }, error: "Invalid system prompt template" },
		{ options: { systemPromptTemplate: "" }, error: "System prompt template must not be empty" },
		{ options: { systemPromptTemplate: " \n\t" }, error: "System prompt template must not be empty" },
	])("rejects an explicit template: $error", async ({ options, error }) => {
		using tempDir = TempDir.createSync("@omp-system-prompt-template-invalid-");
		await expect(render(tempDir.path(), options)).rejects.toThrow(error);
	});
});

describe("per-model system prompt template", () => {
	const compile = (templates: Record<string, string>) => compileModelPatterns(templates, (file: string) => file);

	it("selects the longest matching key regardless of config order", async () => {
		await withDiscoveryHome(async ({ cwd }) => {
			const routerPath = path.join(cwd, "templates", "router.md");
			const qwenPath = path.join(cwd, "templates", "qwen.md");
			await Bun.write(routerPath, "ROUTER TEMPLATE {{model}}");
			await Bun.write(qwenPath, "QWEN TEMPLATE {{model}}");
			// The shorter key comes first, so first-match would pick the wrong file.
			const templates = compile({ qwen: qwenPath, "openrouter/qwen": routerPath });
			const result = await render(cwd, { model: "openrouter/qwen/qwen3", modelSystemPromptTemplates: templates });
			expect(result.systemPrompt[0]).toBe("ROUTER TEMPLATE openrouter/qwen/qwen3");
		});
	});

	it("does not read the model template when a discovered project SYSTEM_TEMPLATE.md applies", async () => {
		await withDiscoveryHome(async ({ cwd, projectConfig }) => {
			await Bun.write(path.join(projectConfig, "SYSTEM_TEMPLATE.md"), "PROJECT TEMPLATE");
			// A directory path fails to read with EISDIR, which is not swallowed: success proves no read.
			const result = await render(cwd, {
				model: "anthropic/claude-test",
				modelSystemPromptTemplates: compile({ claude: cwd }),
			});
			expect(result.text).toContain("PROJECT TEMPLATE");
		});
	});

	it.each([
		{
			name: "missing",
			content: undefined,
			warning: "systemPromptTemplates template not found; using the bundled prompt",
		},
		{
			name: "empty",
			content: " \n",
			warning: "Ignoring empty systemPromptTemplates template; using the bundled prompt",
		},
		{
			name: "malformed",
			content: MALFORMED,
			warning: "Ignoring invalid system prompt template file; using the bundled prompt",
		},
	])("warns when the selected template is $name", async ({ content, warning }) => {
		await withDiscoveryHome(async ({ cwd }) => {
			const templatePath = path.join(cwd, "templates", "claude.md");
			if (content !== undefined) await Bun.write(templatePath, content);
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				await render(cwd, {
					model: "anthropic/claude-test",
					modelSystemPromptTemplates: compile({ claude: templatePath }),
				});
				expect(warn.mock.calls.filter(([message]) => message === warning)).toHaveLength(1);
			} finally {
				warn.mockRestore();
			}
		});
	});
});

// Cloud Code Assist answers a request whose prompt cites RFC 2119 next to the
// canonical keyword list with a bare 429 RESOURCE_EXHAUSTED (upstream #18706),
// so no bundled prompt cites the RFC or spells out the canonical comma run.
// Historical wordings both regexes must keep catching:
//   RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.
//   RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.
const RFC2119_CITATION = /RFC[\s-]*2119/i;
const CANONICAL_KEYWORD_RUN = /MUST,\s*REQUIRED,\s*SHOULD,\s*RECOMMENDED,\s*MAY,\s*OPTIONAL/i;

describe("requirement-words conventions line", () => {
	it("builds a system prompt with no RFC 2119 citation and no canonical keyword run", async () => {
		await withDiscoveryHome(async ({ cwd }) => {
			const { text } = await render(cwd, { model: "google-antigravity/gemini-3-flash" });
			expect(text).not.toMatch(RFC2119_CITATION);
			expect(text).not.toMatch(CANONICAL_KEYWORD_RUN);
		});
	});

	it("keeps every bundled prompt and shipped skill prompt free of both", async () => {
		const repoRoot = path.join(import.meta.dir, "..", "..", "..");
		// Both roots hold only checked-in prompts; the gitignored `.omp/plugins/` install tree sits outside them.
		const files: string[] = [];
		for (const root of ["packages/coding-agent/src", ".omp/skills"]) {
			const found = await Array.fromAsync(new Bun.Glob("**/*.md").scan(path.join(repoRoot, root)));
			// Every root contributes, so the scan always covers more than src/ alone.
			expect(found.length).toBeGreaterThan(0);
			files.push(...found.map(file => path.join(root, file)));
		}
		const offenders: string[] = [];
		for (const file of files.sort()) {
			const prompt = await Bun.file(path.join(repoRoot, file)).text();
			if (RFC2119_CITATION.test(prompt) || CANONICAL_KEYWORD_RUN.test(prompt)) offenders.push(file);
		}
		expect(offenders).toEqual([]);
	});
});

describe("systemPromptTemplates config validation", () => {
	async function loadConfig(systemPromptTemplates: Record<string, unknown>): Promise<Settings> {
		using tempDir = TempDir.createSync("@omp-system-prompt-templates-config-");
		const agentDir = tempDir.join("agent");
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ systemPromptTemplates }));
		const state = beginSettingsTest();
		try {
			return await Settings.init({ cwd: tempDir.join("project"), agentDir });
		} finally {
			AgentStorage.close();
			restoreSettingsTestState(state);
		}
	}

	it("rejects a config.yml naming blank keys and non-absolute paths, and accepts valid entries", async () => {
		const valid = { claude: "~/x.md", "openrouter/gpt": "/tmp/x.md" };
		const loading = loadConfig({ "": "/tmp/blank.md", glm: "prompts/x.md", qwen: null, ...valid });
		await expect(loading).rejects.toThrow(
			'model patterns must not be blank (use SYSTEM.md or APPEND_SYSTEM.md for every model): ""',
		);
		const message = await loading.catch((error: Error) => error.message);
		expect(message).toContain("template paths must be absolute or start with ~/: glm, qwen");
		expect(message).not.toContain("claude");
		expect(message).not.toContain("openrouter/gpt");

		expect(cfgSystemPromptTemplates.get(await loadConfig(valid))).toEqual(valid);
	});
});
