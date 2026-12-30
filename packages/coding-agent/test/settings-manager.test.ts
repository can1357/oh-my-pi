import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { __providerInFlightForTesting, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import {
	__physicalTargetSegmentsForTesting,
	resetSettingsForTest,
	Settings,
	type SettingsOptions,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import { bindEffects, lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

import * as discovery from "@oh-my-pi/pi-coding-agent/discovery";
import { editVariantForModel } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getAgentDbPath, getProjectAgentDir, logger, TempDir } from "@oh-my-pi/pi-utils";
import * as fileLock from "@oh-my-pi/pi-utils/file-lock";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import {
	cfgSymbolPreset,
	cfgDisplayCacheMissMarker,
	cfgThemeDark,
	cfgTerminalShowProgress,
	cfgSetupVersion,
	cfgStatusLineLeftSegments,
	cfgComposerPredictionTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { DEFAULT_USAGE_ITEMS, USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import {
	cfgProvidersMaxInFlightRequests,
	cfgRetryFallbackChains,
	cfgDefaultThinkingLevel,
	cfgInlineToolDescriptors,
	cfgRetryModelFallback,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	cfgTodoReminders,
	cfgTodoRemindersMax,
	cfgDevAutoqa,
	cfgDevAutoqaConsent,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	cfgTaskMaxConcurrency,
	cfgTaskEnableEffort,
	cfgTaskAgentModelOverrides,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import {
	cfgComposerPredictionModel,
	cfgModelRoles,
	cfgDisabledProviders,
	cfgEnabledModels,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgShellPath } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { cfgCompactionIdleEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";

/** Lets microtask-coalesced setting listeners run. */
const tick = () => Promise.resolve();

/**
 * Windows collapses `.` and `..` inside a symlink target lexically before following any component; POSIX follows
 * each component physically. `alias/..`, `missing/..`, and `racetarget/..` targets therefore name different files
 * per platform, and a config write must land on the one the host filesystem resolves.
 */
const symlinkDotsCollapseLexically = process.platform === "win32";

class FsCodeError extends Error {
	code: string;

	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

type FsPromiseMethod = "realpath" | "stat" | "readlink";

/** Runs `effect` the first time `method` is called on `target`, then defers to the real implementation. */
function interceptOnce(method: FsPromiseMethod, target: string, effect: () => unknown): { fired: boolean } {
	const methods = fs.promises as unknown as Record<FsPromiseMethod, (...args: unknown[]) => Promise<unknown>>;
	const original = methods[method].bind(fs.promises);
	const state = { fired: false };
	vi.spyOn(methods, method).mockImplementation(async (candidate, ...rest) => {
		if (!state.fired && String(candidate) === target) {
			state.fired = true;
			await effect();
		}
		return original(candidate, ...rest);
	});
	return state;
}

const MODEL_PRIO = roleDefaultModels();
const prioritized = (kind: "web" | "image", head: string[]) => [
	...head,
	...MODEL_PRIO[kind].filter(selector => !head.includes(selector)),
];
const webExaCandidates = prioritized("web", ["web/exa"]);

/** [config.yml object or raw text, expected values by setting id, config.yml keys after the next save, unconfigured ids] */
type MigrationCase = readonly [
	config: Record<string, unknown> | string,
	expected: Record<string, unknown>,
	saved?: Record<string, unknown>,
	unconfigured?: string[],
];

const power = (idle: boolean, system: boolean, userActive: boolean, display: boolean) => ({
	power: {
		preventIdleSleep: idle,
		preventSystemSleep: system,
		declareUserActive: userActive,
		preventDisplaySleep: display,
	},
});
const tinyRole = { modelRoles: { tiny: "local/lfm2.5-350m" } };
const grep = { "grep.enabled": false, "grep.contextBefore": 2, "grep.contextAfter": 5 };
const exaOff = [{ "exa.enabled": false }, { exa: { enabled: false } }] as const;
const codexWeb = ["openai-codex/gpt-5.5", "openai-codex/gpt-5.6"];
const stopSmart = { "features.unexpectedStopDetection": "smart" };

const migrationCases: MigrationCase[] = [
	[{ ask: { timeout: 2000 } }, { "ask.timeout": 2000 }],
	[{ snapcompact: { systemPrompt: false } }, { "snapcompact.systemPrompt": "none" }],
	[{ spelling: { autocomplete: false } }, { "spelling.autocomplete": "off" }],
	[{ compaction: { strategy: "context-full", remoteEnabled: false } }, { "compaction.methodOrder": ["soft"] }],
	[{ inspect_image: { mode: "on", timeoutMs: 42 } }, { "images.questionTimeoutMs": 42 }, { inspect_image: undefined }],
	[
		{ provider: { appendOnlyContext: "on" }, ask: { timeout: 2000 } },
		{ "ask.timeout": 2000 },
		{ provider: undefined },
	],
	// Full-size images are an opt-in under the new key: an old `autoResize: false` must not carry over.
	[{ images: { autoResize: false } }, { "images.noAutoResize": false }, { images: { autoResize: undefined } }],
	[{ "images.autoResize": false }, { "images.noAutoResize": false }, { "images.autoResize": undefined }],
	[
		{ task: { isolation: { mode: "none" } } },
		{ "task.isolation.enabled": false, "isolation.backend": "auto" },
		{ task: { isolation: { enabled: false } } },
	],
	[{ "task.isolation.mode": "reflink" }, { "task.isolation.enabled": true, "isolation.backend": "reflink" }],
	[
		{ task: { isolation: { mode: "worktree" } }, isolation: { backend: "fuse-overlay" } },
		{ "task.isolation.enabled": true, "isolation.backend": "overlayfs" },
	],
	[
		{ task: { isolation: { enabled: false, mode: "reflink" } } },
		{ "task.isolation.enabled": false, "isolation.backend": "reflink" },
	],
	[{ exa: { enabled: true, enableSearch: false, enableResearcher: true, enableWebsets: true } }, ...exaOff],
	[
		`"exa.enabled": true\n"exa.enableSearch": false\n"exa.enableResearcher": true\n"exa.enableWebsets": true\n`,
		...exaOff,
	],
	[{ exa: { enableResearcher: true, enableWebsets: true } }, { "exa.enabled": true }, { exa: undefined }],
	[
		{ computer: { backend: "auto", enabled: true }, "computer.backend": "native" },
		{ "computer.enabled": true },
		{ computer: { enabled: true } },
	],
	[
		{ computer: { backgroundFallback: "refuse", enabled: true } },
		{ "computer.takeover": "refuse" },
		{ computer: { enabled: true, takeover: "refuse" } },
	],
	[
		{ computer: { backgroundFallback: "takeover", enabled: true } },
		{ "computer.takeover": "fallback" },
		{ computer: { enabled: true } },
	],
	[
		{ providers: { stencilDeltaTunnel: false } },
		{ "providers.deltaTunnel": false },
		{ providers: { deltaTunnel: false } },
	],
	['"providers.stencilDeltaTunnel": false\n', { "providers.deltaTunnel": false }],
	[{ providers: { stencilDeltaTunnel: false, deltaTunnel: true } }, { "providers.deltaTunnel": true }],
	[{ providers: { tinyModel: "lfm2-350m" } }, tinyRole, { ...tinyRole, providers: undefined }],
	[
		'"providers.tinyModel": lfm2-350m\n',
		tinyRole,
		{ ...tinyRole, providers: undefined, "providers.tinyModel": undefined },
	],
	[{ hindsight: { dynamicBankId: true } }, { "hindsight.scoping": "per-project" }],
	[{ hindsight: { dynamicBankId: true, scoping: "global" } }, { "hindsight.scoping": "global" }],
	[{ hindsight: { agentName: "ada-cli" } }, { "hindsight.bankId": "ada-cli" }],
	[
		{ memory: { backend: "mnemosyne" }, mnemosyne: { dbPath: "/tmp/old.db", scoping: "global" } },
		{ "memory.backend": "mnemopi", "mnemopi.dbPath": "/tmp/old.db", "mnemopi.scoping": "global" },
	],
	[{ mnemosyne: { dbPath: "/tmp/old.db" }, mnemopi: { dbPath: "/tmp/new.db" } }, { "mnemopi.dbPath": "/tmp/new.db" }],
	[
		{
			tts: { localVoice: "bm_george" },
			speech: { voice: "af_bella" },
			modelRoles: { speech: "local/kokoro", dictation: "local/parakeet-tdt-0.6b-v3" },
			retry: { fallbackChains: { dictation: ["local/parakeet-tdt-0.6b-v3", "openai/gpt-transcribe"] } },
		},
		{
			"tts.localVoice": "edwin",
			"speech.voice": "harper",
			modelRoles: { speech: "local/phonon-31m", dictation: "local/fluid-speech-pro" },
			"retry.fallbackChains": { dictation: ["local/fluid-speech-pro", "openai/gpt-transcribe"] },
		},
	],
	[
		{ task: { eager: true }, todo: { eager: true } },
		{ "task.eager": "always", "todo.eager": "always" },
	],
	// Consumers treat any non-`default` value as enabled, so an un-coerced `false` would read as ON.
	[
		{ task: { eager: false }, todo: { eager: false } },
		{ "task.eager": "default", "todo.eager": "default" },
	],
	[{ features: { unexpectedStopDetection: true } }, stopSmart],
	[{ features: { unexpectedStopDetection: false } }, { "features.unexpectedStopDetection": "none" }],
	['"features.unexpectedStopDetection": true\n', stopSmart],
	['"features.unexpectedStopDetection": false\nfeatures:\n  unexpectedStopDetection: smart\n', stopSmart],
	[
		{ display: { hideToolActivity: true } },
		{ "display.toolActivity": "hidden" },
		{ display: { toolActivity: "hidden", cacheMissMarker: true } },
	],
	[
		{ display: { hideToolActivity: false } },
		{ "display.toolActivity": "detailed" },
		{ display: { toolActivity: "detailed", cacheMissMarker: true } },
	],
	['"display.hideToolActivity": true\ndisplay:\n  toolActivity: concise\n', { "display.toolActivity": "concise" }],
	// The turn footer always showed; the old toggles added the request row's metrics and its Δ.
	[
		{ display: { showTokenUsage: true, showTurnTime: true } },
		// Request cost and duration never showed before, so they do not migrate on.
		{
			"display.usage.items": [
				...USAGE_ITEMS.filter(
					item => item !== "request.delta" && item !== "request.cost" && item !== "request.duration",
				),
				"request.delta",
			],
		},
	],
	[{ display: { showTokenUsage: false, showTurnTime: true } }, { "display.usage.items": [...DEFAULT_USAGE_ITEMS] }],
	// Quoted-dotted `false` too: it must still override a lower layer's migrated `true`.
	['"display.showTokenUsage": false\n', { "display.usage.items": [...DEFAULT_USAGE_ITEMS] }],
	[
		'"display.showTokenUsage": true\ndisplay:\n  usage:\n    items: [request.rate]\n',
		{ "display.usage.items": ["request.rate"] },
	],
	[{ search: { enabled: false, contextBefore: 2, contextAfter: 5 } }, grep],
	[{ "search.enabled": false, "search.contextBefore": 2, "search.contextAfter": 5 }, grep],
	[
		{ search: { enabled: false }, grep: { enabled: true }, "search.enabled": false, "grep.enabled": true },
		{ "grep.enabled": true },
	],
	[
		{ find: { enabled: true }, glob: { enabled: false } },
		{ "find.enabled": "on", "glob.enabled": false },
	],
	[
		{ dev: { autoqa: { consent: "granted" } }, todo: { reminders: { max: 5 } } },
		{ "dev.autoqaConsent": "granted", "dev.autoqa": true, "todo.remindersMax": 5, "todo.reminders": true },
		undefined,
		["dev.autoqa", "todo.reminders"],
	],
	[
		`"dev.autoqa.consent": denied\n"todo.reminders.max": 2\n`,
		{ "dev.autoqaConsent": "denied", "todo.remindersMax": 2, "todo.reminders": true },
		undefined,
		["dev.autoqa"],
	],
	[
		{
			dev: { autoqa: { consent: "denied" }, autoqaConsent: "granted" },
			todo: { reminders: { max: 1 }, remindersMax: 9 },
		},
		{ "dev.autoqaConsent": "granted", "todo.remindersMax": 9 },
		undefined,
		["dev.autoqa"],
	],
	[
		`dev:\n  autoqa: true\n"dev.autoqa.consent": unset\ntodo:\n  reminders: false\n"todo.reminders.max": 4\n`,
		{ "dev.autoqa": true, "dev.autoqaConsent": "unset", "todo.reminders": false, "todo.remindersMax": 4 },
	],
	// Dead BM25-discovery keys have no mapping: tools.commands keeps its own default.
	[
		{ tools: { discoveryMode: "off", essentialOverride: ["read"] }, mcp: { discoveryMode: "auto" } },
		{ "tools.commands": true },
		undefined,
		["tools.commands"],
	],
	[power(true, true, false, false), { "power.sleepPrevention": "system" }],
	[power(true, false, false, true), { "power.sleepPrevention": "display" }],
	[power(true, false, true, false), { "power.sleepPrevention": "system" }],
	[power(false, false, false, false), { "power.sleepPrevention": "off" }],
	// The old default was preventIdleSleep=true, so an unset idle key still means idle.
	[{ power: { preventDisplaySleep: false } }, { "power.sleepPrevention": "idle" }],
	[{ "power.preventIdleSleep": true, "power.preventDisplaySleep": true }, { "power.sleepPrevention": "display" }],
	[{ power: { sleepPrevention: "off", preventIdleSleep: true } }, { "power.sleepPrevention": "off" }],
	// Independently configured Codex web selectors are not the old generated pair, so they are not repaired.
	[{ retry: { fallbackChains: { web: codexWeb } } }, { "retry.fallbackChains": { web: codexWeb } }],
	// A legacy Gemini wire tier stays ahead of non-Gemini fallbacks.
	[
		{ providers: { webSearch: "gemini", webSearchGeminiModel: "gemini-3.8-flash-high" } },
		{ modelRoles: { web: "google/gemini-3.8-flash-high" } },
	],
	// Nested legacy values win over flat forms.
	[
		{ providers: { webSearchOrder: ["exa"] }, "providers.webSearchOrder": ["gemini"] },
		{ modelRoles: { web: webExaCandidates[0] }, "retry.fallbackChains": { web: webExaCandidates.slice(1) } },
	],
	// Legacy defaults are dropped without materializing kind roles.
	[
		{
			providers: {
				webSearch: "auto",
				webSearchOrder: [],
				webSearchExclude: [],
				webSearchGeminiModel: "",
				image: "auto",
				imageOrder: [],
				tts: "auto",
				judgmentProvider: "auto",
				autoThinkingModel: "online",
				unexpectedStopModel: "online",
				tinyModel: "online",
				memoryModel: "online",
			},
			stt: { modelName: "parakeet" },
		},
		{ modelRoles: {}, "retry.fallbackChains": {} },
		{ modelRoles: undefined, retry: undefined, providers: undefined, stt: undefined },
	],
];

describe("Settings", () => {
	let settingsState: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let projectDir: string;

	beforeEach(() => {
		settingsState = beginSettingsTest();
		// TempDir retries on EBUSY from SQLite handle release delays on Windows.
		tempDir = TempDir.createSync("pi-settings-test-");
		agentDir = tempDir.join("agent");
		projectDir = tempDir.join("project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(getProjectAgentDir(projectDir), { recursive: true });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		clearCustomApis();
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		await Bun.sleep(0);
		await tempDir?.remove();
	});

	const getConfigPath = () => path.join(agentDir, "config.yml");
	const projectConfigPath = () => path.join(getProjectAgentDir(projectDir), "config.yml");
	const projectSettingsJson = () => path.join(getProjectAgentDir(projectDir), "settings.json");
	const init = (options: SettingsOptions = {}) => Settings.init({ cwd: projectDir, agentDir, ...options });
	const withCanonicalParent = async (filePath: string) =>
		path.join(await fs.promises.realpath(path.dirname(filePath)), path.basename(filePath));
	const writeYaml = (filePath: string, value: unknown) => Bun.write(filePath, YAML.stringify(value, null, 2));
	const readYaml = async (filePath: string) => YAML.parse(await Bun.file(filePath).text()) as Record<string, unknown>;
	const writeSettings = (settings: Record<string, unknown>) => writeYaml(getConfigPath(), settings);
	const readSettings = async (): Promise<Record<string, unknown>> =>
		(await Bun.file(getConfigPath()).exists()) ? readYaml(getConfigPath()) : {};
	const brokenBackups = (dir: string) => fs.readdirSync(dir).filter(name => name.startsWith("config.yml.broken-"));

	it("does not let a project redirect predictions or a malformed override silently select the main model", async () => {
		await writeYaml(projectConfigPath(), { composer: { predictionModel: "other/large" } });
		await writeSettings({ composer: { predictionModel: "@smol" } });
		expect(cfgComposerPredictionModel.get(await init())).toBe("@smol");
		await writeSettings({ composer: { predictionModel: false } });
		await expect(Settings.loadReadOnly({ cwd: agentDir, agentDir })).rejects.toThrow(/composer\.predictionModel/);
		// A valid project value must not hide the malformed global one.
		await expect(Settings.loadReadOnly({ cwd: projectDir, agentDir })).rejects.toThrow(/composer\.predictionModel/);
	});

	it("ignores a malformed project prediction model, which never takes effect", async () => {
		await writeYaml(projectConfigPath(), { composer: { predictionModel: false } });
		await writeSettings({ composer: { predictionModel: "@smol" } });
		expect(cfgComposerPredictionModel.get(await init())).toBe("@smol");
	});

	it("reports a reloaded prediction model that a project value shadows", async () => {
		await writeYaml(projectConfigPath(), { composer: { predictionModel: "other/large" } });
		await writeSettings({ composer: { predictionModel: "@smol" } });
		const settings = await init();
		const session = settings.overlay({}, { derived: true });
		const seen: unknown[] = [];
		const stops = [settings, session].map(scope =>
			cfgComposerPredictionModel.listen(scope, (next, previous) => void seen.push([previous, next])),
		);
		await writeSettings({ composer: { predictionModel: "@tiny" } });
		await settings.reloadFromDisk();
		await Promise.resolve();
		expect(seen).toEqual([
			["@smol", "@tiny"],
			["@smol", "@tiny"],
		]);
		for (const stop of stops) stop();
		await writeSettings({ composer: { predictionModel: "@slow" } });
		await settings.reloadFromDisk();
		await Promise.resolve();
		expect(seen).toHaveLength(2);
	});
	/** Touches an unrelated key so the (migrated) tree is written back, then returns config.yml. */
	const saveTouched = async (settings: Settings) => {
		cfgDisplayCacheMissMarker.set(settings, true);
		await settings.flush();
		return readSettings();
	};
	const linkConfig = (target: string) => fs.promises.symlink(target, getConfigPath(), "file");
	const expectConfigLinked = () => expect(fs.lstatSync(getConfigPath()).isSymbolicLink()).toBe(true);
	const saveVersion = async (version: number) => {
		const settings = await init();
		cfgSetupVersion.set(settings, version);
		await settings.flush();
	};
	/** config.yml -> mid.yml -> final.yml, with final.yml missing. */
	const linkDanglingChain = async () => {
		const finalPath = tempDir.join("final-config.yml");
		const midPath = tempDir.join("mid-config.yml");
		await fs.promises.symlink(finalPath, midPath, "file");
		await linkConfig(midPath);
		return { finalPath, midPath };
	};
	const silenceWarnings = () => vi.spyOn(logger, "warn").mockImplementation(() => {});

	describe("main config file selection", () => {
		it("loads, updates, and clones onto an existing config.yaml without creating config.yml", async () => {
			const yamlConfigPath = path.join(agentDir, "config.yaml");
			await writeYaml(yamlConfigPath, { setupVersion: 1 });

			const settings = await init();
			expect(cfgSetupVersion.get(settings)).toBe(1);
			cfgSetupVersion.set(settings, 2);
			await settings.flush();
			expect((await readYaml(yamlConfigPath)).setupVersion).toBe(2);

			const cloned = await settings.cloneForCwd(tempDir.join("other-project"));
			cfgSetupVersion.set(cloned, 3);
			await cloned.flush();
			expect((await readYaml(yamlConfigPath)).setupVersion).toBe(3);
			expect(await Bun.file(getConfigPath()).exists()).toBe(false);
		});

		it("creates config.yml only once a setting is changed", async () => {
			const settings = await init();
			expect(await Bun.file(getConfigPath()).exists()).toBe(false);

			cfgTerminalShowProgress.set(settings, true);
			await settings.flush();

			expect(await readSettings()).toEqual({ terminal: { showProgress: true } });
			expect(await Bun.file(path.join(agentDir, "config.yaml")).exists()).toBe(false);
		});

		it("writes mapping headers without trailing whitespace and preserves multiline values", async () => {
			const multiline = ["first line", "scalar line ending in colon: ", "third line "].join("\n");
			const custom = {
				"quoted:key": { nested: [{ value: multiline }] },
				emptyObject: {},
				emptyArray: [],
				emptyString: "",
			};
			await writeSettings({ custom, theme: { dark: "anthracite" } });
			const settings = await init();

			cfgThemeDark.set(settings, "titanium");
			await settings.flush();

			const content = await Bun.file(getConfigPath()).text();
			expect(content).not.toMatch(/: +$/m);
			expect(YAML.parse(content)).toEqual({ custom, theme: { dark: "titanium" } });
		});
	});

	it("logs each unknown status line segment once per setting while preserving the config", async () => {
		await writeSettings({
			statusLine: {
				preset: "custom",
				leftSegments: ["modle", "git", "modle"],
				rightSegments: ["usage", "sesion", "modle"],
			},
		});
		const warn = silenceWarnings();

		const settings = await init();

		expect(cfgStatusLineLeftSegments.get(settings) as unknown).toEqual(["modle", "git", "modle"]);
		expect(
			warn.mock.calls.filter(([message]) => String(message).startsWith("Settings: unknown status line")),
		).toEqual([
			['Settings: unknown status line segment "modle"', { setting: "statusLine.leftSegments" }],
			['Settings: unknown status line segment "sesion"', { setting: "statusLine.rightSegments" }],
			['Settings: unknown status line segment "modle"', { setting: "statusLine.rightSegments" }],
		]);
	});

	it.each(["global", "project", "overlay"] as const)(
		"points shellPath errors at the %s file that supplied it",
		async source => {
			const configPath = {
				global: path.join(agentDir, "config.yaml"),
				project: projectConfigPath(),
				overlay: tempDir.join("shell-overlay.yml"),
			}[source];
			await writeYaml(configPath, { shellPath: tempDir.join("missing-bash") });

			const settings = await init(source === "overlay" ? { configFiles: [configPath] } : {});

			expect(() => settings.getShellConfig()).toThrow(`Please update shellPath in ${configPath}`);
		},
	);

	describe("config file failure safety", () => {
		const malformed = 'modelRoles:\n  default: "unterminated\n';

		it("keeps malformed configs for read-only loads but moves them aside and refuses to start otherwise", async () => {
			const projectAgentDir = path.dirname(projectConfigPath());
			await Promise.all([Bun.write(getConfigPath(), malformed), Bun.write(projectConfigPath(), malformed)]);

			await expect(Settings.loadReadOnly({ cwd: projectDir, agentDir })).rejects.toThrow(
				"Settings config is invalid",
			);
			expect(await Bun.file(getConfigPath()).text()).toBe(malformed);
			expect([...brokenBackups(agentDir), ...brokenBackups(projectAgentDir)]).toEqual([]);

			// Both failures are observed: neither surfaces as an unhandled rejection.
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown): void => {
				unhandled.push(reason);
			};
			process.on("unhandledRejection", onUnhandled);
			try {
				await expect(init()).rejects.toThrow("Settings config is invalid");
				expect(unhandled).toEqual([]);
			} finally {
				process.removeListener("unhandledRejection", onUnhandled);
			}
			expect(await Bun.file(getConfigPath()).exists()).toBe(false);
			const backups = brokenBackups(agentDir);
			expect(backups).toHaveLength(1);
			expect(await Bun.file(path.join(agentDir, backups[0])).text()).toBe(malformed);
			expect(brokenBackups(projectAgentDir)).toHaveLength(1);
		});

		it("rejects when another process quarantines malformed config before the lock is acquired", async () => {
			const configPath = getConfigPath();
			const backupPath = `${configPath}.broken-other-process`;
			await Bun.write(configPath, malformed);
			const canonicalConfigPath = await fs.promises.realpath(configPath);
			const withFileLock = fileLock.withFileLock;
			let movedAside = false;
			vi.spyOn(fileLock, "withFileLock").mockImplementation(async (filePath, fn, options) => {
				if (!movedAside && filePath === canonicalConfigPath) {
					await fs.promises.rename(configPath, backupPath);
					movedAside = true;
				}
				return await withFileLock(filePath, fn, options);
			});

			await expect(init()).rejects.toThrow("invalid before locking and is now missing");

			expect(movedAside).toBe(true);
			expect(await Bun.file(configPath).exists()).toBe(false);
			expect(await Bun.file(backupPath).text()).toBe(malformed);
		});

		const failureScopes = {
			global: {
				file: getConfigPath,
				seed: { auth: { broker: { token: "TOP-SECRET" } }, modelRoles: { default: "keep/default" } },
				change: (settings: Settings) => cfgThemeDark.set(settings, "anthracite"),
				saved: { theme: { dark: "anthracite" } },
			},
			project: {
				file: projectConfigPath,
				seed: { modelRoles: { default: "keep/default" }, custom: { keep: true } },
				change: (settings: Settings) => settings.setProjectModelRole("smol", "new/smol"),
				saved: { modelRoles: { default: "keep/default", smol: "new/smol" } },
			},
		};

		it.each([
			["global", "corrupted"],
			["global", "unreadable"],
			["project", "corrupted"],
			["project", "unreadable"],
		] as const)("%s config %s after startup is preserved and the pending change retried", async (scope, failure) => {
			const { file, seed, change, saved } = failureScopes[scope];
			await writeSettings(scope === "global" ? seed : {});
			if (scope === "project") await writeYaml(file(), seed);
			const settings = await init();
			const dir = path.dirname(file());
			let original = await Bun.file(file()).text();
			if (failure === "corrupted") {
				original = malformed;
				await Bun.write(file(), original);
			}
			change(settings);
			if (failure === "unreadable") {
				vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(new FsCodeError("EIO", "injected read failure"));
			}

			await expect(settings.flush()).rejects.toThrow(
				failure === "corrupted" ? "Settings config is invalid" : "Failed to read settings config",
			);
			vi.restoreAllMocks();

			const backups = brokenBackups(dir);
			if (failure === "corrupted") {
				expect(await Bun.file(file()).exists()).toBe(false);
				expect(backups).toHaveLength(1);
			} else {
				expect(await Bun.file(file()).text()).toBe(original);
				expect(backups).toEqual([]);
			}

			await settings.flush();
			expect(await readYaml(file())).toEqual({ ...seed, ...saved });
			if (failure === "corrupted") expect(await Bun.file(path.join(dir, backups[0])).text()).toBe(original);
			expect(fs.readdirSync(dir).some(name => name.endsWith(".tmp"))).toBe(false);
			if (scope === "global" && process.platform !== "win32") {
				expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
			}
		});

		it("falls back to move-aside replacement when Windows reports EPERM", async () => {
			await writeSettings({ setupVersion: 1 });
			const settings = await init();
			const canonicalConfigPath = await fs.promises.realpath(getConfigPath());
			const rename = fs.promises.rename.bind(fs.promises);
			let injected = false;
			vi.spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
				if (!injected && String(source).endsWith(".tmp") && String(target) === canonicalConfigPath) {
					injected = true;
					throw new FsCodeError("EPERM", "injected Windows replacement failure");
				}
				await rename(source, target);
			});

			cfgSetupVersion.set(settings, 2);
			await settings.flush();

			expect(injected).toBe(true);
			expect(await readSettings()).toEqual({ setupVersion: 2 });
			expect(fs.readdirSync(agentDir).some(name => name.endsWith(".tmp") || name.endsWith(".bak"))).toBe(false);
		});
	});

	describe("symlinked config writes", () => {
		// Each setup links config.yml and returns where the save lands, links that must survive, and a file never created.
		it.each<[string, () => Promise<{ landing: string; links: string[]; stray?: string }>]>([
			[
				"an existing target",
				async () => {
					const landing = tempDir.join("managed-config.yml");
					await writeYaml(landing, { setupVersion: 1 });
					await linkConfig(landing);
					return { landing, links: [] };
				},
			],
			[
				"a dangling chain",
				async () => {
					const { finalPath, midPath } = await linkDanglingChain();
					return { landing: finalPath, links: [midPath] };
				},
			],
			[
				// mid.yml sits under alias -> physical/deep and climbs out with `../../`: popping the physical parent
				// lands on physical/final.yml, while a lexical resolve would clobber the alias's sibling.
				"a relative intermediate hop under a symlinked alias",
				async () => {
					const deepDir = tempDir.join("physical", "deep");
					fs.mkdirSync(path.join(deepDir, "sub"), { recursive: true });
					await fs.promises.symlink(deepDir, tempDir.join("alias"), "dir");
					const midPath = tempDir.join("alias", "sub", "mid-config.yml");
					await fs.promises.symlink("../../final-config.yml", midPath, "file");
					await linkConfig(midPath);
					const landing = tempDir.join("physical", "final-config.yml");
					return { landing, links: [midPath], stray: tempDir.join("final-config.yml") };
				},
			],
			[
				"a physically traversed child/..",
				async () => {
					fs.mkdirSync(path.join(agentDir, "realdir", "child"), { recursive: true });
					await linkConfig("realdir/child/../final-config.yml");
					return { landing: path.join(agentDir, "realdir", "final-config.yml"), links: [] };
				},
			],
		])("writes through %s while preserving every link", async (_name, setup) => {
			const { landing, links, stray } = await setup();

			await saveVersion(2);

			expect(await readYaml(landing)).toEqual({ setupVersion: 2 });
			if (stray) expect(fs.existsSync(stray)).toBe(false);
			for (const link of [getConfigPath(), ...links]) expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		});

		it("lands on the deepest resolved hop when an intermediate link vanishes mid-walk", async () => {
			// The ENOENT from readlink(mid) must not collapse the write back onto config.yml itself.
			const { finalPath, midPath } = await linkDanglingChain();
			const settings = await init();
			const removed = interceptOnce("readlink", await withCanonicalParent(midPath), async () => {
				await fs.promises.unlink(midPath);
				throw new FsCodeError("ENOENT", "injected mid-chain link removal");
			});

			cfgSetupVersion.set(settings, 4);
			await settings.flush();

			expect(removed.fired).toBe(true);
			expectConfigLinked();
			expect(fs.lstatSync(midPath).isSymbolicLink()).toBe(false);
			expect(await readYaml(midPath)).toEqual({ setupVersion: 4 });
			expect(fs.existsSync(finalPath)).toBe(false);
		});

		it("throws a bounded ELOOP when the chain turns cyclic after realpath reports ENOENT", async () => {
			const { midPath } = await linkDanglingChain();
			const canonicalMidPath = await withCanonicalParent(midPath);
			const settings = await init();
			const readlink = fs.promises.readlink.bind(fs.promises);
			let readlinkCalls = 0;
			// Far above the resolver's hop cap: an unbounded walk stops here with a distinct error instead of hanging.
			const safetyValve = 500;
			vi.spyOn(fs.promises, "readlink").mockImplementation((async (target: fs.PathLike) => {
				readlinkCalls++;
				if (readlinkCalls > safetyValve) throw new FsCodeError("ETESTVALVE", "unbounded symlink walk");
				// A concurrent retarget of mid back at the chain head closes the cycle.
				if (String(target) === canonicalMidPath) return getConfigPath();
				return readlink(target);
			}) as typeof fs.promises.readlink);

			cfgSetupVersion.set(settings, 5);
			await expect(settings.flush()).rejects.toThrow(/ELOOP/);
			expect(readlinkCalls).toBeLessThanOrEqual(safetyValve);
		});

		it.each(["relative", "absolute"] as const)(
			"lands a %s `alias/..` target where the filesystem resolves it",
			async kind => {
				// POSIX follows alias -> elsewhere/deep and pops its physical parent; Windows collapses `alias\..`
				// lexically (and normalizes absolute targets at link creation) to the base dir.
				const elsewhereDir = tempDir.join("elsewhere");
				fs.mkdirSync(path.join(elsewhereDir, "deep"), { recursive: true });
				const baseDir = kind === "relative" ? agentDir : tempDir.join("base");
				fs.mkdirSync(baseDir, { recursive: true });
				const aliasDir = path.join(baseDir, "alias");
				await fs.promises.symlink(path.join(elsewhereDir, "deep"), aliasDir, "dir");
				// Built by hand so path.join does not collapse the `..`.
				const prefix = kind === "relative" ? "alias" : aliasDir;
				await linkConfig(`${prefix}${path.sep}..${path.sep}final-config.yml`);
				const physicalFinal = path.join(elsewhereDir, "final-config.yml");
				const lexicalSibling = path.join(baseDir, "final-config.yml");
				const [resolvedFinal, strayFinal] = symlinkDotsCollapseLexically
					? [lexicalSibling, physicalFinal]
					: [physicalFinal, lexicalSibling];

				await saveVersion(8);

				expect(await readYaml(resolvedFinal)).toEqual({ setupVersion: 8 });
				expect(await readYaml(getConfigPath())).toEqual({ setupVersion: 8 });
				expect(fs.existsSync(strayFinal)).toBe(false);
				expectConfigLinked();
			},
		);

		it.each([
			["missing/../final-config.yml", "final-config.yml", true],
			["missing/child/..", "missing", true],
			["missing/", "missing", false],
		] as const)(
			"never lands a stray file for the dangling target %p",
			async (target, strayName, windowsResolvesLexically) => {
				// POSIX never enters `missing`, so neither `..` nor a trailing slash can be resolved: the write must
				// fail instead of creating a file the link never reads. Windows collapses `..` before any lookup.
				await linkConfig(target);
				const stray = path.join(agentDir, strayName);
				const settings = await init();
				cfgSetupVersion.set(settings, 10);
				if (symlinkDotsCollapseLexically && windowsResolvesLexically) {
					await settings.flush();
					expect(await readYaml(stray)).toEqual({ setupVersion: 10 });
					expect(await readYaml(getConfigPath())).toEqual({ setupVersion: 10 });
				} else {
					await expect(settings.flush()).rejects.toThrow();
					expect(fs.existsSync(stray)).toBe(false);
				}
				expectConfigLinked();
			},
		);

		it("does not mislocate when a dangling symlink component is followed by ..", async () => {
			// POSIX: `link -> missing` was never entered, so `link/..` fails. Windows collapses it to the link's
			// directory, so config.yml names a directory and startup refuses to read it.
			await fs.promises.symlink("missing", path.join(agentDir, "link"), "file");
			await linkConfig("link/..");

			if (symlinkDotsCollapseLexically) {
				await expect(init()).rejects.toThrow("Failed to read settings config");
			} else {
				const settings = await init();
				cfgSetupVersion.set(settings, 11);
				await expect(settings.flush()).rejects.toThrow();
			}

			expect(fs.existsSync(path.join(agentDir, "missing"))).toBe(false);
			expectConfigLinked();
		});

		it.each([
			["racetarget/", "file"],
			["racetarget/", "vanishing directory"],
			["racetarget/../victim.yml", "file"],
			["racetarget/../victim.yml", "vanishing directory"],
		] as const)("refuses to resolve %p when racetarget appears mid-walk as a %s", async (target, race) => {
			// realpath(config.yml) reports ENOENT, then a concurrent process materializes `racetarget` before the
			// walk reaches it: as a regular file, or as a directory removed again before the validation stat.
			// Either way it cannot be traversed, so POSIX must surface ENOTDIR rather than overwrite the file, the
			// sibling, or config.yml itself. Windows collapses `racetarget\..` lexically and lands on victim.yml.
			await linkConfig(target);
			const raceTarget = path.join(agentDir, "racetarget");
			const canonicalRaceTarget = await withCanonicalParent(raceTarget);
			const victim = path.join(agentDir, "victim.yml");
			await Bun.write(victim, "keep: me");
			const settings = await init();
			const created = interceptOnce("realpath", canonicalRaceTarget, () =>
				race === "file" ? Bun.write(raceTarget, "not a dir") : fs.mkdirSync(raceTarget),
			);
			const removed =
				race === "file"
					? undefined
					: interceptOnce("stat", canonicalRaceTarget, () =>
							fs.rmSync(raceTarget, { recursive: true, force: true }),
						);

			cfgSetupVersion.set(settings, 15);
			if (target.includes("..") && symlinkDotsCollapseLexically) {
				await settings.flush();
				expect(created.fired).toBe(false);
				expect(await readYaml(getConfigPath())).toEqual({ keep: "me", setupVersion: 15 });
			} else {
				await expect(settings.flush()).rejects.toThrow(/ENOTDIR/);
				expect(created.fired).toBe(true);
				if (removed) expect(removed.fired).toBe(true);
				expect(await Bun.file(victim).text()).toBe("keep: me");
				if (race === "file") expect(await Bun.file(raceTarget).text()).toBe("not a dir");
			}
			expectConfigLinked();
		});

		// Roots are seeded separately and must not be re-walked; Windows collapses dot segments lexically while
		// keeping leading `..` and a trailing separator; POSIX keeps `..` for the physical walk and treats `\` as
		// a filename character.
		it.each([
			["C:\\managed\\final.yml", path.win32, ["managed", "final.yml"]],
			["\\\\server\\share\\managed\\final.yml", path.win32, ["managed", "final.yml"]],
			["managed\\final.yml", path.win32, ["managed", "final.yml"]],
			["alias\\..\\final.yml", path.win32, ["final.yml"]],
			["..\\..\\final.yml", path.win32, ["..", "..", "final.yml"]],
			["missing\\", path.win32, ["missing", ""]],
			["managed\\config.yml", path.posix, ["managed\\config.yml"]],
			["/managed/final.yml", path.posix, ["managed", "final.yml"]],
			["alias/../final.yml", path.posix, ["alias", "..", "final.yml"]],
		] as const)("splits %p into physical walk segments", (target, engine, expected) => {
			expect(__physicalTargetSegmentsForTesting(target, engine)).toEqual([...expected]);
		});
	});

	describe("live persisted reload", () => {
		it("applies edits to the main config at its overlay position before saving", async () => {
			const base = tempDir.join("config-base.yml");
			const later = tempDir.join("config-later.yml");
			await writeYaml(base, {
				compaction: { idleEnabled: false },
				modelRoles: { default: "openai/base", smol: "openai/base-smol" },
			});
			await writeSettings({ modelRoles: { default: "openai/local" } });
			await writeYaml(later, { modelRoles: { smol: "openai/later" } });
			const settings = await init({ configFiles: [base, getConfigPath(), later] });

			cfgCompactionIdleEnabled.set(settings, true);
			settings.setModelRole("default", "openai/new");
			settings.setModelRole("smol", "openai/local-smol");
			expect(cfgCompactionIdleEnabled.get(settings)).toBe(true);
			expect(settings.getModelRole("default")).toBe("openai/new");
			expect(settings.getModelRole("smol")).toBe("openai/later");

			await settings.reloadFromDisk();
			expect(cfgCompactionIdleEnabled.get(settings)).toBe(true);
			expect(settings.getModelRole("default")).toBe("openai/new");
			expect(settings.getModelRole("smol")).toBe("openai/later");

			settings.setModelRole("default", undefined);
			expect(settings.getModelRole("default")).toBe("openai/base");
			await settings.flush();
		});

		it("rejects malformed live configs without moving them aside or replacing effective settings", async () => {
			await writeSettings({ setupVersion: 1, modelRoles: { global_role: "openai/global" } });
			await writeYaml(projectConfigPath(), { modelRoles: { project_role: "openai/project" } });
			const settings = await init();
			const malformedGlobal = 'setupVersion: 2\nmodelRoles:\n  global_role: "unterminated\n';
			const malformedProject = 'modelRoles:\n  project_role: "unterminated\n';
			await Promise.all([
				Bun.write(getConfigPath(), malformedGlobal),
				Bun.write(projectConfigPath(), malformedProject),
			]);

			await expect(settings.reloadFromDisk()).rejects.toThrow("Settings config is invalid");

			expect(await Bun.file(getConfigPath()).text()).toBe(malformedGlobal);
			expect(await Bun.file(projectConfigPath()).text()).toBe(malformedProject);
			expect(brokenBackups(agentDir)).toEqual([]);
			expect(brokenBackups(path.dirname(projectConfigPath()))).toEqual([]);
			expect(cfgSetupVersion.get(settings)).toBe(1);
			expect(settings.getModelRole("global_role")).toBe("openai/global");
			expect(settings.getModelRole("project_role")).toBe("openai/project");
		});

		it("refreshes native project settings without changing overlay or runtime precedence", async () => {
			await writeSettings({ task: { enableEffort: true, maxConcurrency: 2 }, retry: { modelFallback: true } });
			const overlayPath = tempDir.join("reload-overlay.yml");
			await writeYaml(overlayPath, { task: { enableEffort: false } });
			const reloadProjectDir = tempDir.join("reload-project");
			await fsp.mkdir(reloadProjectDir, { recursive: true });
			const projectConfig = path.join(getProjectAgentDir(reloadProjectDir), "config.yml");
			const settings = await Settings.loadIsolated({
				cwd: reloadProjectDir,
				agentDir,
				configFiles: [overlayPath],
				overrides: { "task.maxConcurrency": 7 },
			});
			const expectPrecedence = (overrides: Record<string, string>, modelFallback: boolean) => {
				expect(cfgTaskAgentModelOverrides.get(settings)).toEqual(overrides);
				expect(cfgRetryModelFallback.get(settings)).toBe(modelFallback);
				expect(cfgTaskEnableEffort.get(settings)).toBe(false);
				expect(cfgTaskMaxConcurrency.get(settings)).toBe(7);
			};

			await writeYaml(projectConfig, {
				task: { agentModelOverrides: { task: "xai-oauth/grok-4.6:medium" }, enableEffort: true, maxConcurrency: 3 },
				retry: { modelFallback: false },
			});
			await settings.reloadFromDisk();
			expectPrecedence({ task: "xai-oauth/grok-4.6:medium" }, false);

			await fsp.rm(projectConfig);
			await settings.reloadFromDisk();
			expectPrecedence({}, true);
		});

		it("retries when a persisted setting changes while files are being read", async () => {
			await writeSettings({ setupVersion: 1 });
			const settings = await init();
			const loadCapability = discovery.loadCapability;
			const projectLoadStarted = Promise.withResolvers<void>();
			const releaseProjectLoad = Promise.withResolvers<void>();
			let pauseProjectLoad = true;
			vi.spyOn(discovery, "loadCapability").mockImplementation(async (id, options) => {
				if (pauseProjectLoad) {
					pauseProjectLoad = false;
					projectLoadStarted.resolve();
					await releaseProjectLoad.promise;
				}
				return await loadCapability(id, options);
			});

			const reload = settings.reloadFromDisk();
			await projectLoadStarted.promise;
			cfgSetupVersion.set(settings, 2);
			releaseProjectLoad.resolve();
			await reload;
			await settings.flush();

			expect(cfgSetupVersion.get(settings)).toBe(2);
			expect((await readSettings()).setupVersion).toBe(2);
		});

		it("preserves runtime overrides and only signals semantic model-role changes", async () => {
			await writeSettings({ modelRoles: { default: "openai/original" } });
			const settings = await init();
			settings.overrideModelRoles({ runtime: "openai/runtime" });
			let signalCount = 0;
			cfgModelRoles.listen(settings, () => {
				signalCount++;
			});

			await settings.reloadFromDisk();
			await tick();
			expect(signalCount).toBe(0);
			expect(settings.getModelRole("runtime")).toBe("openai/runtime");

			await writeSettings({ modelRoles: { default: "openai/updated" } });
			await settings.reloadFromDisk();
			await tick();

			expect(signalCount).toBe(1);
			expect(settings.getModelRole("default")).toBe("openai/updated");
			expect(settings.getModelRole("runtime")).toBe("openai/runtime");
		});
	});

	describe("get()", () => {
		it("resolves overrides, schema defaults, and falsey values", () => {
			const isolated = Settings.isolated({
				"display.cacheMissMarker": false,
				setupVersion: 0,
				shellPath: "",
				enabledModels: [],
			});

			expect(cfgDisplayCacheMissMarker.get(isolated)).toBe(false);
			expect(cfgSetupVersion.get(isolated)).toBe(0);
			expect(cfgShellPath.get(isolated)).toBe("");
			expect(cfgEnabledModels.get(isolated)).toEqual([]);
		});

		it("treats a config key written without a value as unset (#13183)", async () => {
			// YAML parses a valueless key as null; resolveRoleChain crashed indexing retry.fallbackChains.
			await Bun.write(getConfigPath(), "retry:\n  fallbackChains:\ninlineToolDescriptors:\n");

			const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });

			expect(cfgRetryFallbackChains.get(settings)).toEqual({});
			expect(cfgInlineToolDescriptors.get(settings)).toBe("auto");
		});

		it("invalidates cached resolved values after set, override, and clearOverride", () => {
			const isolated = Settings.isolated();

			expect(cfgDisplayCacheMissMarker.get(isolated)).toBe(false);
			cfgDisplayCacheMissMarker.set(isolated, true);
			expect(cfgDisplayCacheMissMarker.get(isolated)).toBe(true);
			cfgDisplayCacheMissMarker.override(isolated, false);
			expect(cfgDisplayCacheMissMarker.get(isolated)).toBe(false);
			cfgDisplayCacheMissMarker.clearOverride(isolated);
			expect(cfgDisplayCacheMissMarker.get(isolated)).toBe(true);
		});

		it("isolates mutable defaults between instances and from the schema", () => {
			const first = Settings.isolated();
			const second = Settings.isolated();

			cfgEnabledModels.get(first).push("openai/gpt-test");
			cfgProvidersMaxInFlightRequests.get(first).openai = 1;

			expect(cfgEnabledModels.get(first)).toEqual(["openai/gpt-test"]);
			expect(cfgEnabledModels.get(second)).toEqual([]);
			expect(cfgProvidersMaxInFlightRequests.get(second)).toEqual({});
			expect(cfgEnabledModels.definition.default).toEqual([]);
			expect(cfgProvidersMaxInFlightRequests.definition.default).toEqual({});
			expect(cfgEnabledModels.isConfigured(first)).toBe(false);
			expect(cfgProvidersMaxInFlightRequests.isConfigured(first)).toBe(false);
		});

		it("filters path-scoped arrays by cwd prefix and re-resolves them when cwd changes", async () => {
			const workDir = path.join(projectDir, "work", "service");
			const privateDir = path.join(projectDir, "private", "app");
			fs.mkdirSync(workDir, { recursive: true });
			fs.mkdirSync(privateDir, { recursive: true });
			const work = path.join(projectDir, "work");
			const priv = path.join(projectDir, "private");
			await writeSettings({
				enabledModels: [
					"claude-sonnet-4-5",
					{ path: work, values: ["anthropic/claude-opus-4-5"] },
					{ path: priv, models: ["openai/gpt-5.2-codex"] },
				],
				disabledProviders: [
					"ollama",
					{ pathPrefix: work, providers: ["openai"] },
					{ path: priv, values: ["anthropic"] },
				],
			});

			const settings = await init({ cwd: workDir });
			const before = settings.revision;
			expect(cfgEnabledModels.get(settings)).toEqual(["claude-sonnet-4-5", "anthropic/claude-opus-4-5"]);
			expect(cfgDisabledProviders.get(settings)).toEqual(["ollama", "openai"]);

			await settings.reloadForCwd(privateDir);

			expect(settings.revision).toBeGreaterThan(before);
			expect(cfgEnabledModels.get(settings)).toEqual(["claude-sonnet-4-5", "openai/gpt-5.2-codex"]);
			expect(cfgDisabledProviders.get(settings)).toEqual(["ollama", "anthropic"]);
		});

		it.each([
			["ask.timeout", 2000, 2000],
			["snapcompact.systemPrompt", true, "all"],
			["spelling.autocomplete", true, "auto"],
			["spelling.autocomplete", false, "off"],
			["inlineToolDescriptors", true, "on"],
			["inlineToolDescriptors", false, "off"],
		] as const)("migrates a legacy %s override of %p", (id, value, expected) => {
			expect(lookup(id)?.get(Settings.isolated({ [id]: value }))).toBe(expected);
		});
	});

	it("isolates a throwing listener so the rest still receive the value", async () => {
		const isolated = Settings.isolated();
		const received: string[] = [];
		cfgInlineToolDescriptors.listen(isolated, () => {
			throw new Error("boom");
		});
		cfgInlineToolDescriptors.listen(isolated, value => {
			received.push(value);
		});

		cfgInlineToolDescriptors.set(isolated, "on");
		await tick();
		expect(received).toEqual(["on"]);
	});

	describe("merging external edits on save", () => {
		it("keeps disjoint external edits made before or after a local change", async () => {
			await writeSettings({ defaultThinkingLevel: Effort.Low });
			const settings = await init();
			cfgDefaultThinkingLevel.set(settings, Effort.High);

			await writeSettings({
				defaultThinkingLevel: Effort.Low,
				enabledModels: ["openai/gpt-5.2-codex"],
				shellPath: "/bin/zsh",
			});
			cfgThemeDark.set(settings, "anthracite");
			await settings.flush();

			expect(await readSettings()).toEqual({
				defaultThinkingLevel: Effort.High,
				enabledModels: ["openai/gpt-5.2-codex"],
				shellPath: "/bin/zsh",
				theme: { dark: "anthracite" },
			});
		});

		it.each([
			["after", Effort.High],
			["before", Effort.Medium],
		] as const)("resolves a same-key conflict for a local change made %s the external edit", async (order, wins) => {
			await writeSettings({ defaultThinkingLevel: Effort.Low });
			const settings = await init();
			if (order === "before") cfgDefaultThinkingLevel.set(settings, Effort.High);
			await writeSettings({ defaultThinkingLevel: Effort.Medium });
			if (order === "after") cfgDefaultThinkingLevel.set(settings, Effort.High);
			await settings.flush();

			expect((await readSettings()).defaultThinkingLevel).toBe(wins);
			expect(cfgDefaultThinkingLevel.get(settings)).toBe(wins);
		});

		it("reapplies runtime hooks when a later external edit wins", async () => {
			await writeSettings({ inlineToolDescriptors: "auto" });
			const settings = await init();
			const received: string[] = [];
			cfgInlineToolDescriptors.listen(settings, value => {
				received.push(value);
			});

			cfgInlineToolDescriptors.set(settings, "on");
			await tick();
			await writeSettings({ inlineToolDescriptors: "off" });
			await settings.flush();
			await tick();

			expect(cfgInlineToolDescriptors.get(settings)).toBe("off");
			expect(received).toEqual(["on", "off"]);
		});
	});

	describe("model role overrides", () => {
		const sonnet = "anthropic/claude-sonnet-4-5";
		const haiku = "anthropic/claude-haiku-4-5";
		const codex = "openai/gpt-5.2-codex";

		it("keeps runtime overrides out of config.yml and restores persisted roles when they are cleared", async () => {
			await writeSettings({ modelRoles: { default: sonnet, smol: haiku } });
			const settings = await init();
			settings.overrideModelRoles({ default: codex, smol: codex });

			settings.setModelRole("advisor", "moonshot/kimi-k2");
			await settings.flush();
			expect((await readSettings()).modelRoles).toEqual({
				default: sonnet,
				smol: haiku,
				advisor: "moonshot/kimi-k2",
			});
			expect(settings.getModelRole("default")).toBe(codex);

			// A role saved over an override takes effect immediately and survives clearing the overrides.
			settings.setModelRole("smol", "anthropic/claude-opus-4-5");
			expect(settings.getModelRole("smol")).toBe("anthropic/claude-opus-4-5");
			cfgModelRoles.clearOverride(settings);
			expect(settings.getModelRole("default")).toBe(sonnet);
			expect(settings.getModelRole("smol")).toBe("anthropic/claude-opus-4-5");
		});

		it("merges per role: concurrent external edits survive, and an external edit wins over a queued local one", async () => {
			const kimi = "moonshot/kimi-k3:max";
			await writeSettings({ modelRoles: { default: sonnet, advisor: "moonshot/kimi-k2" } });
			const settings = await init();
			settings.setModelRole("default", codex);
			// Another instance edits default and advisor and adds vision, leaving this process's snapshot stale.
			await writeSettings({ modelRoles: { default: kimi, advisor: kimi, vision: haiku } });

			settings.setModelRole("smol", haiku);
			await settings.flush();

			expect((await readSettings()).modelRoles).toEqual({
				default: kimi,
				advisor: kimi,
				vision: haiku,
				smol: haiku,
			});
			expect(settings.getModelRole("default")).toBe(kimi);
		});

		it("does not replay a preserved role after the save writes it", async () => {
			await writeSettings({ modelRoles: { default: sonnet } });
			const settings = await init();
			const firstSaveEntered = Promise.withResolvers<void>();
			const firstSaveFinished = Promise.withResolvers<void>();
			const withFileLock = fileLock.withFileLock;
			vi.spyOn(fileLock, "withFileLock").mockImplementation(async (filePath, fn, options) => {
				firstSaveEntered.resolve();
				const result = await withFileLock(filePath, fn, options);
				firstSaveFinished.resolve();
				return result;
			});

			settings.setModelRole("smol", haiku);
			await firstSaveEntered.promise;
			settings.setModelRole("advisor", "moonshot/kimi-k3:max");
			await firstSaveFinished.promise;
			expect((await readSettings()).modelRoles).toEqual({
				default: sonnet,
				smol: haiku,
				advisor: "moonshot/kimi-k3:max",
			});

			const external = { default: sonnet, smol: haiku, advisor: "external/new-advisor" };
			await writeSettings({ modelRoles: external });
			await settings.flush();

			expect((await readSettings()).modelRoles).toEqual(external);
		});

		it.each([false, true])(
			"clears a role when setModelRole receives undefined (runtime override: %p)",
			overridden => {
				const settings = Settings.isolated({ modelRoles: { smol: haiku } });
				if (overridden) settings.overrideModelRoles({ smol: codex });

				settings.setModelRole("smol", undefined);

				expect(settings.getModelRole("smol")).toBeUndefined();
				expect(Object.hasOwn(settings.getModelRoles(), "smol")).toBe(false);
			},
		);
	});

	describe("editVariantForModel", () => {
		it("matches case-insensitively and refreshes when the active project settings change", async () => {
			const otherProjectDir = tempDir.join("other-project");
			fs.mkdirSync(getProjectAgentDir(otherProjectDir), { recursive: true });
			await Bun.write(projectSettingsJson(), JSON.stringify({ edit: { modelVariants: { kimi: "hashline" } } }));
			await Bun.write(
				path.join(getProjectAgentDir(otherProjectDir), "settings.json"),
				JSON.stringify({ edit: { modelVariants: { "gpt-5": "apply_patch" } } }),
			);
			const settings = await init();

			expect(editVariantForModel(settings, "openrouter/moonshotai/Kimi-K2-Instruct")).toBe("hashline");

			await settings.reloadForCwd(otherProjectDir);

			expect(editVariantForModel(settings, "openrouter/moonshotai/Kimi-K2-Instruct")).toBeUndefined();
			expect(editVariantForModel(settings, "openai/gpt-5.2-codex")).toBe("apply_patch");
		});

		it("maps removed atom edit mode settings to hashline", async () => {
			await writeSettings({
				edit: { mode: "atom", modelVariants: { "claude-opus": "atom", "gpt-5": "apply_patch" } },
			});

			const settings = await init();

			expect(cfgEditMode.get(settings)).toBe("hashline");
			expect(editVariantForModel(settings, "claude-opus-4-5")).toBe("hashline");
			expect(editVariantForModel(settings, "gpt-5.2")).toBe("apply_patch");
		});
	});

	describe("kind role settings migration", () => {
		type LegacyMigrationCase = readonly [
			path: string,
			value: unknown,
			expectedRoles: Record<string, string>,
			expectedChains: Record<string, string[]>,
		];

		/** The first candidate becomes the role, the rest its fallback chain. */
		const chainCase = (legacyPath: string, value: unknown, kind: "web" | "image", candidates: string[]) =>
			[legacyPath, value, { [kind]: candidates[0] }, { [kind]: candidates.slice(1) }] as const;
		const judgeCase = (legacyPath: string, local: string): LegacyMigrationCase => [
			legacyPath,
			local,
			{ judge: "typesafe/jev-1.14.0" },
			{ judge: [`local/${local}`, "@tiny", "@smol", "@default"] },
		];
		const cases: LegacyMigrationCase[] = [
			chainCase(
				"providers.webSearchOrder",
				["gemini", "anthropic", "codex", "xai", "exa", "tavily"],
				"web",
				prioritized("web", [
					"google/gemini-2.5-flash",
					"anthropic/claude-haiku-4-5",
					"openai-codex/gpt-6-luna",
					"xai/grok-4.5",
					"web/exa",
					"web/tavily",
				]),
			),
			chainCase(
				"providers.webSearchExclude",
				["xai", "public"],
				"web",
				MODEL_PRIO.web.filter(selector => selector !== "web/public"),
			),
			["providers.webSearchGeminiModel", "gemini-custom", {}, {}],
			chainCase(
				"providers.imageOrder",
				["openai", "openai-codex", "xai", "openrouter", "gemini", "deepinfra"],
				"image",
				prioritized("image", [
					"openai/gpt-image-2",
					"openai-codex/gpt-image-2",
					"xai/grok-imagine-image",
					"openrouter/google/gemini-nano-banana-3",
					"google/gemini-nano-banana-3",
					"deepinfra/black-forest-labs/FLUX-2-pro",
				]),
			),
			["providers.tts", "local", { speech: "local/phonon-31m" }, { speech: [] }],
			["providers.tts", "xai", { speech: "xai/grok-tts" }, { speech: [] }],
			["providers.judgmentProvider", "llm", { judge: "@tiny" }, { judge: ["@smol", "@default"] }],
			judgeCase("providers.autoThinkingModel", "qwen3-1.7b"),
			judgeCase("providers.unexpectedStopModel", "gemma-3-1b"),
			["providers.tinyModel", "lfm2.5-230m", { tiny: "local/lfm2.5-230m" }, {}],
			["providers.memoryModel", "lfm2-1.2b", { memory: "local/lfm2-1.2b" }, {}],
			["tts.localModel", "phonon-31m", {}, {}],
			["stt.modelName", "fast", { dictation: "local/whisper-base" }, {}],
			["stt.modelName", "balanced", { dictation: "local/whisper-small" }, {}],
			["stt.modelName", "turbo", { dictation: "local/whisper-large-v3-turbo" }, {}],
			chainCase("providers.webSearch", "exa", "web", webExaCandidates),
			chainCase("providers.image", "xai", "image", prioritized("image", ["xai/grok-imagine-image"])),
		];

		it.each(cases)("migrates nested and flat %s=%j", async (legacyPath, value, expectedRoles, expectedChains) => {
			const [root, key] = legacyPath.split(".");
			for (const input of [{ [root]: { [key]: value } }, { [legacyPath]: value }]) {
				await writeSettings(input);
				const settings = await init();

				expect(cfgModelRoles.get(settings)).toEqual(expectedRoles);
				expect(cfgRetryFallbackChains.get(settings)).toEqual(expectedChains);

				const saved = await saveTouched(settings);
				expect(saved.modelRoles ?? {}).toEqual(expectedRoles);
				expect((saved.retry as Record<string, unknown> | undefined)?.fallbackChains ?? {}).toEqual(expectedChains);
				expect(Object.hasOwn(saved, legacyPath)).toBe(false);
				expect(Object.hasOwn((saved[root] as Record<string, unknown> | undefined) ?? {}, key)).toBe(false);
			}
		});

		it("repairs the old generated web fallback pair without changing unrelated chains", async () => {
			await writeSettings({
				modelRoles: { web: "web/parallel" },
				retry: {
					fallbackChains: {
						web: [
							"web/searxng",
							"openai-codex/gpt-6-luna",
							"openai-codex/gpt-5.6",
							"openai-codex/gpt-5.5",
							"xai/grok-4.5",
						],
						slow: ["openai-codex/gpt-5.5"],
					},
				},
			});

			const settings = await init();

			expect(cfgRetryFallbackChains.get(settings)).toEqual({
				web: ["web/searxng", "openai-codex/gpt-6-luna", "openai-codex/gpt-5.6-sol", "xai/grok-4.5"],
				slow: ["openai-codex/gpt-5.5"],
			});
			const codex = getBundledModels("openai-codex").filter(model => model.webSearch);
			expect(resolveRoleChain("web", settings, codex).map(candidate => candidate.model.id)).toEqual([
				"gpt-6-luna",
				"gpt-5.6-sol",
			]);
		});

		it("preserves explicit roles and empty chains while prepending local tiny and memory models", async () => {
			const chains = { web: [], judge: [] };
			await writeSettings({
				modelRoles: {
					web: "custom/web",
					judge: "custom/judge",
					tiny: "custom/tiny,@smol",
					memory: "custom/memory",
				},
				retry: { fallbackChains: chains },
				providers: {
					webSearchOrder: ["exa"],
					judgmentProvider: "llm",
					tinyModel: "lfm2.5-230m",
					memoryModel: "lfm2-1.2b",
				},
			});

			const settings = await init();

			expect(cfgModelRoles.get(settings)).toEqual({
				web: "custom/web",
				judge: "custom/judge",
				tiny: "local/lfm2.5-230m,custom/tiny,@smol",
				memory: "local/lfm2-1.2b,custom/memory",
			});
			expect(cfgRetryFallbackChains.get(settings)).toEqual(chains);
		});
	});

	describe("migrations", () => {
		// Rest parameters keep the arity at 0 so short rows are not mistaken for a `done` callback.
		it.each(migrationCases)("migrates legacy config %j", async (...row) => {
			const [config, expected, saved, unconfigured = []] = row;
			if (typeof config === "string") await Bun.write(getConfigPath(), config);
			else await writeSettings(config);

			const settings = await init();

			for (const id in expected) expect(lookup(id)?.get(settings)).toEqual(expected[id]);
			for (const id of unconfigured) expect(lookup(id)?.isConfigured(settings)).toBe(false);
			if (saved) {
				const onDisk = await saveTouched(settings);
				for (const key in saved) expect(onDisk[key]).toEqual(saved[key]);
			}
		});

		it("persists migrated consent/max keys and drops legacy nested parents on save", async () => {
			await writeSettings({ dev: { autoqa: { consent: "denied" } }, todo: { reminders: { max: 1 } } });

			const onDisk = await saveTouched(await init());

			expect(onDisk.dev).toEqual({ autoqaConsent: "denied" });
			expect(onDisk.todo).toEqual({ remindersMax: 1 });
			expect(onDisk["dev.autoqa.consent"]).toBeUndefined();
			expect(onDisk["todo.reminders.max"]).toBeUndefined();

			const reloaded = await Settings.loadIsolated({ cwd: projectDir, agentDir });
			expect(cfgDevAutoqaConsent.get(reloaded)).toBe("denied");
			expect(cfgDevAutoqa.isConfigured(reloaded)).toBe(false);
			expect(cfgTodoRemindersMax.get(reloaded)).toBe(1);
			expect(cfgTodoReminders.get(reloaded)).toBe(true);
		});

		it("moves legacy lastChangelogVersion into the marker file without clobbering an existing marker", async () => {
			const markerPath = path.join(agentDir, "last-changelog-version");
			await writeSettings({ lastChangelogVersion: "0.40.0" });

			const onDisk = await saveTouched(await init());

			expect(fs.readFileSync(markerPath, "utf8")).toBe("0.40.0");
			expect("lastChangelogVersion" in onDisk).toBe(false);
			expect((onDisk.display as Record<string, unknown>).cacheMissMarker).toBe(true);

			fs.writeFileSync(markerPath, "0.41.0");
			await writeSettings({ lastChangelogVersion: "0.40.0" });
			resetSettingsForTest();
			await init();
			expect(fs.readFileSync(markerPath, "utf8")).toBe("0.41.0");
		});

		it("migrates settings.json with comments and does not resurrect it after config.yml is removed", async () => {
			const jsonPath = path.join(agentDir, "settings.json");
			await Bun.write(jsonPath, `{\n// comment\n"symbolPreset": "ascii", /* multiline */ "queueMode": "all"\n}`);

			expect(cfgSymbolPreset.get(await init())).toBe("ascii");
			expect(await Bun.file(getConfigPath()).exists()).toBe(true);
			expect(fs.existsSync(jsonPath)).toBe(false);
			expect(fs.existsSync(`${jsonPath}.bak`)).toBe(true);

			await fs.promises.rm(getConfigPath());
			resetSettingsForTest();
			AgentStorage.close();
			const reloaded = await init();

			expect(cfgSymbolPreset.get(reloaded)).toBe("unicode");
			expect(await Bun.file(getConfigPath()).exists()).toBe(false);
			expect(fs.existsSync(`${jsonPath}.bak`)).toBe(true);
		});

		it("does not resurrect agent.db settings after config.yml is deleted", async () => {
			const dbPath = getAgentDbPath(agentDir);
			const db = new Database(dbPath);
			db.exec(
				"CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)",
			);
			db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 1)").run(
				"symbolPreset",
				JSON.stringify("ascii"),
			);
			db.close();

			const first = await init();
			expect(cfgSymbolPreset.get(first)).toBe("ascii");
			expect((await readSettings()).symbolPreset).toBe("ascii");
			const storage = await AgentStorage.open(dbPath);
			expect(storage.getSettings()).toBeNull();

			await fs.promises.unlink(getConfigPath());
			AgentStorage.close();
			resetSettingsForTest();

			const second = await init();
			expect(cfgSymbolPreset.get(second)).toBe("unicode");
			expect(cfgSymbolPreset.isConfigured(second)).toBe(false);
			expect(await Bun.file(getConfigPath()).exists()).toBe(false);
		});

		it("keeps settings.json when the migrated config.yml write fails", async () => {
			const jsonPath = path.join(agentDir, "settings.json");
			const legacy = { symbolPreset: "ascii", queueMode: "all" };
			await Bun.write(jsonPath, JSON.stringify(legacy));
			const open = fs.promises.open.bind(fs.promises);
			vi.spyOn(fs.promises, "open").mockImplementation(async (filePath, flags, mode) => {
				if (String(filePath).includes(`${path.sep}config.yml.`) && String(filePath).endsWith(".tmp")) {
					throw new FsCodeError("EACCES", "injected migration write failure");
				}
				return open(filePath, flags, mode);
			});
			const warnSpy = silenceWarnings();

			await init();

			expect(JSON.parse(await Bun.file(jsonPath).text())).toEqual(legacy);
			expect(fs.existsSync(`${jsonPath}.bak`)).toBe(false);
			expect(await Bun.file(getConfigPath()).exists()).toBe(false);
			expect(warnSpy).toHaveBeenCalledWith(
				"Settings: failed to write migrated config.yml",
				expect.objectContaining({ path: getConfigPath() }),
			);
		});
	});

	describe("provider request limits", () => {
		it("applies the effective merged value as the process-wide limit", async () => {
			const settings = Settings.isolated({ "providers.maxInFlightRequests": { openai: 1 } });
			bindEffects(settings);
			registerMockApi();
			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			// The second request either queues behind the limit or, if the limit is ignored, reaches the provider.
			const secondArrived = Promise.withResolvers<"queued" | "dispatched">();
			let active = 0;
			let maxActive = 0;
			let calls = 0;
			const mock = createMockModel({
				provider: "openai",
				handler: async () => {
					const call = ++calls;
					maxActive = Math.max(maxActive, ++active);
					if (call === 1) {
						firstStarted.resolve();
						await releaseFirst.promise;
					} else secondArrived.resolve("dispatched");
					active--;
					return { content: [`reply ${call}`] };
				},
			});
			const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] };

			cfgProvidersMaxInFlightRequests.set(settings, { openai: 4 });

			const firstResult = streamSimple(mock.model, context).result();
			await firstStarted.promise;
			__providerInFlightForTesting.setWaitObserver(() => secondArrived.resolve("queued"));
			try {
				const second = streamSimple(mock.model, context);

				expect(await secondArrived.promise).toBe("queued");
				expect(cfgProvidersMaxInFlightRequests.get(settings)).toEqual({ openai: 1 });
				expect(mock.calls).toHaveLength(1);

				releaseFirst.resolve();
				await Promise.all([firstResult, second.result()]);
				expect(maxActive).toBe(1);
			} finally {
				__providerInFlightForTesting.setWaitObserver(undefined);
			}
		});

		it.each([
			["config.yml", "2"],
			["project settings.json", 0],
			["config overlay", -1],
		] as const)("rejects invalid provider limits from %s", async (source, limit) => {
			const config = { providers: { maxInFlightRequests: { openai: limit } } };
			const overlayPath = tempDir.join("overlay.yml");
			if (source === "config.yml") await writeSettings(config);
			else if (source === "project settings.json") await Bun.write(projectSettingsJson(), JSON.stringify(config));
			else await writeYaml(overlayPath, config);

			await expect(
				init(
					source === "config.yml"
						? {}
						: { inMemory: true, configFiles: source === "config overlay" ? [overlayPath] : [] },
				),
			).rejects.toThrow("Provider request limits must be positive numbers: openai");
		});
	});

	it("reports the extensions source level: user for user settings and overrides, project for project settings.json", async () => {
		await writeSettings({ extensions: ["../user-ext"] });
		const settings = await init();
		expect(settings.extensionsSourceLevel()).toBe("user");
		cfgExtensions.override(settings, ["../override-ext"]);
		expect(settings.extensionsSourceLevel()).toBe("user");

		cfgExtensions.clearOverride(settings);
		await Bun.write(projectSettingsJson(), JSON.stringify({ extensions: ["../project-ext"] }));
		await settings.reloadFromDisk();
		expect(cfgExtensions.get(settings)).toContain("../project-ext");
		expect(settings.extensionsSourceLevel()).toBe("project");
	});

	describe("project settings.json parse warnings", () => {
		const malformedJson = '{ "symbolPreset": "ascii", }';
		const mockCapabilityWarnings = (warnings: string[]) =>
			vi.spyOn(discovery, "loadCapability").mockResolvedValue({ items: [], all: [], warnings, providers: [] });

		it("drops user-level warnings that #readProjectSettings does not merge", async () => {
			mockCapabilityWarnings([
				`[OMP] Failed to parse ${path.join(tempDir.path(), "home", ".omp", "agent", "settings.json")}`,
				"[OMP] Failed to load: boom",
				`[OMP] Failed to parse ${projectSettingsJson()}`,
			]);
			const warnSpy = silenceWarnings();

			await init({ inMemory: true });

			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(projectSettingsJson()));
			expect(warnSpy.mock.calls.filter(args => /home|Failed to load/.test(String(args[0])))).toEqual([]);
		});

		it("logs project warnings when the cwd is a filesystem root", async () => {
			const root = path.parse(projectDir).root;
			const rootSettingsJson = path.join(getProjectAgentDir(root), "settings.json");
			mockCapabilityWarnings([`[OMP] Failed to parse ${rootSettingsJson}`]);
			const warnSpy = silenceWarnings();

			await init({ cwd: root, inMemory: true });

			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(rootSettingsJson));
		});

		it("surfaces a project file that becomes malformed after startup once across reloads", async () => {
			const warnSpy = silenceWarnings();
			const parseFailures = () => warnSpy.mock.calls.filter(args => String(args[0]).includes("Failed to parse"));
			const settings = await init();
			expect(parseFailures()).toHaveLength(0);

			await Bun.write(projectSettingsJson(), malformedJson);
			await settings.reloadFromDisk();
			expect(cfgSymbolPreset.get(settings)).toBe("unicode");
			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining(`Settings: [OMP] Failed to parse ${projectSettingsJson()}`),
			);

			await settings.reloadFromDisk();
			expect(parseFailures()).toHaveLength(1);
		});
	});
});

describe("composer.predictionTimeoutMs", () => {
	it("refuses a composer.predictionTimeoutMs that would arm an instant or invalid deadline, and takes any value from one second up", async () => {
		using dir = TempDir.createSync("pi-prediction-timeout-");
		const fromConfig = async (yaml: string) => {
			await Bun.write(`${dir.path()}/config.yml`, `composer:\n  predictionTimeoutMs: ${yaml}\n`);
			return cfgComposerPredictionTimeoutMs.get(
				await Settings.loadReadOnly({ agentDir: dir.path(), cwd: dir.path() }),
			);
		};
		// A typo, a negative, too short for a prediction to ever arrive, beyond what AbortSignal.timeout
		// accepts (it throws and kills the process), and a quoted number.
		for (const yaml of ["soon", "-5", "500", "1e16", '"45000"']) {
			await expect(fromConfig(yaml)).rejects.toThrow(/composer\.predictionTimeoutMs/);
		}
		expect(await fromConfig("1200")).toBe(1200);
	});
});
