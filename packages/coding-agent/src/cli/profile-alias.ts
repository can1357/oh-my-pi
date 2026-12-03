import * as os from "node:os";
import * as path from "node:path";
import { normalizeProfileName } from "@oh-my-pi/pi-utils/dirs";
import { quotePosixArgument } from "../utils/shell-quote";

export type ProfileAliasShell = "bash" | "zsh" | "fish" | "powershell" | "pwsh";

export interface ProfileAliasCommand {
	display: string;
	posix: string;
	fish: string;
	powerShell: string;
}

/** Process inputs used to select the installed command or preserve a source invocation. */
export interface ProfileAliasProcessOptions {
	argv?: readonly string[];
	cwd?: string;
	compiled?: boolean;
}

export interface ProfileAliasInstallOptions {
	profile: string;
	aliasName: string;
	shellPath?: string;
	platform?: NodeJS.Platform;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	readFile?: (filePath: string) => Promise<string>;
	command?: ProfileAliasCommand;
	writeFile?: (filePath: string, content: string) => Promise<void>;
}

export interface ProfileAliasInstallResult {
	shell: ProfileAliasShell;
	configPath: string;
	aliasName: string;
	profile: string;
	command: string;
	reloadedWith: string;
}

const DEFAULT_ALIAS_COMMAND: ProfileAliasCommand = { display: "omp", posix: "omp", fish: "omp", powerShell: "omp" };

const ALIAS_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

function quoteForPowerShell(pathValue: string): string {
	return `'${pathValue.replace(/'/g, `''`)}'`;
}

/** Forward slashes for POSIX-shell paths; `path.posix.join` keeps backslashes from segments like a Windows home. */
function toPosix(p: string): string {
	return p.replace(/\\/g, "/");
}

/** Like `path.posix.join`, but keeps a leading `//` (a {@link toPosix}'d UNC root) that it would collapse. */
function posixJoinUnc(...segments: string[]): string {
	const joined = path.posix.join(...segments);
	return segments.some(s => s.startsWith("//") && !s.startsWith("///")) ? `/${joined}` : joined;
}

interface ShellContext {
	homeDir: string;
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
}

