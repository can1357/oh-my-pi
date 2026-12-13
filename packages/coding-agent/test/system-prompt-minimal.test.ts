import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { validateSystemPromptTemplates } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { compileModelPatterns } from "@oh-my-pi/pi-coding-agent/utils/model-patterns";
import { __resetDirsFromEnvForTests, logger, TempDir } from "@oh-my-pi/pi-utils";
import { resolveBuiltinSystemPromptTemplate } from "../src/prompts/system/builtin-templates";
import { restoreEnvValue } from "./helpers/settings-test-state";

/** Runs `fn` with HOME and the agent dir isolated so no user SYSTEM.md / SYSTEM_TEMPLATE.md is discovered. */
async function withIsolatedHome<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	using tempDir = TempDir.createSync("@omp-system-prompt-minimal-");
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
		return await fn(tempDir.join("project"));
	} finally {
		homedirSpy.mockRestore();
		restoreEnvValue("HOME", previous.HOME);
		restoreEnvValue("USERPROFILE", previous.USERPROFILE);
		restoreEnvValue("PI_CODING_AGENT_DIR", previous.PI);
		__resetDirsFromEnvForTests();
	}
}

const MODEL = "anthropic/claude-test";
const COMMAND_DOCS = "## lookup\nlookup <term> — finds a term in the project glossary";

function inputs(cwd: string): BuildSystemPromptOptions {
	return {
		cwd,
		model: MODEL,
		contextFiles: [],
		rules: [],
		toolNames: ["read", "bash", "edit", "write", "grep", "glob", "find", "lsp", "eval", "task", "wait", "web_search"],
		skills: [
			{
				name: "release-notes",
				description: "Draft release notes from merged changes",
				filePath: "/skills/release-notes/SKILL.md",
				baseDir: "/skills/release-notes",
				source: "user",
			},
		],
		mountedCommands: [{ name: "lookup", summary: "finds a glossary term" }],
		toolCommandDocs: COMMAND_DOCS,
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	};
}

async function render(options: BuildSystemPromptOptions) {
	const result = await buildSystemPrompt(options);
	return { ...result, text: result.systemPrompt.join("\n\n") };
}

describe("builtin system prompt templates", () => {
	it("resolves names case-insensitively and ignores surrounding whitespace", () => {
		const minimal = resolveBuiltinSystemPromptTemplate("builtin:minimal");
		expect(minimal?.name).toBe("minimal");
		expect(resolveBuiltinSystemPromptTemplate("Builtin:minimal")?.content).toBe(minimal?.content);
		expect(resolveBuiltinSystemPromptTemplate(" builtin:minimal")?.content).toBe(minimal?.content);
		expect(resolveBuiltinSystemPromptTemplate("builtin:FreeHand")?.content).toBe(minimal?.content);
		expect(resolveBuiltinSystemPromptTemplate("builtin:unknown")).toBeUndefined();
		expect(resolveBuiltinSystemPromptTemplate("minimal")).toBeUndefined();
	});
});

describe("validateSystemPromptTemplates builtin specifiers", () => {
	it("accepts known builtin names alongside template paths", () => {
		const templates = { claude: "Builtin:minimal", gpt: " builtin:freehand ", qwen: "/abs/template.md" };
		expect(validateSystemPromptTemplates(templates)).toEqual(templates);
	});

	it.each(["builtin:unknown", "Builtin:bogus"])("rejects unknown builtin name %s, listing the valid choices", name => {
		expect(() => validateSystemPromptTemplates({ claude: name })).toThrow(
			`unknown builtin templates (valid: builtin:minimal, builtin:freehand): claude (${name})`,
		);
	});

	it("keeps rejecting relative template paths", () => {
		expect(() => validateSystemPromptTemplates({ claude: "prompts/minimal.md" })).toThrow(
			"template paths must be absolute or start with ~/: claude",
		);
	});
});

