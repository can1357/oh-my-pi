/**
 * Contract: a collab host reports the session's saved model presets (global and project-layer ones,
 * sorted) and the active preset in its state snapshot, and re-sends the state when switching,
 * clearing, deleting, saving or editing a preset changes what it reports, even while the model and
 * thinking level stay the same.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { editSessionModelRole } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { hostContext, joinWelcomed, runDeferred, startHost, until } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const SONNET = "anthropic/claude-sonnet-4-5";
const PRESETS = ["alpha", "bravo", "team"];

const dirs: TempDir[] = [];

beforeEach(() => {
	installInMemoryRelay();
});

afterEach(async () => {
	try {
		await runDeferred();
		await disposeTestSessions();
	} finally {
		uninstallInMemoryRelay();
		for (const dir of dirs.splice(0)) dir.removeSync();
	}
});

/** Settings with global presets `alpha`/`bravo` and a project-layer preset `team`; a session on none at `high`. */
async function presetFixture() {
	const dir = TempDir.createSync("pi-collab-model-presets-");
	dirs.push(dir);
	const projectDir = path.join(dir.path(), "project");
	fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
	fs.writeFileSync(
		path.join(projectDir, ".omp", "config.yml"),
		`modelRoles:\n  default: ${SONNET}\ndefaultThinkingLevel: high\nmodelPresets:\n  team:\n    modelRoles:\n      default: ${SONNET}\n    defaultThinkingLevel: high\n`,
	);
	const settings = await Settings.loadIsolated({
		cwd: projectDir,
		agentDir: path.join(dir.path(), "agent"),
		inMemory: true,
	});
	for (const name of ["alpha", "bravo"]) {
		cfgModelPresets.setEntry(settings, name, { modelRoles: { default: SONNET }, defaultThinkingLevel: Effort.High });
	}
	const { session } = createTestSession({ settings });
	session.setThinkingLevel(Effort.High);
	return { settings, session, projectDir };
}

async function runModelPreset(args: string, settings: Settings, session: AgentSession): Promise<void> {
	const runtime: SlashCommandRuntime = {
		session,
		sessionManager: session.sessionManager,
		settings,
		cwd: session.sessionManager.getCwd(),
		output: async () => {},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	};
	const result = await executeAcpBuiltinSlashCommand(`/modelpreset ${args}`, runtime);
	if (typeof result === "object" && result !== null && "failed" in result && result.failed) {
		throw new Error(`/modelpreset ${args} failed`);
	}
}

function stateFrames(frames: CollabFrame[]) {
	return frames.flatMap(frame => (frame.t === "state" ? [frame.state] : []));
}

function welcomeState(frames: CollabFrame[]) {
	const welcome = frames.find(frame => frame.t === "welcome");
	if (!welcome || welcome.t !== "welcome") throw new Error("guest was never welcomed");
	return welcome.state;
}

