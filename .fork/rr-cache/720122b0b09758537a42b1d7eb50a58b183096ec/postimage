import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSystemPrompt as buildSdkSystemPrompt,
	type BuildSystemPromptOptions as SdkPromptOptions,
} from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	buildSystemPromptToolMetadata,
	DEFAULT_SYSTEM_PROMPT_TOOL_NAMES,
	projectSystemPromptToolMetadata,
	type SystemPromptToolMetadata,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { createTools, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const TOOLS = new Map<string, SystemPromptToolMetadata>([
	[
		"read",
		{
			label: "Read",
			description: "Reads files from disk.",
			readsSkillUris: true,
			parameters: { type: "object", properties: { path: { type: "string" } } },
		},
	],
	[
		"bash",
		{
			label: "Bash",
			description: "Executes a shell command.",
			readsSkillUris: true,
			parameters: { type: "object", properties: { command: { type: "string" } } },
		},
	],
]);

const DIRECT_WEB_SEARCH: SystemPromptToolMetadata = {
	label: "Direct Web",
	description: "Provider-callable direct search.",
	parameters: { type: "object", properties: {} },
};

const SDK_TOOL: Tool = {
	name: "sdk_custom",
	label: "SDK Custom",
	description: "SDK-provided custom tool.",
	parameters: { type: "object", properties: {} },
	approval: "read",
	async execute() {
		return { content: [{ type: "text", text: "ok" }] };
	},
};

type GetterCounts = Record<"label" | "wireName" | "description" | "parameters" | "examples", number>;
const NO_READS: GetterCounts = { label: 0, wireName: 0, description: 0, parameters: 0, examples: 0 };
const NAME_READS: GetterCounts = { ...NO_READS, label: 1, wireName: 1 };

/**
 * Tool metadata whose getters count their reads. `values` supplies each getter's value; a getter without one
 * throws, proving it was never read.
 */
function countingTool(
	name: string,
	reads: Map<string, GetterCounts>,
	values: () => Partial<Record<keyof GetterCounts, unknown>>,
): Tool & { wireName?: string } {
	const counts = { ...NO_READS };
	reads.set(name, counts);
	const read = (key: keyof GetterCounts) => {
		counts[key] += 1;
		const all = values();
		if (!(key in all)) throw new Error(`${name} ${key} getter was read`);
		return all[key] as never;
	};
	return {
		name,
		approval: "read",
		get label() {
			return read("label");
		},
		get customWireName() {
			return read("wireName");
		},
		get wireName() {
			return read("wireName");
		},
		get description() {
			return read("description");
		},
		get parameters() {
			return read("parameters");
		},
		get examples() {
			return read("examples");
		},
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
	};
}

/** The tool list section, across prompt layouts: up to the next top-level or regular section heading. */
function inventoryFrom(text: string): string {
	const start =
		["# Tool Inventory", "# Inventory"].map(header => text.indexOf(header)).find(index => index >= 0) ?? -1;
	expect(start).toBeGreaterThan(-1);
	const ends = ["\nENV\n", "\nTOOL POLICY", "\n§ ", "\n⁂ ", "\n# "]
		.map(marker => text.indexOf(marker, start + 1))
		.filter(index => index > start);
	return text.slice(start, ends.length > 0 ? Math.min(...ends) : text.length);
}

/** Tool names on the compact inventory line. */
const inventoryNames = (text: string) => (inventoryFrom(text).trim().split("\n")[1] ?? "").split(", ");

describe("system prompt tool inventory", () => {
	let tempDir = "";
	let tempHomeDir = "";
	let originalHome: string | undefined;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-inv-"));
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prompt-inv-home-"));
		originalHome = process.env.HOME;
		process.env.HOME = tempHomeDir;
	});

	afterEach(cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome })));

	/** Builds the prompt with empty context; returns its blocks and their joined text. */
	async function prompt(options: Partial<BuildSystemPromptOptions> = {}) {
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		return { blocks: systemPrompt, text: systemPrompt.join("\n\n") };
	}

	const skill = (name: string, hide?: boolean) => ({
		name,
		description: `${name} description`,
		filePath: path.join(tempDir, "SKILL.md"),
		baseDir: tempDir,
		source: "test",
		...(hide ? { hide } : {}),
	});

	function toolSession(settings = Settings.isolated()): ToolSession {
		return { cwd: tempDir, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings };
	}

	it("builds full metadata from tools, applying the legacy overrides map", () => {
		const tools = new Map([[SDK_TOOL.name, SDK_TOOL]]);
		expect([...buildSystemPromptToolMetadata(tools).entries()]).toEqual([
			[
				"sdk_custom",
				expect.objectContaining({
					label: "SDK Custom",
					description: "SDK-provided custom tool.",
					parameters: { type: "object", properties: {} },
				}),
			],
		]);
		const overrides = { label: "Overridden label", description: "Overridden.", wireName: "sdk_custom_wire" };
		expect(buildSystemPromptToolMetadata(tools, { sdk_custom: overrides }).get("sdk_custom")).toMatchObject({
			...overrides,
			parameters: { type: "object", properties: {} },
		});
	});

	it("snapshots every full metadata getter once per rebuild and keeps fresh values", async () => {
		let revision = 1;
		const reads = new Map<string, GetterCounts>();
		const values = (name: string) => () => ({
			label: `${name} label r${revision}`,
			wireName: `${name}_wire_r${revision}`,
			description: `${name} description r${revision}`,
			parameters: {
				type: "object",
				properties: { [`arg_r${revision}`]: { type: "string" } },
				required: [`arg_r${revision}`],
			},
			examples: [{ caption: `${name} example r${revision}`, note: `note r${revision}` }],
		});
		const tools = new Map<string, Tool>(
			["read", "edit"].map(name => [name, countingTool(name, reads, values(name))]),
		);
		const allReads = (n: number) =>
			[...reads.values()].map(() => ({ label: n, wireName: n, description: n, parameters: n, examples: n }));

		const first = projectSystemPromptToolMetadata(tools, { mode: "full" });
		expect([...first.keys()]).toEqual(["read", "edit"]);
		expect(first.get("edit")).toEqual(values("edit")());
		expect([...reads.values()]).toEqual(allReads(1));

		const render = async (tools: Map<string, SystemPromptToolMetadata>) =>
			(await prompt({ toolNames: ["edit", "read"], tools, nativeTools: false, inlineToolDescriptors: false })).text;
		const firstText = await render(first);
		expect(firstText.indexOf("type edit_wire_r1 = (")).toBeLessThan(firstText.indexOf("type read_wire_r1 = ("));
		expect(firstText).toContain("edit description r1");
		expect(firstText).toContain("arg_r1: string,");

		revision = 2;
		const second = projectSystemPromptToolMetadata(tools, { mode: "full" });
		expect(second.get("edit")).toMatchObject({ description: "edit description r2", wireName: "edit_wire_r2" });
		expect(first.get("edit")?.description).toBe("edit description r1");
		expect([...reads.values()]).toEqual(allReads(2));
		const text = await render(second);
		expect(text.indexOf("type edit_wire_r2 = (")).toBeLessThan(text.indexOf("type read_wire_r2 = ("));
		expect(text).toContain("arg_r2: string,");
		expect(text).not.toContain("edit description r1");
	});

	it("projects compact metadata in active order and renders a native inventory without reading descriptors", async () => {
		const reads = new Map<string, GetterCounts>();
		const tools = new Map<string, Tool>([
			["inactive", countingTool("inactive", reads, () => ({ label: "Inactive", wireName: undefined }))],
			["read", countingTool("read", reads, () => ({ label: "Read", wireName: undefined }))],
			["edit", countingTool("edit", reads, () => ({ label: "Edit", wireName: "apply_patch" }))],
		]);

		const metadata = projectSystemPromptToolMetadata(tools, { mode: "compact", toolNames: ["edit", "read"] });
		expect([...metadata.keys()]).toEqual(["edit", "read"]);
		expect(metadata.get("edit")).toMatchObject({ label: "Edit", wireName: "apply_patch" });
		expect(Object.fromEntries(reads)).toEqual({ inactive: NO_READS, read: NAME_READS, edit: NAME_READS });

		const { text } = await prompt({
			toolNames: ["edit", "read"],
			tools: metadata,
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		expect(inventoryFrom(text).trim()).toBe("# Tool Inventory\napply_patch, read");

		// Rendering raw metadata reads only names too: no descriptor records are constructed.
		reads.clear();
		const raw = new Map<string, SystemPromptToolMetadata>([
			["read", countingTool("read", reads, () => ({ label: "Read", wireName: undefined }))],
			["edit", countingTool("edit", reads, () => ({ label: "Edit", wireName: "apply_patch" }))],
		]);
		const native = await prompt({
			toolNames: ["edit", "read"],
			tools: raw,
			nativeTools: true,
			inlineToolDescriptors: false,
		});
		expect(inventoryFrom(native.text).trim()).toBe("# Tool Inventory\napply_patch, read");
		expect([...reads.values()]).toEqual([NAME_READS, NAME_READS]);
	});

	it.each([
		{ nativeTools: true, inlineToolDescriptors: false, namespace: false },
		{ nativeTools: false, inlineToolDescriptors: false, namespace: true },
		{ nativeTools: true, inlineToolDescriptors: true, namespace: true },
	])(
		"renders the functions namespace only for non-native tools or inlined descriptors: %o",
		async ({ nativeTools, inlineToolDescriptors, namespace }) => {
			const { text } = await prompt({
				toolNames: ["read", "bash"],
				tools: TOOLS,
				nativeTools,
				inlineToolDescriptors,
			});
			if (namespace) {
				expect(text).toContain("namespace functions {");
				expect(text).toContain("type read = (_: {");
				expect(text).toContain("Executes a shell command.");
				expect(text).not.toContain("\nread, bash");
				expect(text).not.toContain("<tool name=");
			} else {
				expect(inventoryNames(text)).toEqual(["read", "bash"]);
				expect(text).not.toContain("namespace functions");
				expect(text).not.toContain("Reads files from disk.");
			}
		},
	);

	it("references mounted-only tools by their bare command name", async () => {
		const { text } = await prompt({
			toolNames: ["read", "bash"],
			tools: TOOLS,
			mountedCommands: [{ name: "lsp", summary: "Language server." }],
		});
		expect(text).toContain("MUST use `lsp` for definitions");
		expect(text).toContain("MUST run `lsp` references first");
	});

	it.each([
		{ toolNames: ["bash"], mountedCommands: [], expected: null },
		{ toolNames: ["edit"], mountedCommands: [], expected: "`apply_patch`" },
		{
			toolNames: ["edit", "read"],
			mountedCommands: [{ name: "grep", summary: "Search files." }],
			expected: "`read`/`apply_patch`",
		},
		{
			toolNames: ["edit", "read", "find"],
			mountedCommands: [{ name: "grep", summary: "Search files." }],
			expected: "`read`/`find`/`apply_patch`",
		},
	])(
		"lists only available workspace path tools in guidance: $toolNames",
		async ({ toolNames, mountedCommands, expected }) => {
			const tools = new Map(TOOLS);
			tools.set("edit", { label: "Edit", description: "Edits files.", wireName: "apply_patch" });
			const { blocks } = await prompt({
				toolNames: [...toolNames],
				tools,
				mountedCommands: [...mountedCommands],
				additionalWorkspaceRoots: [tempHomeDir],
			});
			const project = blocks.at(-1);
			expect(project).toContain("<workspace-roots>");
			if (expected === null) expect(project).not.toContain("Use absolute paths under these roots");
			else expect(project).toContain(`Use absolute paths under these roots to ${expected}.`);
		},
	);

	it("renders exactly one of the map-unknown-code, explore and inline-first delegation rules per bias", async () => {
		const rules = async (delegationBias: DelegationBias, eagerTasks: boolean) => {
			const { blocks } = await prompt({ toolNames: ["read", "task"], delegationBias, eagerTasks });
			return ["Map unknown code via `task`", "Unfamiliar subsystem?", "Inline first."].map(
				needle => blocks[0].split(needle).length - 1,
			);
		};
		expect(await rules("eager", false)).toEqual([1, 0, 0]);
		expect(await rules("eager", true)).toEqual([1, 0, 0]);
		expect(await rules("balanced", false)).toEqual([0, 1, 0]);
		expect(await rules("balanced", true)).toEqual([1, 0, 0]);
		expect(await rules("restrained", true)).toEqual([1, 0, 0]);
		expect(await rules("restrained", false)).toEqual([0, 0, 1]);
		expect(await rules("gated", true)).toEqual([0, 0, 0]);
	});

	it("appends each advertised prelude's guidance as its own block, keeping preludes out of the inventory", async () => {
		const tools = new Map(TOOLS);
		tools.set("eval", {
			label: "Eval",
			description: "Runs code cells.",
			parameters: { type: "object", properties: {} },
		});
		const { blocks, text } = await prompt({
			toolNames: ["read", "eval"],
			tools,
			nativeTools: true,
			inlineToolDescriptors: true,
			evalPreludes: [{ name: "browser" }, { name: "computer", guidance: "COMPUTER-GUIDANCE" }],
		});
		expect(blocks[1]).toBe("COMPUTER-GUIDANCE");
		expect(blocks.filter(block => block.includes("COMPUTER-GUIDANCE"))).toHaveLength(1);
		// Prelude names still drive the verification bullets.
		expect(blocks[0]).toContain("Desktop: eval `computer` helpers");
		expect(blocks[0]).not.toContain("No runtime for changed surface");
		expect(text).toContain("type eval = (");
		expect(text).not.toContain("type computer = (");
	});

	it.each([
		{ nativeTools: true, directDefinition: false },
		{ nativeTools: false, directDefinition: false },
		{ nativeTools: true, directDefinition: true },
		{ nativeTools: false, directDefinition: true },
	])(
		"lists a mounted command in the inventory only when a direct tool shares its name: %o",
		async ({ nativeTools, directDefinition }) => {
			const tools = new Map(TOOLS);
			if (directDefinition) tools.set("web_search", DIRECT_WEB_SEARCH);
			const { text } = await prompt({
				toolNames: ["read", "web_search"],
				tools,
				nativeTools,
				inlineToolDescriptors: false,
				mountedCommands: [{ name: "web_search", summary: "Searches the web." }],
				toolCommandDocs: "Mounted web search documentation.",
			});
			const inventory = nativeTools ? inventoryFrom(text) : text;

			if (directDefinition) {
				expect(inventory).toContain(nativeTools ? "\nread, web_search" : "type web_search = (");
				if (!nativeTools) expect(inventory).toContain(DIRECT_WEB_SEARCH.description);
			} else {
				expect(inventory).toContain(nativeTools ? "\nread" : "type read = (_: {");
				expect(inventory).not.toContain(nativeTools ? "web_search" : "type web_search = (");
				expect(text).toContain("# Tool Commands");
				expect(text).toContain("Mounted web search documentation.");
			}
		},
	);

	it("uses a conservative fallback inventory and keeps visible skills when no tools map is provided", async () => {
		const { text } = await prompt({ skills: [skill("prompt-authoring")] });
		expect(inventoryNames(text)).toEqual([...DEFAULT_SYSTEM_PROMPT_TOOL_NAMES]);
		expect(text).toContain("- prompt-authoring: prompt-authoring description");
	});

	it("omits eval guidance from tools and prompt when every eval backend is disabled", async () => {
		const tools = await createTools(toolSession(Settings.isolated({ "eval.py": false, "eval.js": false })), [
			"bash",
			"eval",
		]);
		const toolNames = tools.map(tool => tool.name);
		expect(toolNames).toEqual(["bash"]);
		expect(tools[0].description).not.toContain("`eval`");

		const { text } = await prompt({
			toolNames,
			tools: buildSystemPromptToolMetadata(new Map(tools.map(tool => [tool.name, tool]))),
			nativeTools: true,
			inlineToolDescriptors: true,
		});
		expect(text).not.toContain("Default for any compute");
		expect(text).not.toContain("use `eval` cells");
	});

	describe("skill URL guidance", () => {
		const fetchReader = () => new Map([["fetch", { ...SDK_TOOL, name: "fetch", readsSkillUris: true }]]);
		it.each<{
			name: string;
			options: () => Partial<BuildSystemPromptOptions>;
			guidance: boolean;
			listed?: boolean;
		}>([
			{
				name: "an override suppresses the skill URI reader",
				options: () => ({
					toolNames: ["read"],
					tools: buildSystemPromptToolMetadata(
						new Map([["read", { ...SDK_TOOL, name: "read", readsSkillUris: true }]]),
						{
							read: { readsSkillUris: false },
						},
					),
				}),
				guidance: false,
			},
			{
				name: "an override declares a skill URI reader",
				options: () => ({
					toolNames: ["custom-read"],
					tools: buildSystemPromptToolMetadata(new Map([["custom-read", { ...SDK_TOOL, name: "custom-read" }]]), {
						"custom-read": { readsSkillUris: true },
					}),
				}),
				guidance: true,
				listed: true,
			},
			{
				name: "a custom tool declares a skill URI reader",
				options: () => ({
					toolNames: ["fetch"],
					tools: new Map([
						...TOOLS,
						["fetch", { label: "Fetch", description: "Fetches URLs.", readsSkillUris: true }],
					]),
				}),
				guidance: true,
				listed: true,
			},
			{
				// Production compact projection (sdk.ts) joins mounted names into the direct names.
				name: "the reader is mounted",
				options: () => ({
					toolNames: [],
					tools: projectSystemPromptToolMetadata(fetchReader(), { mode: "compact", toolNames: ["fetch"] }),
					mountedCommands: [{ name: "fetch", summary: "Fetches URLs." }],
				}),
				guidance: true,
				listed: true,
			},
			{
				name: "compact projection drops the mounted reader",
				options: () => ({
					toolNames: [],
					tools: projectSystemPromptToolMetadata(fetchReader(), { mode: "compact", toolNames: [] }),
					mountedCommands: [{ name: "fetch", summary: "Fetches URLs." }],
				}),
				guidance: false,
			},
			{
				name: "bash is the only skill reader",
				options: () => ({ toolNames: ["bash"], tools: TOOLS }),
				guidance: true,
				listed: true,
			},
			{
				name: "find is the only resolver",
				options: () => ({ toolNames: ["find"], tools: TOOLS }),
				guidance: false,
				listed: false,
			},
			{
				name: "skills are hidden",
				options: () => ({ toolNames: ["read"], tools: TOOLS, skills: [skill("hidden-workflow", true)] }),
				guidance: true,
				listed: false,
			},
			{
				name: "skills are hidden under a custom prompt",
				options: () => ({
					toolNames: ["read"],
					tools: TOOLS,
					skills: [skill("hidden-workflow", true)],
					resolvedCustomPrompt: "Custom instructions.",
				}),
				guidance: true,
				listed: false,
			},
			{
				name: "no skills are loaded",
				options: () => ({ toolNames: ["read"], tools: TOOLS, skills: [] }),
				guidance: false,
			},
			{
				name: "a custom prompt has no skills",
				options: () => ({
					toolNames: ["read"],
					tools: TOOLS,
					skills: [],
					resolvedCustomPrompt: "Custom instructions.",
				}),
				guidance: false,
			},
		])("renders guidance only when a reader can open it: $name", async ({ options, guidance, listed }) => {
			const opts = { skills: [skill("the-skill")], ...options() };
			const { text } = await prompt(opts);
			if (!guidance && !opts.resolvedCustomPrompt) expect(text).toContain("# Internal URLs");
			expect(text.includes("skill://<name>")).toBe(guidance);
			const name = opts.skills[0]?.name;
			if (listed !== undefined && name) expect(text.includes(name)).toBe(listed);
			if (opts.resolvedCustomPrompt) expect(text).toContain(opts.resolvedCustomPrompt);
		});

		it("follows the SDK wrapper's provided tools", async () => {
			const sdkPrompt = async (options: SdkPromptOptions) =>
				(await buildSdkSystemPrompt({ cwd: tempDir, contextFiles: [], ...options })).systemPrompt.join("\n\n");

			expect(inventoryNames(await sdkPrompt({ skills: [], tools: [SDK_TOOL] }))).toEqual(["sdk_custom"]);
			const empty = await sdkPrompt({ skills: [skill("sdk-only-skill")], tools: [] });
			expect(empty).not.toContain("# Inventory");
			expect(empty).not.toContain("# Tool Inventory");
			expect(empty).not.toContain("skill://<name>");
			// A custom tool named read is no skill URI reader.
			const customRead = await sdkPrompt({
				customPrompt: "Custom instructions.",
				skills: [skill("hidden-sdk-skill", true)],
				tools: [{ ...SDK_TOOL, name: "read" }],
			});
			expect(customRead).toContain("Custom instructions.");
			expect(customRead).not.toContain("skill://<name>");

			// Real tools advertise loaded skills in the prompt but keep guidance out of their own definitions.
			const session = { ...toolSession(), skills: [skill("provider-skill")] };
			const tools = await createTools(session, ["read", "bash"]);
			expect(tools.find(tool => tool.name === "bash")?.description).not.toContain("skill://");
			expect(await sdkPrompt({ skills: session.skills, tools })).toContain("skill://<name>");
		});
	});

	it("renders scout and todo guidance only when those tools are available", async () => {
		const scout = async (scoutAvailable: boolean) =>
			(await prompt({ toolNames: ["read", "bash", "task"], tools: TOOLS, delegationBias: "eager", scoutAvailable }))
				.text;
		expect(await scout(true)).toContain("read-only scout");
		expect(await scout(false)).not.toContain("read-only scout");

		const todo = async (toolNames: string[]) =>
			(await prompt({ toolNames, tools: TOOLS, nativeTools: true, inlineToolDescriptors: false })).text;
		expect(await todo(["read", "bash", "todo"])).toContain("Update todos");
		expect(await todo(["read", "bash"])).not.toContain("Update todos");
	});

	// A session without `read` cannot open `help://read/urls`, so the grammar that link stands for must ship inline.
	it("links the internal URL reference only while read can fetch it", async () => {
		const base = { tools: TOOLS, nativeTools: true, inlineToolDescriptors: false };
		const withRead = (await prompt({ ...base, toolNames: ["read", "bash"] })).text;
		expect(withRead).toContain("help://read/urls");
		expect(withRead).not.toContain("named service");

		const withoutRead = (await prompt({ ...base, toolNames: ["bash"] })).text;
		expect(withoutRead).not.toContain("help://read/urls");
		expect(withoutRead).toContain("named service");
	});
});
