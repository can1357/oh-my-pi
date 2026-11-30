import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	DefaultPackageManager,
	DefaultResourceLoader,
	createAgentSession as legacyCreateAgentSession,
} from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { useFixtureDirs } from "../helpers/tcodingagen27";

// Issue #4567: subagent-spawning pi extensions hand a `DefaultResourceLoader` to
// `createAgentSession({ resourceLoader })`; the shim must translate its state (notably
// `noExtensions`) into SDK options or the subagent re-discovers and reloads its caller.
const mkTempCwd = useFixtureDirs("omp-legacy-default-resource-loader-");
afterEach(() => {
	vi.restoreAllMocks();
});

const disabledDiscovery = (dir: string) => ({
	cwd: dir,
	agentDir: dir,
	settingsManager: Settings.isolated(),
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
});

it("DefaultPackageManager.resolve() enumerates configured extension paths through OMP discovery (#5658)", async () => {
	const tmp = await mkTempCwd({ "project/configured-extension.ts": "export default function () {}\n" });
	const cwd = path.join(tmp, "project");
	const extensionPath = path.join(cwd, "configured-extension.ts");
	const manager = new DefaultPackageManager({
		cwd,
		agentDir: path.join(tmp, "agent"),
		settingsManager: Settings.isolated({ extensions: [extensionPath] }),
	});

	const resolved = await manager.resolve(() => Promise.resolve("skip"));

	expect(resolved.extensions.find(resource => resource.path === extensionPath)).toEqual({
		path: extensionPath,
		enabled: true,
		metadata: { source: "auto", scope: "project", origin: "top-level" },
	});
	expect([resolved.skills, resolved.prompts, resolved.themes]).toEqual([[], [], []]);
});

describe("DefaultResourceLoader.reload()", () => {
	it("populates the snapshot honoring no* flags and applying overrides on the empty base", async () => {
		const tmp = await mkTempCwd();
		const injected = {
			name: "synthesized",
			description: "injected",
			filePath: path.join(tmp, "s.md"),
			baseDir: tmp,
			source: "test",
		};
		const loader = new DefaultResourceLoader({
			...disabledDiscovery(tmp),
			skillsOverride: base => ({ skills: [...base.skills, injected], diagnostics: base.diagnostics }),
		});

		// Only reload() flips `loaded`; createAgentSession relies on it to trigger the initial reload.
		expect(loader.loaded).toBe(false);
		await loader.reload();
		expect(loader.loaded).toBe(true);

		expect(loader.getExtensions().extensions).toEqual([]);
		expect(loader.getSkills().skills.map(s => s.name)).toContain(injected.name);
		expect(loader.getPrompts().prompts).toEqual([]);
		expect(loader.getThemes().themes).toEqual([]);
		expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
	});

	it("loads relative additional skills and prompt templates before override callbacks when discovery is disabled", async () => {
		const tmp = await mkTempCwd({
			"extra-skills/extra-skill/SKILL.md": "---\nname: explicit-skill\ndescription: Explicit skill\n---\n\n# Body\n",
			"extra-prompts/explicit-prompt.md": "---\ndescription: Explicit prompt\n---\n\nExplicit prompt body.\n",
		});
		const seenByOverride: string[] = [];
		const loader = new DefaultResourceLoader({
			...disabledDiscovery(tmp),
			additionalSkillPaths: ["extra-skills"],
			additionalPromptTemplatePaths: ["extra-prompts"],
			skillsOverride: base => {
				seenByOverride.push(...base.skills.map(s => `${s.name}|${s.description}|${s.filePath}`));
				return base;
			},
			promptsOverride: base => {
				seenByOverride.push(...base.prompts.map(p => `${p.name}|${p.description}|${p.content.trim()}`));
				return base;
			},
		});

		await loader.reload();

		expect(loader.getSkills().skills.map(skill => skill.name)).toContain("explicit-skill");
		expect(loader.getPrompts().prompts.map(prompt => prompt.name)).toContain("explicit-prompt");
		expect(seenByOverride).toContain(
			`explicit-skill|Explicit skill|${path.join(tmp, "extra-skills/extra-skill/SKILL.md")}`,
		);
		expect(
			seenByOverride.some(entry => /^explicit-prompt\|.*Explicit prompt.*\|.*Explicit prompt body\./.test(entry)),
		).toBe(true);
	});
});

it("createAgentSession({ resourceLoader }) reloads the loader and translates it into SDK options", async () => {
	const tmp = await mkTempCwd();
	const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
		session: {},
		extensionsResult: { extensions: [], errors: [] },
	} as unknown as CreateAgentSessionResult);
	const loader = new DefaultResourceLoader(disabledDiscovery(tmp));
	expect(loader.loaded).toBe(false);

	await legacyCreateAgentSession({ resourceLoader: loader });

	expect(spy).toHaveBeenCalledTimes(1);
	const forwarded = spy.mock.calls[0][0] as CreateAgentSessionOptions & { resourceLoader?: unknown };
	expect(forwarded.resourceLoader).toBeUndefined();
	// The loader's event bus keeps extension traffic on the session-visible bus.
	expect(forwarded.eventBus).toBeDefined();
	// Preloaded extensions stop the SDK from re-running discovery inside the subagent.
	expect(forwarded.preloadedExtensions?.extensions).toEqual([]);
	// `[]` (not undefined) overrides SDK filesystem discovery.
	expect(forwarded).toMatchObject({ skills: [], promptTemplates: [], contextFiles: [], cwd: tmp, agentDir: tmp });
});
