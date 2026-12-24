/**
 * Setup CLI command handler.
 *
 * Handles `omp setup` for onboarding and `omp setup <component>` for optional dependencies.
 */
import * as path from "node:path";
import { getProjectDir, getPythonEnvDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { formatKeyHint } from "../ui/keys/hints";
import { Settings } from "../config/settings";
import { ModelRegistry } from "../config/model-registry";
import { resolveConfiguredModelPatterns, resolveModelRoleValue, resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { checkPythonKernelAvailability } from "../eval/py/kernel";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import { downloadSttModel, isSttModelCached } from "../stt/downloader";
import { STT_MODEL_OPTIONS } from "../stt/models";
import { downloadTtsModel, isTtsModelCached, TTS_LOCAL_MODELS } from "../tts";
import { selectStandaloneItem, type StandaloneItem } from "../ui/apps/standalone-picker";

import { cfgPythonInterpreter } from "../eval/settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

export type SetupComponent = "python" | "speech";

export interface SetupCommandArgs {
	component: SetupComponent;
	flags: {
		json?: boolean;
		check?: boolean;
	};
}

const MANAGED_PYTHON_ENV = getPythonEnvDir();

export interface PythonCheckResult {
	available: boolean;
	pythonPath?: string;
	usingManagedEnv?: boolean;
	managedEnvPath?: string;
}

function managedPythonPath(): string {
	return process.platform === "win32"
		? path.join(MANAGED_PYTHON_ENV, "Scripts", "python.exe")
		: path.join(MANAGED_PYTHON_ENV, "bin", "python");
}

/**
 * Check Python environment and kernel dependencies.
 */
export async function checkPythonSetup(cwd: string, interpreter?: string): Promise<PythonCheckResult> {
	const availability = await checkPythonKernelAvailability(cwd, interpreter, { forceProbe: true });
	return {
		available: availability.ok,
		pythonPath: availability.pythonPath,
		usingManagedEnv: availability.pythonPath === managedPythonPath(),
		managedEnvPath: MANAGED_PYTHON_ENV,
	};
}

/**
 * Install Python packages using uv (preferred) or pip.
 */
// Python installation helper removed: the subprocess runner has no Python
// package dependencies beyond a working interpreter. `omp setup python --check`
// remains as a probe; users install optional libs (pandas, matplotlib, ...)
// directly via pip or the in-process `%pip` magic.

/**
 * Run the setup command.
 */
export async function runSetupCommand(cmd: SetupCommandArgs): Promise<void> {
	switch (cmd.component) {
		case "python":
			await handlePythonSetup(cmd.flags);
			break;
		case "speech":
			await handleSpeechSetup(cmd.flags);
			break;
	}
}

async function handlePythonSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const cwd = getProjectDir();
	const projectSettings = await Settings.init({ cwd });
	const interpreter = cfgPythonInterpreter.get(projectSettings)?.trim() || undefined;
	const check = await checkPythonSetup(cwd, interpreter);

	if (flags.json) {
		console.log(JSON.stringify(check, null, 2));
		if (!check.available) process.exit(1);
		return;
	}

	if (!check.pythonPath) {
		console.error(chalk.red(`${currentTheme().symbols.symbol("status.error")} Python not found`));
		console.error(chalk.dim("Install Python 3.8+ or set python.interpreter to its executable path"));
		process.exit(1);
	}

	console.log(chalk.dim(`Python: ${check.pythonPath}`));
	if (check.usingManagedEnv) {
		console.log(chalk.dim(`Using managed environment: ${check.managedEnvPath}`));
	}

	if (check.available) {
		console.log(chalk.green(`\n${currentTheme().symbols.symbol("status.success")} Python execution is ready`));
		return;
	}

	console.error(chalk.red(`\n${currentTheme().symbols.symbol("status.error")} Python interpreter reported failure`));
	process.exit(1);
}

/**
 * One installable speech dependency. `isReady`/`status` are read-only probes;
 * `pick` (optional) lets an interactive user choose + persist a model; `ensure`
 * performs the download, streaming a normalized progress event.
 */
interface SpeechComponent {
	name: string;
	isReady(): Promise<boolean>;
	status(): Promise<string>;
	pick?(): Promise<boolean>;
	ensure(onProgress: (progress: { stage: string; percent?: number }) => void): Promise<void>;
}

type SpeechRole = "speech" | "dictation";

/** The local models of `role`: its attempt order, built-in fallbacks included, then the rest of its own list. */
function localCandidateIds(role: SpeechRole, settings: Settings, registry: ModelRegistry): string[] {
	const pool = roleCandidatePool(role, settings, registry);
	const chain = resolveRoleChain(role, settings, pool).map(candidate => candidate.model);
	// A list of models resolves to its first usable entry only.
	const listed = resolveConfiguredModelPatterns(settings.getModelRole(role), settings).map(
		pattern => resolveModelRoleValue(pattern, pool, { settings }).model,
	);
	return [...chain, ...listed].flatMap(model => (model?.provider === "local" ? [model.id] : []));
}

function resolveLocalSpeechModelId(role: SpeechRole, settings: Settings, registry: ModelRegistry): string {
	const id = localCandidateIds(role, settings, registry)[0];
	if (!id) throw new Error(`No local model is available for the ${role} role.`);
	return id;
}

/**
 * The `role` model that stays first when the user picks local model `id`: a configured model that is
 * not local, with `id` already among the models after it. Undefined when `id` becomes the role's model.
 */
function primaryKeptFor(id: string, role: SpeechRole, settings: Settings, registry: ModelRegistry): string | undefined {
	// Its first choice decides: without credentials for a cloud model, a list resolves to a later entry.
	const primary = resolveConfiguredModelPatterns(settings.getModelRole(role), settings)[0];
	if (!primary) return undefined;
	const model = resolveModelRoleValue(primary, roleCandidatePool(role, settings, registry), { settings }).model;
	if (model ? model.provider === "local" : primary.startsWith("local/")) return undefined;
	return localCandidateIds(role, settings, registry).includes(id) ? primary : undefined;
}

function buildSpeechComponents(settings: Settings, registry: ModelRegistry): SpeechComponent[] {
	const localRoleModelIds = (role: SpeechRole) =>
		new Set(
			roleCandidatePool(role, settings, registry)
				.filter(model => model.provider === "local")
				.map(model => model.id),
		);
	const sttOptions = STT_MODEL_OPTIONS.filter(option => localRoleModelIds("dictation").has(option.value));
	const ttsOptions = TTS_LOCAL_MODELS.filter(model => localRoleModelIds("speech").has(model.key)).map(
		({ key, label, description }) => ({ value: key, label, description }),
	);
	/** Models picked in this run; one that stays a fallback need not be the role's first local model. */
	const picked: Partial<Record<SpeechRole, string>> = {};
	const target = (role: SpeechRole): string => picked[role] ?? resolveLocalSpeechModelId(role, settings, registry);
	const pick = async (role: SpeechRole, title: string, options: readonly StandaloneItem[]): Promise<boolean> => {
		const chosen = await selectStandaloneItem(title, options, { currentValue: target(role), noun: "models" });
		if (chosen === null) return false;
		picked[role] = chosen;
		const kept = primaryKeptFor(chosen, role, settings, registry);
		if (kept) {
			console.log(chalk.dim(`${kept} stays the ${role} model; local/${chosen} comes after it`));
			return true;
		}
		settings.setModelRole(role, `local/${chosen}`);
		await settings.flush();
		return true;
	};

	return [
		{
			name: "Speech-to-Text model",
			isReady: () => isSttModelCached(target("dictation")),
			status: async () => {
				const key = target("dictation");
				return (await isSttModelCached(key)) ? key : `${key} — not downloaded`;
			},
			pick: () => pick("dictation", "Speech-to-Text model", sttOptions),
			ensure: onProgress =>
				downloadSttModel(target("dictation"), progress =>
					onProgress({ stage: `Downloading ${progress.label} model`, percent: progress.percent }),
				),
		},
		{
			name: "Text-to-Speech model",
			isReady: () => isTtsModelCached(target("speech")),
			status: async () => {
				const key = target("speech");
				return (await isTtsModelCached(key)) ? key : `${key} — not downloaded`;
			},
			pick: () => pick("speech", "Text-to-Speech model", ttsOptions),
			ensure: async onProgress => {
				const ok = await downloadTtsModel(target("speech"), progress =>
					onProgress({ stage: progress.stage, percent: progress.percent }),
				);
				if (!ok) throw new Error("Failed to download the local text-to-speech model.");
			},
		},
	];
}

/**
 * Unified `omp setup speech` flow. Drives every {@link SpeechComponent} through
 * one path: report (`--json`/`--check`) or install (interactive pick + ensure
 * with single-line progress; non-TTY skips pickers and installs configured
 * values).
 */
async function handleSpeechSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const settings = await Settings.init({ cwd: getProjectDir() });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const registry = new ModelRegistry(authStorage, undefined, { settings });
	const components = buildSpeechComponents(settings, registry);

	if (flags.json) {
		const report: Record<string, { ready: boolean; status: string }> = {};
		let allReady = true;
		for (const component of components) {
			const ready = await component.isReady();
			if (!ready) allReady = false;
			report[component.name] = { ready, status: await component.status() };
		}
		console.log(JSON.stringify(report, null, 2));
		if (!allReady) process.exit(1);
		return;
	}

	if (flags.check) {
		console.log(chalk.bold("Speech dependencies:"));
		let allReady = true;
		for (const component of components) {
			const ready = await component.isReady();
			if (!ready) allReady = false;
			const mark = ready ? chalk.green("[ok]") : chalk.yellow("[missing]");
			console.log(`  ${mark} ${component.name}: ${await component.status()}`);
		}
		if (!allReady) process.exit(1);
		return;
	}

	const interactive = Boolean(process.stdout.isTTY);
	let skipped = false;
	for (const component of components) {
		// Leaving the picker without a choice is not a request to download.
		if (interactive && component.pick && !(await component.pick())) {
			skipped = true;
			console.log(chalk.dim(`${component.name} skipped`));
			continue;
		}
		if (await component.isReady()) {
			console.log(chalk.green(`${currentTheme().symbols.symbol("status.success")} ${component.name} ready`));
			continue;
		}
		console.log(chalk.dim(`Preparing ${component.name}...`));
		try {
			await component.ensure(progress => {
				const percent = typeof progress.percent === "number" ? ` (${progress.percent}%)` : "";
				process.stdout.write(`\r${chalk.dim(`${progress.stage}${percent}`)}\x1b[K`);
			});
			process.stdout.write("\n");
		} catch (err) {
			process.stdout.write("\n");
			const msg = err instanceof Error ? err.message : `Failed to set up ${component.name}`;
			console.error(chalk.red(`${currentTheme().symbols.symbol("status.error")} ${msg}`));
			process.exit(1);
		}
	}

	if (skipped) return;
	console.log(chalk.green(`\n${currentTheme().symbols.symbol("status.success")} Speech is ready`));
	console.log(
		chalk.dim(
			`Enable speech-to-text via stt.enabled, then hold ${formatKeyHint("space")} by default to talk (remap or disable it with app.stt.pushToTalk, or bind app.stt.toggle separately); enable the speech-generation tool via speechgen.enabled; speak replies aloud via speech.enabled.`,
		),
	);
}
