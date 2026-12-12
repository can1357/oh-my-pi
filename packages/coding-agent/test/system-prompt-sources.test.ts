import { type } from "@oh-my-pi/omptype";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { expandAtImportsTracked } from "@oh-my-pi/pi-coding-agent/discovery/at-imports";
import type { ExtensionFactory, ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/sdk";
import { describeSystemPromptSources } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-system-prompt-sources";
import type { RpcSystemPromptSources } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { SystemPromptSources } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { rebaseSystemPromptSources } from "@oh-my-pi/pi-coding-agent/session/system-prompt-sources";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	resolvePromptInputSource,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { SERVER_INSTRUCTIONS } from "./fixtures/instructions-mcp";
import { useSessionHarness } from "./helpers/agent-session-9";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";

const EXTENSION = { kind: "extension", label: "ext.ts", path: "/ext.ts" } as const;

/** Kind and label of the innermost span holding `text`'s first character, per the documented rule. */
function labelOf(sources: RpcSystemPromptSources, prompt: readonly string[], text: string) {
	const block = prompt.findIndex(candidate => candidate.includes(text));
	expect(block).toBeGreaterThanOrEqual(0);
	const at = prompt[block].indexOf(text);
	const inner = sources.blocks[block].spans.filter(span => span.start <= at && at < span.end).at(-1);
	return { kind: inner?.kind, label: inner?.label, path: inner?.path };
}

/** Kind and label of the innermost source holding the first character of each of `texts` in block `block`. */
function labelsOf(sources: SystemPromptSources, block: number, texts: readonly string[]) {
	return texts.map(text => {
		const at = sources.blocks[block].indexOf(text);
		expect(at).toBeGreaterThanOrEqual(0);
		const inner = sources.sources
			.filter(source => source.block === block && source.start <= at && at < source.end)
			.at(-1);
		return { kind: inner?.kind, label: inner?.label };
	});
}

describe("rebaseSystemPromptSources", () => {
	const built: SystemPromptSources = {
		blocks: ["HEAD skill TAIL", "project"],
		sources: [
			{ id: "base", kind: "base", label: "omp", block: 0, start: 0, end: 15 },
			{ id: "skill-0", kind: "skills", label: "s", block: 0, start: 5, end: 10 },
			{ id: "p", kind: "project-context", label: "p", block: 1, start: 0, end: 7 },
		],
	};

	it("labels text an edit inserts and shifts the sources after it", () => {
		const next = rebaseSystemPromptSources(built, ["HEAD NEW skill TAIL", "project"], EXTENSION);
		expect(next.sources.filter(source => source.block === 0)).toEqual([
			expect.objectContaining({ kind: "base", start: 0, end: 19 }),
			expect.objectContaining({ kind: "extension", path: "/ext.ts", start: 5, end: 9 }),
			expect.objectContaining({ kind: "skills", start: 9, end: 14 }),
		]);
	});

	it("keeps the sources of a block that moved and gives a replaced block to the author alone", () => {
		const next = rebaseSystemPromptSources(built, ["injected", "project", "rewritten"], EXTENSION);
		expect(next.sources.map(({ kind, block, start, end }) => ({ kind, block, start, end }))).toEqual([
			{ kind: "extension", block: 0, start: 0, end: 8 },
			{ kind: "project-context", block: 1, start: 0, end: 7 },
			{ kind: "extension", block: 2, start: 0, end: 9 },
		]);
	});

	it("clips a source an edit cuts across one edge of to the part outside the edit", () => {
		const withHead: SystemPromptSources = {
			...built,
			sources: [...built.sources, { id: "head", kind: "rules", label: "head", block: 0, start: 0, end: 4 }],
		};
		const next = rebaseSystemPromptSources(withHead, ["HEAXXill TAIL", "project"], EXTENSION);
		expect(labelsOf(next, 0, ["HEA", "XX", "ill", " TAIL"])).toEqual([
			{ kind: "rules", label: "head" },
			{ kind: "extension", label: "ext.ts" },
			{ kind: "skills", label: "s" },
			{ kind: "base", label: "omp" },
		]);
	});

	it("keeps each source of blocks an extension joined into one block", () => {
		const split: SystemPromptSources = {
			blocks: ["BASE skill", "EVAL", "PROJECT ctx"],
			sources: [
				{ id: "base", kind: "base", label: "omp", block: 0, start: 0, end: 10 },
				{ id: "skill-0", kind: "skills", label: "s", block: 0, start: 5, end: 10 },
				{ id: "eval", kind: "eval-prelude", label: "py", block: 1, start: 0, end: 4 },
				{ id: "project", kind: "project-context", label: "p", block: 2, start: 0, end: 11 },
				{ id: "instruction-0", kind: "instruction-files", label: "AGENTS.md", block: 2, start: 8, end: 11 },
			],
		};
		const joined = `<wrap>\n${split.blocks.join("\n\n")}\n</wrap>`;
		const next = rebaseSystemPromptSources(split, [joined], EXTENSION);
		expect(next.sources[0]).toMatchObject({ kind: "extension", start: 0, end: joined.length });
		expect(labelsOf(next, 0, ["<wrap>", "BASE", "skill", "EVAL", "PROJECT", "ctx", "</wrap>"])).toEqual([
			{ kind: "extension", label: "ext.ts" },
			{ kind: "base", label: "omp" },
			{ kind: "skills", label: "s" },
			{ kind: "eval-prelude", label: "py" },
			{ kind: "project-context", label: "p" },
			{ kind: "instruction-files", label: "AGENTS.md" },
			{ kind: "extension", label: "ext.ts" },
		]);
	});

	it("leaves a short previous block that a joined block holds mid-line by chance out of the join", () => {
		const split: SystemPromptSources = {
			blocks: ["one", "BASE skill", "PROJECT ctx"],
			sources: [
				{ id: "short", kind: "rules", label: "short", block: 0, start: 0, end: 3 },
				{ id: "base", kind: "base", label: "omp", block: 1, start: 0, end: 10 },
				{ id: "project", kind: "project-context", label: "p", block: 2, start: 0, end: 11 },
			],
		};
		const joined = `${split.blocks[1]}\n\n${split.blocks[2]}\n\nsomeone said hello`;
		const next = rebaseSystemPromptSources(split, [joined], EXTENSION);
		expect(next.sources.some(source => source.kind === "rules")).toBe(false);
		expect(labelsOf(next, 0, ["BASE", "PROJECT", "one said"])).toEqual([
			{ kind: "base", label: "omp" },
			{ kind: "project-context", label: "p" },
			{ kind: "extension", label: "ext.ts" },
		]);
	});
});

describe("effectiveSystemPromptSources", () => {
	const h = useSessionHarness();

	it("labels a turn override by the sources its base had at commit, after a rebuild replaced them", async () => {
		const base = ["HEAD SKILL_TEXT TAIL"];
		const override = [`${base[0]}\n\nEXTENSION_TEXT`];
		const { session, agent } = h.create({
			systemPrompt: base,
			systemPromptSources: {
				blocks: base,
				sources: [
					{ id: "base", kind: "base", label: "omp", block: 0, start: 0, end: base[0].length },
					{ id: "skill-0", kind: "skills", label: "s", block: 0, start: 5, end: 15 },
				],
			},
			extensionRunner: {
				emitBeforeAgentStart: async () => ({
					systemPrompt: override,
					systemPromptEdits: [{ extensionPath: "/ext.ts", systemPrompt: override }],
				}),
				emit: async () => undefined,
			} as unknown as ExtensionRunner,
			rebuildSystemPrompt: async () => ({
				systemPrompt: ["REBUILT"],
				sources: {
					blocks: ["REBUILT"],
					sources: [{ id: "base", kind: "base", label: "omp", block: 0, start: 0, end: 7 }],
				},
			}),
		});
		// A forced refresh lands mid-turn: it replaces the base and its sources, the override stays in effect.
		let refreshed = false;
		agent.addBeforeModelCallHook(async () => {
			if (refreshed) return;
			refreshed = true;
			await session.refreshBaseSystemPrompt();
		});
		await session.prompt("hello");
		await session.waitForIdle();

		expect(session.systemPromptSources?.blocks).toEqual(["REBUILT"]);
		expect(session.systemPrompt).toEqual(override);
		expect(labelsOf(session.effectiveSystemPromptSources, 0, ["HEAD", "SKILL_TEXT", "EXTENSION_TEXT"])).toEqual([
			{ kind: "base", label: "omp" },
			{ kind: "skills", label: "s" },
			{ kind: "extension", label: "/ext.ts" },
		]);
	});
});

describe("buildSystemPrompt sources", () => {
	const build = (cwd: string, overrides: Partial<BuildSystemPromptOptions>) =>
		buildSystemPrompt({
			cwd,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read"],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...overrides,
		});

	it("labels every slot that renders the tool command catalog and never a literal equal to it", async () => {
		using dir = TempDir.createSync("omp-prompt-sources-catalog-");
		const docs = "CATALOG_51e";
		const result = await build(dir.path(), {
			systemPromptTemplate: `${docs}\n\n{{toolCommandDocs}}\n\nmiddle\n\n{{toolCommandDocs}}`,
			toolCommandDocs: docs,
		});
		const text = result.systemPrompt[0];
		expect(text).toBe(`${docs}\n\n${docs}\n\nmiddle\n\n${docs}`);
		const second = text.indexOf(docs, 1);
		const third = text.lastIndexOf(docs);
		const catalogSpans = result.sources!.sources.filter(source => source.kind === "tool-commands");
		expect(catalogSpans.map(source => [source.start, source.end])).toEqual([
			[second, second + docs.length],
			[third, third + docs.length],
		]);
	});

	it("labels a skill that fills a loop-only template as the skill, not the template", async () => {
		using dir = TempDir.createSync("omp-prompt-sources-loop-");
		const result = await build(dir.path(), {
			systemPromptTemplate: "{% for skill in skills %}\n{{ skill.name }}: {{ skill.description }}\n{% endfor %}",
			systemPromptTemplatePath: "/templates/SYSTEM_TEMPLATE.md",
			skills: [
				{
					name: "solo",
					description: "the only skill",
					filePath: "/skills/solo/SKILL.md",
					baseDir: "/skills/solo",
					source: "project",
				},
			],
		});
		expect(result.systemPrompt[0]).toBe("solo: the only skill");
		expect(labelsOf(result.sources!, 0, ["solo"])).toEqual([{ kind: "skills", label: "solo" }]);
		expect(result.sources!.sources[0]).toMatchObject({
			kind: "template",
			path: "/templates/SYSTEM_TEMPLATE.md",
			start: 0,
			end: result.systemPrompt[0].length,
		});
	});

	it("labels a custom prompt read from a `customPrompt` path with that file", async () => {
		using dir = TempDir.createSync("omp-prompt-sources-custom-");
		const file = dir.join("SYSTEM.md");
		fs.writeFileSync(file, "CUSTOM_PROMPT_51e");
		const result = await build(dir.path(), { customPrompt: file });
		expect(labelsOf(result.sources!, 0, ["CUSTOM_PROMPT_51e"])).toEqual([{ kind: "custom-prompt", label: file }]);
		expect(result.sources!.sources.find(source => source.kind === "custom-prompt")?.path).toBe(file);
	});
});

it("reports where each nested @-import landed in the expanded text", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-at-import-ranges-"));
	try {
		fs.writeFileSync(path.join(dir, "outer.md"), "outer start\n@inner.md\nouter end");
		fs.writeFileSync(path.join(dir, "inner.md"), "INNER");
		const expanded = await expandAtImportsTracked("top\n@outer.md tail", path.join(dir, "root.md"));
		expect(expanded.text).toBe("top\nouter start\nINNER\nouter end tail");
		expect(
			expanded.imports.map(range => [path.basename(range.path), expanded.text.slice(range.start, range.end)]),
		).toEqual([
			["outer.md", "outer start\nINNER\nouter end"],
			["inner.md", "INNER"],
		]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("get_state systemPromptSources", () => {
	const PROXY = {
		baseUrl: "https://sources-proxy.example/v1",
		api: "openai-completions",
		auth: "none",
		models: [{ id: "flash", contextWindow: 128_000, maxTokens: 16_384 }],
	};
	let kit: LeanSessionKit;
	const originalAgentDir = getAgentDir();

	beforeEach(() => {
		kit = new LeanSessionKit("omp-system-prompt-sources-", {
			registry: (authStorage, modelsPath) => {
				fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "sources-proxy": PROXY } }));
				return new ModelRegistry(authStorage, modelsPath);
			},
		});
		// MCP discovery reads user-level config from the global agent dir and the home dir.
		setAgentDir(kit.dir.join("home", ".omp", "agent"));
		spyOn(os, "homedir").mockReturnValue(kit.dir.join("home"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		await kit[Symbol.asyncDispose]();
	});

	it("labels every block of a session with an extension, an MCP server, a skill, a context file and an appended prompt with an @-import", async () => {
		const project = kit.dir.join("project");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(
			path.join(project, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					instr: {
						type: "stdio",
						command: process.execPath,
						args: [path.join(import.meta.dir, "fixtures", "instructions-mcp.ts")],
					},
				},
			}),
		);
		const briefPath = path.join(project, "brief.md");
		const importedPath = path.join(project, "imported.md");
		fs.writeFileSync(briefPath, "BRIEF_START_51e.\n@imported.md\nBRIEF_END_51e.");
		fs.writeFileSync(importedPath, "IMPORTED_RULE_51e: reply in Latin.");
		const brief = await resolvePromptInputSource(briefPath, "append system prompt", { expandAtImports: true });
		const skillPath = path.join(project, "skills", "fixture-skill", "SKILL.md");
		const extension: ExtensionFactory = pi => {
			pi.registerTool({
				name: "fixture_tool",
				label: "Fixture",
				description: "fixture tool",
				parameters: pi.arktype({}),
				async execute() {
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			});
			pi.on("before_agent_start", event => ({
				systemPrompt: [`${event.systemPrompt[0]}\n\nEXTENSION_SENTINEL_51e`, ...event.systemPrompt.slice(1)],
			}));
		};
		// Edits the array the first extension returned in place, then returns it: its text is its own.
		const inPlaceExtension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				event.systemPrompt[0] = `${event.systemPrompt[0]}\n\nIN_PLACE_SENTINEL_51e`;
				return { systemPrompt: event.systemPrompt };
			});
		};
		const sdkTool: CustomTool = {
			name: "sdk_fixture_tool",
			label: "SDK fixture",
			description: "sdk fixture tool",
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		captureFetchBodies(undefined, { url: PROXY.baseUrl });
		const session = await kit.start({
			cwd: project,
			model: kit.modelRegistry.find("sources-proxy", "flash"),
			// Tool commands off: extension and MCP tools ride as top-level definitions, where `dumpTools` lists them.
			settings: Settings.isolated({
				"mcp.startupTimeoutMs": 0,
				"compaction.enabled": false,
				"tools.commands": false,
			}),
			enableMCP: true,
			extensions: [extension, inPlaceExtension],
			customTools: [sdkTool],
			skills: [
				{
					name: "fixture-skill",
					description: "SKILL_SENTINEL_51e fixture skill.",
					filePath: skillPath,
					baseDir: path.dirname(skillPath),
					source: "project",
				},
			],
			contextFiles: [{ path: "/fixture/AGENTS.md", content: "INSTRUCTION_SENTINEL_51e" }],
			appendSystemPrompt: brief?.text,
			appendSystemPromptSource: brief?.source,
		});
		await session.prompt("hello");
		await session.waitForIdle();

		const prompt = session.systemPrompt;
		const sources = describeSystemPromptSources(session);
		expect(sources.schemaVersion).toBe(1);
		expect(sources.blocks).toHaveLength(prompt.length);
		for (const [index, block] of sources.blocks.entries()) {
			expect(block.spans[0]).toMatchObject({ start: 0, end: prompt[index].length });
			expect(block.spans.every(span => span.kind !== "unattributed")).toBe(true);
		}
		expect(labelOf(sources, prompt, "EXTENSION_SENTINEL_51e").kind).toBe("extension");
		const inPlace = labelOf(sources, prompt, "IN_PLACE_SENTINEL_51e");
		expect(inPlace.kind).toBe("extension");
		expect(inPlace.label).not.toBe(labelOf(sources, prompt, "EXTENSION_SENTINEL_51e").label);
		expect(labelOf(sources, prompt, "⁂ Runtime")).toMatchObject({ kind: "base", label: "omp system prompt" });
		expect(labelOf(sources, prompt, "SKILL_SENTINEL_51e")).toMatchObject({
			kind: "skills",
			label: "fixture-skill",
			path: skillPath,
		});
		expect(labelOf(sources, prompt, "INSTRUCTION_SENTINEL_51e")).toMatchObject({
			kind: "instruction-files",
			label: "/fixture/AGENTS.md",
		});
		expect(labelOf(sources, prompt, SERVER_INSTRUCTIONS)).toMatchObject({ kind: "mcp-instructions", label: "instr" });
		expect(labelOf(sources, prompt, "BRIEF_START_51e")).toMatchObject({ kind: "append-prompt", path: briefPath });
		expect(labelOf(sources, prompt, "IMPORTED_RULE_51e")).toMatchObject({ kind: "at-import", path: importedPath });
		expect(labelOf(sources, prompt, "BRIEF_END_51e")).toMatchObject({ kind: "append-prompt", path: briefPath });
		expect(labelOf(sources, prompt, "## User Instructions").kind).toBe("project-context");

		const tools = session.agent.state.tools.map(tool => tool.name);
		expect(sources.tools.map(tool => tool.name)).toEqual(tools);
		const origin = (name: string) => sources.tools.find(tool => tool.name === name);
		expect(origin("read")).toMatchObject({ origin: "builtin" });
		expect(origin("fixture_tool")).toMatchObject({ origin: "extension" });
		expect(origin("mcp__instr_do_thing")).toMatchObject({ origin: "mcp", mcpServer: "instr" });
		expect(origin("sdk_fixture_tool")).toEqual({ name: "sdk_fixture_tool", origin: "sdk" });
	}, 30_000);

	it("labels block 0 with the template file `--system-prompt-template` read", async () => {
		const project = kit.dir.join("project");
		fs.mkdirSync(project, { recursive: true });
		const templatePath = kit.dir.join("template.md");
		fs.writeFileSync(templatePath, "TEMPLATE_SENTINEL_51e for {{cwd}}");
		const settings = Settings.isolated({ "compaction.enabled": false });
		const options = await buildSessionOptions(
			parseArgs(["--mode", "rpc", "--system-prompt-template", templatePath]),
			[],
			SessionManager.inMemory(),
			kit.modelRegistry,
			settings,
		);
		const session = await kit.start({ ...options, cwd: project, settings });
		const sources = describeSystemPromptSources(session);
		expect(labelOf(sources, session.systemPrompt, "TEMPLATE_SENTINEL_51e")).toEqual({
			kind: "template",
			label: templatePath,
			path: templatePath,
		});
	});
});
