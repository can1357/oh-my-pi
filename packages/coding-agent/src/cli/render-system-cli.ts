/**
 * `omp render-system`: the system prompt a fresh `omp` session in the current directory sends, printed as text, or
 * the prompts of its tools.
 *
 * Builds the session the way a launch does (settings, model scope, discovered SYSTEM/APPEND_SYSTEM files, skills,
 * rules, context files, extensions, MCP servers), lets MCP discovery and deferred extensions settle so their tools are
 * in the prompt, prints, and disposes the session. Nothing is persisted and nothing is sent to a model.
 */
import { getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { initializeWithSettings } from "../discovery";
import { buildSessionOptions, disposeSessionQuietly, resolveScopedModels, writeStartupWarning } from "../main";
import { createAgentSession, discoverAuthStorage } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { toolSchemaFragments } from "../session/context-usage";
import { SessionManager } from "../session/session-manager";
import { parseArgs } from "./args";

export interface RenderSystemCommandArgs {
	/** Render what print mode (`omp -p`) sends instead of the interactive TUI's prompt. */
	print: boolean;
	/** Model selector the session starts on, as `--model` takes it; unset keeps the launch default. */
	model?: string;
	/** Template file rendered in place of the bundled prompt, as `--system-prompt-template` takes it. */
	systemPromptTemplate?: string;
	/** Leave out project context: context files (AGENTS.md, CLAUDE.md, …) and the nested-directory rules list. */
	noProject: boolean;
	/** Leave out the skills listing, as `--no-skills` does. */
	noSkills: boolean;
	/** Leave out rules, as `--no-rules` does. */
	noRules: boolean;
	/**
	 * Print tool prompts instead of the system prompt: every active tool's when empty, else only these tools'.
	 * Unset prints the system prompt.
	 */
	toolPrompts?: readonly string[];
}

/**
 * Run `omp render-system`: build a fresh session and write its system prompt blocks (or the requested tool prompts)
 * to stdout, a blank line apart. A `toolPrompts` name no active tool has fails with exit code 1.
 */
export async function runRenderSystemCommand(cmd: RenderSystemCommandArgs): Promise<void> {
	const launch = parseArgs([]);
	launch.print = cmd.print;
	launch.model = cmd.model;
	launch.systemPromptTemplate = cmd.systemPromptTemplate;
	launch.noContextFiles = cmd.noProject;
	launch.noSkills = cmd.noSkills;
	launch.noRules = cmd.noRules;
	const interactive = !cmd.print;
	const cwd = getProjectDir();

	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
	initializeWithSettings(settings);
	const hydrateModelCaches = modelRegistry.createStartupModelCacheHydrator();
	const scopedModels = await resolveScopedModels(launch, modelRegistry, settings, hydrateModelCaches);
	const options = await buildSessionOptions(
		launch,
		scopedModels,
		SessionManager.inMemory(cwd),
		modelRegistry,
		settings,
		writeStartupWarning,
		hydrateModelCaches,
	);
	const { session } = await createAgentSession({
		...options,
		authStorage,
		modelRegistry,
		settings,
		hasUI: interactive,
		allowSessionModelFallback: interactive,
		settingsApproval: interactive,
		tuiTranscript: interactive,
		printMode: !interactive,
		cacheWarming: "off",
	});
	try {
		// A first turn waits for both before building its prompt; their tools and instructions belong in it.
		await session.loadDeferredExtensions();
		await session.startPendingMCPDiscovery();
		const blocks = cmd.toolPrompts ? toolPrompts(session, cmd.toolPrompts) : session.baseSystemPrompt;
		if (blocks) process.stdout.write(`${blocks.join("\n\n")}\n`);
		else process.exitCode = 1;
	} finally {
		await disposeSessionQuietly(session);
	}
}

/**
 * One block per active tool named in `names` (every active tool when empty), in roster order: a `# Tool: <name>`
 * heading over the description, parameter schema and examples the provider receives. Undefined, after reporting the
 * names no active tool has, when any is unknown.
 */
function toolPrompts(session: AgentSession, names: readonly string[]): string[] | undefined {
	const tools = session.agent.state.tools;
	const unknown = names.filter(name => !tools.some(tool => tool.name === name));
	if (unknown.length > 0) {
		const active = tools.map(tool => tool.name).join(", ");
		process.stderr.write(`${chalk.red(`Error: no active tool named ${unknown.join(", ")}`)} (active: ${active})\n`);
		return undefined;
	}
	// When the tool catalog rides in the system prompt, the wire carries descriptions stripped; show what is sent.
	const pruneDescriptions = session.agent.prunesToolDescriptions(session.model);
	const blocks: string[] = [];
	for (const tool of tools) {
		if (names.length > 0 && !names.includes(tool.name)) continue;
		const { display = [], schemaError } = toolSchemaFragments(tool, { displayIndent: 2, pruneDescriptions });
		// The first fragment is the name, which the heading carries.
		const body = display.slice(1);
		if (schemaError !== undefined) body.push(`Schema unavailable: ${schemaError}`);
		blocks.push([`# Tool: ${tool.name}`, ...body].join("\n\n"));
	}
	return blocks;
}
