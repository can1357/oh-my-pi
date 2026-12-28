import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { cfgSystemPromptTemplates } from "@oh-my-pi/pi-coding-agent/session/settings";
import { CONFIG_DIR_NAME, getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const MALFORMED = "{% if eagerTasks %}";
const CONFLICT = "systemPromptTemplate cannot be combined with a literal custom system prompt";

let kit: LeanSessionKit;
const originalAgentDir = getAgentDir();
beforeEach(() => {
	kit = new LeanSessionKit("omp-sdk-system-prompt-template-", { keys: ["openai"] });
	// User-level SYSTEM.md / SYSTEM_TEMPLATE.md come from the global agent dir and outrank the templates under test.
	setAgentDir(kit.dir.join("global-agent"));
});
afterEach(async () => {
	setAgentDir(originalAgentDir);
	await kit[Symbol.asyncDispose]();
});

/** Starts a session in `<kit>/project`, whose project-level SYSTEM_TEMPLATE.md is `nativeTemplate`. */
async function start(options: Partial<CreateAgentSessionOptions>, nativeTemplate?: string) {
	const cwd = kit.dir.join("project");
	if (nativeTemplate !== undefined)
		await Bun.write(kit.dir.join("project", CONFIG_DIR_NAME, "SYSTEM_TEMPLATE.md"), nativeTemplate);
	return kit.start({ cwd, agentDir: kit.dir.join("agent"), settings: Settings.isolated(), ...options });
}

describe("SDK systemPrompt replacements", () => {
	it.each<{ lane: string; native: string; systemPrompt: string | string[] }>([
		{ lane: "a fixed string over a malformed", native: MALFORMED, systemPrompt: "sdk fixed prompt" },
		{
			lane: "fixed blocks over an empty",
			native: " \n\t",
			systemPrompt: ["sdk fixed block one", "sdk fixed block two"],
		},
	])("uses $lane native template without loading it", async ({ native, systemPrompt }) => {
		const session = await start({ systemPrompt }, native);
		expect(session.systemPrompt).toEqual([systemPrompt].flat());
	});

	it.each<Partial<CreateAgentSessionOptions>>([
		{
			systemPrompt: "sdk fixed prompt",
			systemPromptTemplate: "explicit {{model}}",
			customSystemPrompt: "explicit literal",
		},
		{ systemPrompt: [], systemPromptTemplate: "", customSystemPrompt: "" },
	])("rejects an explicit template combined with a literal (%#)", async options => {
		await expect(start(options, MALFORMED)).rejects.toThrow(CONFLICT);
	});

	it("falls back to the bundled prompt for callbacks when the native template is malformed", async () => {
		let defaultPrompt: string[] = [];
		const session = await start(
			{
				systemPrompt: prompt => {
					defaultPrompt = prompt;
					return "callback replacement";
				},
			},
			MALFORMED,
		);
		expect(defaultPrompt.join("\n\n")).toContain("⁂ Tool Policy");
		expect(session.systemPrompt).toEqual(["callback replacement"]);
	});

	it("applies task.eager to the main agent prompt only, never to subagents", async () => {
		const render = async (taskDepth: number) => {
			const session = await start(
				{ systemPrompt: prompt => prompt, settings: Settings.isolated({ "task.eager": "always" }), taskDepth },
				"{% if eagerTasks %}EAGER{% else %}MODEL_POLICY{% endif %}",
			);
			return session.systemPrompt.join("\n\n");
		};
		expect(await render(0)).toContain("EAGER");
		const subagentPrompt = await render(1);
		expect(subagentPrompt).toContain("MODEL_POLICY");
		expect(subagentPrompt).not.toContain("EAGER");
	});

	it("attributes instruction files a prompt callback keeps while appending a block", async () => {
		const session = await start(
			{
				systemPrompt: prompt => [...prompt, "Additional policy."],
				contextFiles: [{ path: "/fixture/instructions.md", content: "Retained instruction" }],
			},
			"Fixture policy.",
		);
		const data = buildSessionContextView(session);
		expect(data.categories.find(category => category.id === "instruction-files")?.entries).toEqual([
			expect.objectContaining({ text: expect.stringContaining("Retained instruction") }),
		]);
		expect(data.notices).toEqual([]);
	});
});

describe("/reload re-reads prompt files", () => {
	it("tree refreshes live descendants only", async () => {
		const file = kit.dir.join("tree-template.md");
		await Bun.write(file, "TREE v1");
		const agentRegistry = new AgentRegistry();
		const promptFiles = { systemPromptTemplateFile: file };
		const main = await start({ agentRegistry, agentId: "Main", promptFiles });
		const sub = (agentId: string, parentAgentId: string) =>
			start({ agentRegistry, agentId, parentAgentId, parentTaskPrefix: agentId, taskDepth: 1, promptFiles });
		const child = await sub("0-Child", "Main");
		const grandchild = await sub("0-Child-0-Grand", "0-Child");
		// A parent cycle outside the tree (reclaimed ids) must end the walk, not hang it.
		agentRegistry.register({ id: "Loop-A", displayName: "a", kind: "sub", parentId: "Loop-B", session: null });
		agentRegistry.register({ id: "Loop-B", displayName: "b", kind: "sub", parentId: "Loop-A", session: null });
		const unrelated = await sub("1-Other", "Loop-A");
		for (const session of [main, child, grandchild, unrelated]) await session.foldHead();
		await Bun.write(file, "TREE v2");
		expect(await main.reloadSubagents()).toEqual({ reloaded: 2, changed: 2, failed: [] });
		expect(child.systemPrompt[0]).toBe("TREE v2");
		expect(grandchild.systemPrompt[0]).toBe("TREE v2");
		expect(main.systemPrompt[0]).toBe("TREE v1");
		expect(unrelated.systemPrompt[0]).toBe("TREE v1");
	});

	it("applies edits to discovered SYSTEM_TEMPLATE.md and APPEND_SYSTEM.md", async () => {
		const appendFile = kit.dir.join("global-agent", "APPEND_SYSTEM.md");
		await Bun.write(appendFile, "APPEND v1");
		const session = await start({ promptFiles: {} }, "TEMPLATE v1");
		expect(session.systemPrompt.join("\n")).toContain("TEMPLATE v1");
		expect(session.systemPrompt.join("\n")).toContain("APPEND v1");
		await Bun.write(kit.dir.join("project", CONFIG_DIR_NAME, "SYSTEM_TEMPLATE.md"), "TEMPLATE v2");
		await Bun.write(appendFile, "APPEND v2");
		expect(await session.foldHead()).toBe("folded");
		const text = session.systemPrompt.join("\n");
		expect(text).toContain("TEMPLATE v2");
		expect(text).toContain("APPEND v2");
		expect(text).not.toContain("v1");
	});

	it("applies edits to a --system-prompt-template file", async () => {
		const file = kit.dir.join("cli-template.md");
		await Bun.write(file, "CLI TEMPLATE v1");
		const session = await start({ promptFiles: { systemPromptTemplateFile: file } });
		expect(session.systemPrompt[0]).toBe("CLI TEMPLATE v1");
		await Bun.write(file, "CLI TEMPLATE v2");
		expect(await session.foldHead()).toBe("folded");
		expect(session.systemPrompt[0]).toBe("CLI TEMPLATE v2");
		expect(await session.foldHead()).toBe("unchanged");
	});

	it("keeps the last loaded --system-prompt-template text when the file goes missing or empty", async () => {
		const file = kit.dir.join("cli-template.md");
		await Bun.write(file, "CLI TEMPLATE v1");
		const session = await start({ promptFiles: { systemPromptTemplateFile: file } });
		// A fresh session has no committed head yet; the first fold commits it.
		await session.foldHead();
		await Bun.write(file, "");
		expect(await session.foldHead()).toBe("unchanged");
		await fs.rm(file);
		expect(await session.foldHead()).toBe("unchanged");
		expect(session.systemPrompt[0]).toBe("CLI TEMPLATE v1");
	});

	it("reports a change a reload already applied", async () => {
		const appendFile = kit.dir.join("global-agent", "APPEND_SYSTEM.md");
		const session = await start({ promptFiles: {} });
		// Commit an unsent head, so the reload's own proposal folds it and leaves nothing for /reload to diff.
		await session.foldHead();
		expect(
			await session.foldHead(async () => {
				await Bun.write(appendFile, "APPEND FROM RELOAD");
				// What `/reload keep` runs: a skill refresh that proposes (and, cold, commits) the head.
				await session.refreshSkills();
			}),
		).toBe("folded");
		expect(session.systemPrompt.join("\n")).toContain("APPEND FROM RELOAD");
	});
});

describe("SDK per-model system prompt templates", () => {
	it("swaps the template on a model switch that leaves the hidden-model prompt key unchanged", async () => {
		const mini = getBundledModel("openai", "gpt-4o-mini");
		const full = getBundledModel("openai", "gpt-4o");
		// With `includeModelInPrompt: false` a switch rebuilds only on a changed delegation bias or inline-descriptor
		// decision (neither differs here: same bias, both non-Gemini), so only the template change can rebuild.
		expect(resolveDelegationBias(full)).toBe(resolveDelegationBias(mini));
		await Bun.write(kit.dir.join("mini.md"), "MINI TEMPLATE");
		const session = await start({
			settings: Settings.isolated({
				includeModelInPrompt: false,
				systemPromptTemplates: { "gpt-4o-mini": kit.dir.join("mini.md") },
			}),
		});
		expect(session.agent.state.systemPrompt[0]).toBe("MINI TEMPLATE");
		await session.setModel(full);
		expect(session.agent.state.systemPrompt[0]).not.toContain("MINI TEMPLATE");
		await session.setModel(mini);
		expect(session.agent.state.systemPrompt[0]).toBe("MINI TEMPLATE");
	});

	it("rebuilds the prompt when systemPromptTemplates changes mid-session", async () => {
		const session = await start({});
		expect(session.agent.state.systemPrompt[0]).not.toContain("EDITED TEMPLATE");
		await Bun.write(kit.dir.join("edited.md"), "EDITED TEMPLATE");
		// Every effective settings change proposes one head refresh; with no cached reply it folds at once.
		const propose = session.proposeHeadRefresh.bind(session);
		const proposed = Promise.withResolvers<void>();
		const proposeSpy = spyOn(session, "proposeHeadRefresh").mockImplementation(commitIf => {
			const rebuild = propose(commitIf);
			proposed.resolve(rebuild);
			return rebuild;
		});
		try {
			cfgSystemPromptTemplates.override(session.settings, { "gpt-4o-mini": kit.dir.join("edited.md") });
			await proposed.promise;
			expect(session.headChangeHeld).toBe(false);
		} finally {
			proposeSpy.mockRestore();
		}
		expect(session.agent.state.systemPrompt[0]).toBe("EDITED TEMPLATE");
	});
});

describe("SDK per-model instructions", () => {
	const mini = getBundledModel("openai", "gpt-4o-mini");
	const full = getBundledModel("openai", "gpt-4o");
	const writeInstruction = () =>
		Bun.write(
			kit.dir.join("project", CONFIG_DIR_NAME, "model-instructions", "four-o.md"),
			'---\nmodels: "openai/gpt-4o*"\nexclude: "*-mini"\nat: general\n---\nFOUR-O NOTE\n',
		);

	it("follows model switches that leave the hidden-model prompt key otherwise unchanged", async () => {
		// Same delegation bias and inline-descriptor decision: only the instruction can rebuild.
		expect(resolveDelegationBias(full)).toBe(resolveDelegationBias(mini));
		await writeInstruction();
		const session = await start({ model: mini, settings: Settings.isolated({ includeModelInPrompt: false }) });
		expect(session.agent.state.systemPrompt[0]).not.toContain("FOUR-O NOTE");
		await session.setModel(full);
		expect(session.agent.state.systemPrompt[0]).toContain("FOUR-O NOTE");
		await session.setModel(mini);
		expect(session.agent.state.systemPrompt[0]).not.toContain("FOUR-O NOTE");
	});

	it("keeps the primary model's instructions on a retry fallback hop", async () => {
		await writeInstruction();
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.fallbackChains": { default: [`${mini.provider}/${mini.id}`] },
		});
		settings.setModelRole("default", `${full.provider}/${full.id}`);
		const session = await start({ model: full, settings });
		const mock = createMockModel();
		const prompts = new Map<string, string>();
		session.agent.streamFn = (model, context, options) => {
			prompts.set(model.id, (context.systemPrompt ?? []).join("\n"));
			mock.push(
				model.id === full.id
					? { throw: "overloaded_error: provider returned error 503" }
					: { content: ["Recovered on the fallback"] },
			);
			return mock.stream(model, context, options);
		};
		await session.prompt("Force a fallback");
		await session.waitForIdle();

		expect(session.model?.id).toBe(mini.id);
		expect(prompts.get(mini.id)).toContain("FOUR-O NOTE");
	});

	it("builds the first prompt with the primary's instructions when the session starts on a fallback", async () => {
		await Bun.write(
			kit.dir.join("project", CONFIG_DIR_NAME, "model-instructions", "sonnet.md"),
			'---\nmodels: "anthropic/*"\nat: general\n---\nPRIMARY NOTE\n',
		);
		// The primary has no credentials here, so startup lands on the chain's fallback.
		const settings = Settings.isolated({ "retry.fallbackChains": { default: [`${mini.provider}/${mini.id}`] } });
		settings.setModelRole("default", "anthropic/claude-sonnet-4-5");
		const session = await start({ model: undefined, settings });

		expect(session.model?.id).toBe(mini.id);
		expect(session.retryFallbackPrimary()?.provider).toBe("anthropic");
		expect(session.agent.state.systemPrompt[0]).toContain("PRIMARY NOTE");
	});

	it("reaches a task subagent running a matching model", async () => {
		await writeInstruction();
		const session = await start({ model: full, taskDepth: 1 });
		expect(session.agent.state.systemPrompt[0]).toContain("FOUR-O NOTE");
	});
});