/** How one shell family names reserved words, locates its config, defines the alias, and reloads. */
interface ShellSpec {
	reserved: ReadonlySet<string>;
	/** POSIX shells need forward-slash config paths even on Windows; PowerShell uses native `path.join`. */
	configPath(ctx: ShellContext): string;
	body(aliasName: string, profile: string, command: ProfileAliasCommand): string[];
	reload(configPath: string): string;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const POSIX_SHELL = {
	reserved: words("case coproc do done elif else esac fi for function if in select then time until while"),
	body: (aliasName, profile, command) => [
		`${aliasName}() {`,
		`    command ${command.posix} --profile=${profile} "$@"`,
		"}",
	],
	reload: configPath => `. ${quotePosixArgument(configPath)}`,
} satisfies Omit<ShellSpec, "configPath">;

const POWERSHELL = {
	reserved: words(
		"begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using var while workflow",
	),
	body: (aliasName, profile, command) => [
		`function ${aliasName} {`,
		`    & ${command.powerShell} --profile=${profile} @args`,
		"}",
	],
	reload: configPath => `. ${quoteForPowerShell(configPath)}`,
} satisfies Omit<ShellSpec, "configPath">;

const SHELLS: Record<ProfileAliasShell, ShellSpec> = {
	zsh: {
		...POSIX_SHELL,
		configPath: ({ homeDir, env }) => posixJoinUnc(toPosix(env.ZDOTDIR || homeDir), ".zshrc"),
	},
	bash: {
		...POSIX_SHELL,
		configPath: ({ homeDir, platform }) =>
			posixJoinUnc(toPosix(homeDir), platform === "darwin" ? ".bash_profile" : ".bashrc"),
	},
	fish: {
		reserved: words(
			"and begin break builtin case command continue else end exec for function if not or return switch while",
		),
		// fish sources conf.d from $XDG_CONFIG_HOME/fish; a hard-coded ~/.config would go unsourced when relocated.
		configPath: ({ homeDir, env }) =>
			posixJoinUnc(
				env.XDG_CONFIG_HOME ? toPosix(env.XDG_CONFIG_HOME) : posixJoinUnc(toPosix(homeDir), ".config"),
				"fish",
				"conf.d",
				"omp-profiles.fish",
			),
		body: (aliasName, profile, command) => [
			`function ${aliasName} --wraps omp --description 'OMP profile ${profile}'`,
			`    command ${command.fish} --profile=${profile} $argv`,
			"end",
		],
		reload: configPath => `source ${quotePosixArgument(configPath)}`,
	},
	pwsh: {
		...POWERSHELL,
		configPath: ({ homeDir, platform }) =>
			platform === "win32"
				? path.join(homeDir, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1")
				: posixJoinUnc(toPosix(homeDir), ".config", "powershell", "Microsoft.PowerShell_profile.ps1"),
	},
	powershell: {
		...POWERSHELL,
		configPath: ({ homeDir }) =>
			path.join(homeDir, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"),
	},
};

// Keep local: importing the pi-utils root here would eagerly load env before
// cli.ts has applied --profile, regressing profile-specific .env loading.
function isEnoentError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function validateAliasName(aliasName: string, shell: ProfileAliasShell): string {
	const normalized = aliasName.trim();
	if (!ALIAS_NAME_RE.test(normalized)) {
		throw new Error(`Invalid alias "${aliasName}". Alias names must match ${ALIAS_NAME_RE.source}.`);
	}
	const lower = normalized.toLowerCase();
	if (lower === "omp") throw new Error('Invalid alias "omp". Refusing to shadow the base omp command.');
	if (SHELLS[shell].reserved.has(lower)) {
		throw new Error(`Invalid alias "${aliasName}". Refusing to create a ${shell} reserved word.`);
	}
	return normalized;
}

function normalizeShellName(
	shellPath: string | undefined,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): ProfileAliasShell {
	const shell = path
		.basename(shellPath ?? "")
		.toLowerCase()
		.replace(/\.exe$/, "");
	if (Object.hasOwn(SHELLS, shell)) return shell as ProfileAliasShell;
	// Windows rarely exports the launching shell through $SHELL. PowerShell 7 seeds
	// PSModulePath with separator-delimited ".../PowerShell/..." dirs; 5.1 only lists
	// ".../WindowsPowerShell/...". POWERSHELL_DISTRIBUTION_CHANNEL is set by some pwsh builds.
	if (platform === "win32") {
		const modulePath = env.PSModulePath ?? env.PSMODULEPATH ?? env.psmodulepath ?? "";
		return /[\\/]PowerShell[\\/]/i.test(modulePath) || env.POWERSHELL_DISTRIBUTION_CHANNEL ? "pwsh" : "powershell";
	}
	throw new Error(`Unsupported shell${shell ? ` "${shell}"` : ""}. Supported shells: bash, zsh, fish, PowerShell.`);
}

/** Resolve the command a generated profile alias should invoke. */
export function resolveProfileAliasCommandFromProcess({
	argv = process.argv,
	cwd = process.cwd(),
	compiled = process.env.PI_COMPILED === "true",
}: ProfileAliasProcessOptions = {}): ProfileAliasCommand {
	const [runtime, script] = argv;
	if (compiled || !runtime || !script || !/\.[cm]?[jt]s$/.test(script)) return DEFAULT_ALIAS_COMMAND;

	const scriptPath = path.resolve(cwd, script);
	// bash/zsh/fish can't resolve backslash-separated paths, even on Windows (Git Bash, WSL).
	const posixScriptPath = toPosix(scriptPath);
	const posixRuntime = toPosix(runtime);
	const posix = `${quotePosixArgument(posixRuntime)} ${quotePosixArgument(posixScriptPath)}`;
	return {
		display: `${posixRuntime} ${posixScriptPath}`,
		posix,
		fish: posix,
		powerShell: `${quoteForPowerShell(runtime)} ${quoteForPowerShell(scriptPath)}`,
	};
}

function upsertBlock(content: string, aliasName: string, body: string[]): string {
	const start = `# >>> omp profile alias: ${aliasName} >>>`;
	const end = `# <<< omp profile alias: ${aliasName} <<<`;
	const block = [start, ...body, end].join("\n");
	const startIndex = content.indexOf(start);
	if (startIndex === -1) {
		const trimmed = content.replace(/\s*$/, "");
		return `${trimmed}${trimmed ? "\n\n" : ""}${block}\n`;
	}
	const endIndex = content.indexOf(end, startIndex + start.length);
	if (endIndex === -1) {
		throw new Error(
			`Found "${start}" without a matching "${end}" in the shell config. ` +
				`The managed alias block is malformed; remove the stale marker line and rerun --alias.`,
		);
	}
	const prefix = content.slice(0, startIndex).replace(/[\t ]*\n?$/, "");
	const suffix = content.slice(endIndex + end.length).replace(/^\n?/, "");
	return [prefix, block, suffix].filter(Boolean).join("\n\n").replace(/\n*$/, "\n");
}

export async function readProfileAliasConfigFile(
	filePath: string,
	readText: (filePath: string) => Promise<string> = file => Bun.file(file).text(),
): Promise<string> {
	try {
		return await readText(filePath);
	} catch (error) {
		if (isEnoentError(error)) return "";
		throw error;
	}
}

export async function installProfileAlias(options: ProfileAliasInstallOptions): Promise<ProfileAliasInstallResult> {
	const profile = normalizeProfileName(options.profile);
	if (!profile) throw new Error("--alias requires a named --profile value.");
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? os.homedir();
	const env = options.env ?? process.env;
	const shell = normalizeShellName(options.shellPath ?? env.SHELL, platform, env);
	const spec = SHELLS[shell];
	const aliasName = validateAliasName(options.aliasName, shell);
	const configPath = spec.configPath({ homeDir, platform, env });
	const command = options.command ?? DEFAULT_ALIAS_COMMAND;
	const current = await (options.readFile ?? readProfileAliasConfigFile)(configPath);
	const updated = upsertBlock(current, aliasName, spec.body(aliasName, profile, command));
	if (options.writeFile) await options.writeFile(configPath, updated);
	else await Bun.write(configPath, updated);

	return {
		shell,
		configPath,
		aliasName,
		profile,
		command: `${command.display} --profile=${profile}`,
		reloadedWith: spec.reload(configPath),
	};
}
