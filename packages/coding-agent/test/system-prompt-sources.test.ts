import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { expandAtImportsTracked } from "@oh-my-pi/pi-coding-agent/discovery/at-imports";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { describeSystemPromptSources } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-system-prompt-sources";
import type { RpcSystemPromptSources } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { SystemPromptSources } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { rebaseSystemPromptSources } from "@oh-my-pi/pi-coding-agent/session/system-prompt-sources";
import { resolvePromptInputSource } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { SERVER_INSTRUCTIONS } from "./fixtures/instructions-mcp";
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

	it("drops a source the edit cut across the edge of", () => {
		const next = rebaseSystemPromptSources(built, ["HEAXXill TAIL", "project"], EXTENSION);
		expect(next.sources.some(source => source.kind === "skills")).toBe(false);
		expect(next.sources.filter(source => source.block === 0).map(source => source.kind)).toEqual([
			"base",
			"extension",
		]);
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
			extensions: [extension],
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
	}, 30_000);
});