it("reports saved global and project-layer presets and no active preset in the welcome state", async () => {
	const { settings, session } = await presetFixture();
	const host = await startHost(hostContext({ settings, session, sessionManager: session.sessionManager }));
	const frames: CollabFrame[] = [];
	await joinWelcomed(host.link, { name: "guest", onFrame: frame => frames.push(frame) });

	const state = welcomeState(frames);
	expect(state.modelPresets).toEqual({ names: PRESETS, active: null });
	expect(state.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
});

it("re-emits state with the new active preset on switch and clear while model and thinking level stay the same", async () => {
	const { settings, session } = await presetFixture();
	const host = await startHost(hostContext({ settings, session, sessionManager: session.sessionManager }));
	const frames: CollabFrame[] = [];
	await joinWelcomed(host.link, { name: "guest", onFrame: frame => frames.push(frame) });

	const initial = welcomeState(frames);
	expect(initial.modelPresets).toEqual({ names: PRESETS, active: null });
	const modelId = initial.model?.id;
	const provider = initial.model?.provider;
	const thinkingLevel = initial.thinkingLevel;

	await runModelPreset("switch alpha", settings, session);
	await until(
		() => stateFrames(frames).some(state => state.modelPresets?.active === "alpha"),
		"the host never sent a state with the switched preset active",
	);
	const switched = stateFrames(frames).find(state => state.modelPresets?.active === "alpha");
	expect(switched?.modelPresets).toEqual({ names: PRESETS, active: "alpha" });
	expect(switched?.model?.id).toBe(modelId);
	expect(switched?.model?.provider).toBe(provider);
	expect(switched?.thinkingLevel).toBe(thinkingLevel);

	const beforeClear = stateFrames(frames).length;
	await runModelPreset("clear", settings, session);
	await until(
		() =>
			stateFrames(frames)
				.slice(beforeClear)
				.some(state => state.modelPresets?.active === null),
		"the host never sent a state after clearing the preset",
	);
	const cleared = stateFrames(frames)
		.slice(beforeClear)
		.find(state => state.modelPresets?.active === null);
	expect(cleared?.modelPresets).toEqual({ names: PRESETS, active: null });
	expect(cleared?.model?.id).toBe(modelId);
	expect(cleared?.model?.provider).toBe(provider);
	expect(cleared?.thinkingLevel).toBe(thinkingLevel);
});

it("re-emits state when a project config reload invalidates the active preset without changing effective roles", async () => {
	const dir = TempDir.createSync("pi-collab-model-presets-reload-");
	dirs.push(dir);
	const projectDir = path.join(dir.path(), "project");
	const agentDir = path.join(dir.path(), "agent");
	fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "config.yml"),
		`modelRoles:\n  default: ${SONNET}\nmodelPresets:\n  alpha:\n    modelRoles: {}\n`,
	);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	const { session } = createTestSession({ settings });
	const host = await startHost(hostContext({ settings, session, sessionManager: session.sessionManager }));
	const frames: CollabFrame[] = [];
	await joinWelcomed(host.link, { name: "guest", onFrame: frame => frames.push(frame) });
	expect(welcomeState(frames).modelPresets).toEqual({ names: ["alpha"], active: null });

	// Wait for the post-welcome debounced state refresh to settle before changing config, so
	// only a listener on the reload itself can trigger the next broadcast.
	session.setModelPreset({ preset: "alpha" });
	await until(
		() => stateFrames(frames).some(state => state.modelPresets?.active === "alpha"),
		"the host never reported the switched preset",
	);
	const initial = stateFrames(frames).find(state => state.modelPresets?.active === "alpha");
	if (!initial) throw new Error("the host never reported the switched preset");
	expect(initial.modelPresets).toEqual({ names: ["alpha"], active: "alpha" });

	// The project entry shadows the global preset whole and lacks `modelRoles`, while the
	// merged `modelPresets` record and effective roles/thinking stay the same.
	fs.writeFileSync(path.join(projectDir, ".omp", "config.yml"), "modelPresets:\n  alpha: {}\n");
	const beforeReload = stateFrames(frames).length;
	await settings.reloadFromDisk();
	expect(settings.getModelRoles().default).toBe(SONNET);

	await until(
		() =>
			stateFrames(frames)
				.slice(beforeReload)
				.some(state => state.modelPresets?.active === null),
		"the host never invalidated the active preset after the project config reload",
	);
	const reloaded = stateFrames(frames)
		.slice(beforeReload)
		.find(state => state.modelPresets?.active === null);
	expect(reloaded?.modelPresets).toEqual({ names: ["alpha"], active: null });
	expect(reloaded?.model?.id).toBe(initial.model?.id);
	expect(reloaded?.thinkingLevel).toBe(initial.thinkingLevel);
});

it("re-emits state when preset delete, save or a role edit changes names or the active preset", async () => {
	const { settings, session } = await presetFixture();
	const host = await startHost(hostContext({ settings, session, sessionManager: session.sessionManager }));
	const frames: CollabFrame[] = [];
	await joinWelcomed(host.link, { name: "guest", onFrame: frame => frames.push(frame) });

	await runModelPreset("switch alpha", settings, session);
	await until(
		() => stateFrames(frames).some(state => state.modelPresets?.active === "alpha"),
		"the host never sent the switched preset",
	);

	// Deleting the active preset changes the settings layer only; no session entry is appended.
	const beforeDelete = stateFrames(frames).length;
	await runModelPreset("delete alpha", settings, session);
	await until(
		() =>
			stateFrames(frames)
				.slice(beforeDelete)
				.some(state => state.modelPresets?.active === null && !state.modelPresets.names.includes("alpha")),
		"the host never dropped the deleted preset from its state",
	);

	// A config write changes the names with no session model change.
	const beforeSave = stateFrames(frames).length;
	await runModelPreset("save delta", settings, session);
	await until(
		() =>
			stateFrames(frames)
				.slice(beforeSave)
				.some(state => state.modelPresets?.names.includes("delta") && state.modelPresets.active === "delta"),
		"the host never added the saved preset to its state",
	);

	await runModelPreset("switch delta", settings, session);
	await until(
		() => stateFrames(frames).some(state => state.modelPresets?.active === "delta"),
		"the host never made the saved preset active",
	);

	// A role edit on the session's preset clears the active preset while keeping its name listed.
	const beforeEdit = stateFrames(frames).length;
	expect(editSessionModelRole(settings, session, "plan", "anthropic/claude-sonnet-4-6")).toBe(true);
	await until(
		() =>
			stateFrames(frames)
				.slice(beforeEdit)
				.some(state => state.modelPresets?.active === null),
		"the host never reflected the session's role edit over the active preset",
	);
	expect(stateFrames(frames).at(-1)?.modelPresets).toEqual({
		names: ["bravo", "delta", "team"],
		active: null,
	});
});