describe("buildSystemPrompt with builtin:minimal", () => {
	const compile = (templates: Record<string, string>) => compileModelPatterns(templates, (file: string) => file);

	it("renders the minimal preset for a matching model, far smaller than the default prompt", async () => {
		await withIsolatedHome(async cwd => {
			const warn = spyOn(logger, "warn");
			try {
				const bundled = await render(inputs(cwd));
				const minimal = await render({
					...inputs(cwd),
					modelSystemPromptTemplates: compile({ claude: "builtin:minimal" }),
				});
				expect(warn).not.toHaveBeenCalled();

				expect(minimal.systemPrompt[0]).toContain("You are a coding agent running inside omp.");
				expect(minimal.text).toContain("- release-notes: Draft release notes from merged changes");
				expect(minimal.text).toContain(COMMAND_DOCS);
				expect(minimal.toolCommandCatalogNames).toEqual(["lookup"]);
				expect(minimal.sources?.sources.some(source => source.kind === "skills")).toBe(true);
				expect(minimal.text).toContain(`Model: ${MODEL}`);

				expect(minimal.text.length).toBeLessThan(bundled.text.length * 0.35);
			} finally {
				warn.mockRestore();
			}
		});
	});

	it.each(["Builtin:minimal", " builtin:minimal"])(
		"resolves %s through modelSystemPromptTemplates",
		async selector => {
			await withIsolatedHome(async cwd => {
				const minimal = await render({
					...inputs(cwd),
					modelSystemPromptTemplates: compile({ claude: selector }),
				});
				expect(minimal.systemPrompt[0]).toContain("You are a coding agent running inside omp.");
			});
		},
	);

	it("leaves non-matching models on the bundled prompt", async () => {
		await withIsolatedHome(async cwd => {
			const bundled = await render(inputs(cwd));
			const other = await render({
				...inputs(cwd),
				modelSystemPromptTemplates: compile({ qwen: "builtin:freehand" }),
			});
			expect(other.text).toBe(bundled.text);
		});
	});

	it("describes context self-management only when its tools are active", async () => {
		await withIsolatedHome(async cwd => {
			const base = inputs(cwd);
			const modelSystemPromptTemplates = compile({ claude: "builtin:minimal" });
			const plain = await render({ ...base, modelSystemPromptTemplates });
			expect(plain.text).not.toContain("Your context window is finite");
			const managed = await render({
				...base,
				modelSystemPromptTemplates,
				toolNames: [...(base.toolNames ?? []), "prune_context", "checkpoint", "rewind"],
			});
			expect(managed.text).toContain("`prune_context` removes stale tool results");
			expect(managed.text).toContain("`checkpoint` marks a point that `rewind` later collapses");
		});
	});

	it("keeps model template builtins distinct from raw template text", async () => {
		await withIsolatedHome(async cwd => {
			const viaFreehand = await render({
				...inputs(cwd),
				modelSystemPromptTemplates: compile({ claude: "builtin:freehand" }),
			});
			const viaMinimal = await render({
				...inputs(cwd),
				modelSystemPromptTemplates: compile({ claude: "builtin:minimal" }),
			});
			expect(viaFreehand.text).toBe(viaMinimal.text);
			const raw = await render({ ...inputs(cwd), systemPromptTemplate: "builtin: {{model}}" });
			expect(raw.systemPrompt[0]).toBe(`builtin: ${MODEL}`);
		});
	});

	it.each(["builtin:unknown", "Builtin:bogus"])(
		"warns and keeps the bundled prompt for unknown builtin model template %s",
		async selector => {
			await withIsolatedHome(async cwd => {
				const warn = spyOn(logger, "warn");
				try {
					const bundled = await render(inputs(cwd));
					const unknown = await render({
						...inputs(cwd),
						modelSystemPromptTemplates: compile({ claude: selector }),
					});
					expect(unknown.text).toBe(bundled.text);
					expect(
						warn.mock.calls.filter(
							([message]) =>
								message === "Unknown systemPromptTemplates builtin template; using the bundled prompt",
						),
					).toHaveLength(1);
				} finally {
					warn.mockRestore();
				}
			});
		},
	);
});

describe("--system-prompt-template", () => {
	async function sessionOptions(cwd: string, template: string) {
		await fs.mkdir(cwd, { recursive: true });
		const authStorage = await AuthStorage.create(":memory:");
		try {
			return await buildSessionOptions(
				parseArgs(["--cwd", cwd, "--system-prompt-template", template]),
				[],
				SessionManager.inMemory(),
				new ModelRegistry(authStorage),
				Settings.isolated(),
			);
		} finally {
			authStorage.close();
		}
	}

	it("renders a one-line template file reading `builtin: {{model}}` as raw template text", async () => {
		await withIsolatedHome(async cwd => {
			const file = path.join(cwd, "template.md");
			await Bun.write(file, "builtin: {{model}}");
			const { systemPromptTemplate } = await sessionOptions(cwd, file);
			expect(systemPromptTemplate).toBe("builtin: {{model}}");
			const rendered = await render({ ...inputs(cwd), systemPromptTemplate });
			expect(rendered.systemPrompt[0]).toBe(`builtin: ${MODEL}`);
		});
	});

	it.each(["builtin:freehand", "Builtin:freehand", " builtin:freehand"])(
		"resolves %s to the bundled preset before startup",
		async template => {
			await withIsolatedHome(async cwd => {
				const { systemPromptTemplate } = await sessionOptions(cwd, template);
				expect(systemPromptTemplate).toBe(resolveBuiltinSystemPromptTemplate("builtin:minimal")?.content);
			});
		},
	);

	it.each(["builtin:unknown", "Builtin:bogus"])(
		"rejects unknown builtin template %s before startup",
		async template => {
			await withIsolatedHome(async cwd => {
				await expect(sessionOptions(cwd, template)).rejects.toThrow(
					`Unknown system prompt template ${JSON.stringify(template)}; valid: builtin:minimal, builtin:freehand`,
				);
			});
		},
	);
});
