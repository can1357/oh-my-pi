import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, MAIN_CONFIG_FILENAMES } from "./dirs";
import { getDotenvProjectDir } from "./dotenv-pin";
import { $env, filterChildShellEnv } from "./env";
import { isExecutable } from "./executable";
import { $which, $whichAll } from "./which";

export { isExecutable };
export interface ShellConfig {
	shell: string;
	args: string[];
	env: Record<string, string>;
	prefix: string | undefined;
}

/** Identifies the settings source users should edit when shell resolution fails. */
export interface ShellConfigOptions {
	/** File path or runtime layer that supplied the active shell setting. */
	configSource?: string;
}
/** Auto-resolved shell (no custom path); kept until {@link refreshShellConfigCache}. */
let cachedDefaultShellConfig: ShellConfig | null = null;
/** Config for the most recent custom `shellPath`; never served once the path is cleared. */
let cachedCustomShellConfig: ShellConfig | null = null;
/**
 * The child-shell environment {@link refreshShellConfigCache} last captured. Unset
 * until the first refresh, so spawn environments are built from the live environment.
 */
let capturedChildShellEnv: Record<string, string> | undefined;

/**
 * Build the spawn environment (cached).
 */
function buildSpawnEnv(shell: string): Record<string, string> {
	const noCI = $env.PI_BASH_NO_CI || $env.CLAUDE_BASH_NO_CI;
	return {
		...(capturedChildShellEnv ?? filterChildShellEnv(Bun.env, getDotenvProjectDir())),
		SHELL: shell,
		GIT_EDITOR: "true",
		GPG_TTY: "not a tty",
		OMPCODE: "1",
		CLAUDECODE: "1",
		...(noCI ? {} : { CI: "true" }),
	} as Record<string, string>;
}

/**
 * Get shell args for the resolved shell.
 * cmd.exe takes `/c`; PowerShell (powershell.exe / pwsh) takes
 * `-NoLogo -Command`, with `-NoProfile` when PI_BASH_NO_LOGIN /
 * CLAUDE_BASH_NO_LOGIN is set (profile scripts are PowerShell's login-shell
 * analog); POSIX shells take `-c`, with `-l` unless the same env is set.
 *
 * Exported for tests; `env` overrides the process env gate.
 */
export function getShellArgs(shell: string, env: Record<string, string | undefined> = $env): string[] {
	if (isCmdShell(shell)) return ["/c"];
	const noLogin = env.PI_BASH_NO_LOGIN || env.CLAUDE_BASH_NO_LOGIN;
	if (isPowerShell(shell)) {
		return noLogin ? ["-NoLogo", "-NoProfile", "-Command"] : ["-NoLogo", "-Command"];
	}
	return noLogin ? ["-c"] : ["-l", "-c"];
}

/** Whether the shell is Windows cmd.exe (spawn paths must use `/c`, not `-c`). */
export function isCmdShell(shell: string): boolean {
	const basename = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	return basename === "cmd.exe" || basename === "cmd";
}

/**
 * Whether the shell is Windows PowerShell or PowerShell Core (pwsh). Spawn
 * paths must use `-Command`: passing the POSIX `-l -c` pair makes PowerShell
 * parse `-l` as the command and fail with `The term '-l' is not recognized`.
 */
export function isPowerShell(shell: string): boolean {
	const basename = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	return basename === "powershell.exe" || basename === "powershell" || basename === "pwsh.exe" || basename === "pwsh";
}

export type WindowsPowerShellEdition = "auto" | "7" | "5.1";

function windowsPathValue(env: Record<string, string | undefined>): string | undefined {
	if (env.PATH !== undefined) return env.PATH;
	for (const key of Object.keys(env)) {
		if (key.toLowerCase() === "path") return env[key];
	}
	return undefined;
}

function resolveOnPath(names: string[], env: Record<string, string | undefined>): string | undefined {
	const searchPath = windowsPathValue(env);
	if (searchPath === undefined) return undefined;
	for (const name of names) {
		const resolved = $which(name, { PATH: searchPath });
		if (resolved) return resolved;
	}
	return undefined;
}

function resolvePwshOnPath(env: Record<string, string | undefined>): string | undefined {
	return resolveOnPath(["pwsh", "pwsh.exe"], env);
}

function resolveWindowsPowerShell51(env: Record<string, string | undefined>): string | undefined {
	const powerShellOnPath = resolveOnPath(["powershell", "powershell.exe"], env);
	if (powerShellOnPath) return powerShellOnPath;
	const systemRoot = env.SystemRoot || env.windir || "C:\\Windows";
	const canonical = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return fs.existsSync(canonical) ? canonical : undefined;
}

export function resolveWindowsPowerShell(
	edition: WindowsPowerShellEdition = "auto",
	env: Record<string, string | undefined> = Bun.env,
): string | undefined {
	if (edition === "7") return resolvePwshOnPath(env);
	if (edition === "5.1") return resolveWindowsPowerShell51(env);
	return resolvePwshOnPath(env) ?? resolveWindowsPowerShell51(env);
}

const POSIX_SHELL_PATTERN = /(?:^|[\\/])(?:sh|bash|dash|ash|ksh|zsh)(?:\.exe)?$/i;

/** Whether the executable is a known shell whose command language uses POSIX quoting. */
export function isPosixShell(shell: string): boolean {
	return POSIX_SHELL_PATTERN.test(shell);
}

/**
 * Get shell prefix for wrapping commands (profilers, strace, etc.).
 */
function getShellPrefix(): string | undefined {
	return $env.PI_SHELL_PREFIX || $env.CLAUDE_CODE_SHELL_PREFIX;
}

/**
 * Build full shell config from a shell path.
 */
function buildConfig(shell: string): ShellConfig {
	return {
		shell,
		args: getShellArgs(shell),
		env: buildSpawnEnv(shell),
		prefix: getShellPrefix(),
	};
}

/**
 * Resolve a basic shell (bash or sh) as fallback.
 */
export function resolveBasicShell(): string | undefined {
	for (const name of ["bash", "bash.exe", "sh", "sh.exe"]) {
		const resolved = $which(name);
		if (resolved) return resolved;
	}

	if (process.platform !== "win32") {
		const searchPaths = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
		const candidates = ["bash", "sh"];

		for (const name of candidates) {
			for (const dir of searchPaths) {
				const fullPath = path.join(dir, name);
				if (fs.existsSync(fullPath)) return fullPath;
			}
		}
	}

	return undefined;
}

/**
 * Resolve the external shell to advertise on Windows.
 *
 * A host bash is OPTIONAL: bash tool commands always execute in the embedded
 * bash engine. The resolved binary only serves the spawn-a-shell paths
 * (interactive PTY sessions, ACP client terminals, SHELL env), so this
 * prefers a real Git Bash when one exists and otherwise falls back to
 * cmd.exe — it never fails.
 *
 * Search order:
 * 1. Git for Windows install roots (machine + per-user installers)
 * 2. scoop installs — scoop's git manifest sets GIT_INSTALL_ROOT and shims
 *    sh.exe/git.exe but never bash.exe, so PATH lookup alone misses it
 * 3. bash.exe on PATH (Cygwin, MSYS2, ...), skipping the WSL launcher
 * 4. sh.exe on PATH (Git for Windows' sh.exe is bash; prefer a sibling
 *    bash.exe when present)
 * 5. cmd.exe from ComSpec
 *
 * Exported for tests; `env` overrides Bun.env-based discovery.
 */
export function resolveWindowsShell(env: Record<string, string | undefined> = Bun.env): string {
	const gitRoots = [
		env.ProgramFiles && path.join(env.ProgramFiles, "Git"),
		env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "Git"),
		env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Git"),
		env.GIT_INSTALL_ROOT,
		env.SCOOP && path.join(env.SCOOP, "apps", "git", "current"),
		env.USERPROFILE && path.join(env.USERPROFILE, "scoop", "apps", "git", "current"),
	];
	for (const root of gitRoots) {
		if (!root) continue;
		const candidate = path.join(root, "bin", "bash.exe");
		if (fs.existsSync(candidate)) return candidate;
	}

	// `System32\bash.exe` (and its WindowsApps alias) launches WSL: a Linux shell that cannot run
	// Windows paths or programs as given.
	const systemRoot = `${(env.SystemRoot || env.windir || "C:\\Windows").toLowerCase()}\\`;
	const bashOnPath = $whichAll("bash.exe").find(candidate => {
		const lower = candidate.toLowerCase();
		return !lower.startsWith(systemRoot) && !lower.includes("\\microsoft\\windowsapps\\");
	});
	if (bashOnPath) return bashOnPath;

	const shOnPath = $which("sh.exe");
	if (shOnPath) {
		const siblingBash = path.join(path.dirname(shOnPath), "bash.exe");
		return fs.existsSync(siblingBash) ? siblingBash : shOnPath;
	}

	return env.ComSpec || env.COMSPEC || "C:\\Windows\\System32\\cmd.exe";
}

/**
 * Get shell configuration based on platform.
 * Resolution order:
 * 1. User-specified shellPath from the active settings source
 * 2. On Windows: Git Bash / bash / sh discovery, then cmd.exe (see
 *    {@link resolveWindowsShell}) — never fails
 * 3. On Unix: $SHELL if bash/zsh, then fallback paths
 * 4. Fallback: sh
 *
 * Custom and auto-resolved configs are cached separately, so clearing
 * `shellPath` mid-process immediately falls back to the platform default.
 */
export function getShellConfig(customShellPath?: string, options: ShellConfigOptions = {}): ShellConfig {
	const configSource = options.configSource ?? path.join(getAgentDir(), MAIN_CONFIG_FILENAMES[0]);
	// 1. Check user-specified shell path. Validated even on the cached path so a
	// broken shellPath surfaces its guidance error instead of being masked by an
	// earlier successful resolution in the same process.
	if (customShellPath) {
		if (!fs.existsSync(customShellPath)) {
			throw new Error(`Custom shell path not found: ${customShellPath}\nPlease update shellPath in ${configSource}`);
		}
		if (cachedCustomShellConfig?.shell !== customShellPath) {
			cachedCustomShellConfig = buildConfig(customShellPath);
		}
		return cachedCustomShellConfig;
	}
	cachedDefaultShellConfig ??= buildConfig(resolveDefaultShell());
	return cachedDefaultShellConfig;
}

/**
 * Capture the current process environment for child shells and drop both cached
 * shell configs, so the next {@link getShellConfig} builds the spawn environment
 * from that capture. Call right after code that changed `process.env` in a way
 * child shells must see, such as extension session lifecycle handlers exporting
 * session-scoped variables; later writes reach child shells only at the next call.
 */
export function refreshShellConfigCache(): void {
	capturedChildShellEnv = filterChildShellEnv(Bun.env, getDotenvProjectDir());
	cachedDefaultShellConfig = null;
	cachedCustomShellConfig = null;
}

/**
 * Test-only: forget the capture and both cached shell configs, so the next
 * {@link getShellConfig} builds from the live environment again. Production code
 * MUST NOT call this; the capture's lifecycle is owned by {@link refreshShellConfigCache}.
 */
export function __resetShellConfigCacheForTests(): void {
	capturedChildShellEnv = undefined;
	cachedDefaultShellConfig = null;
	cachedCustomShellConfig = null;
}

/** Platform shell discovery used when no custom `shellPath` is configured. */
function resolveDefaultShell(): string {
	if (process.platform === "win32") {
		return resolveWindowsShell();
	}

	// Unix: prefer user's shell from $SHELL if it's bash/zsh and executable
	const userShell = Bun.env.SHELL;
	const isValidShell = userShell && (userShell.includes("bash") || userShell.includes("zsh"));
	if (isValidShell && isExecutable(userShell)) {
		return userShell;
	}

	// 4. Fallback: use basic shell
	return resolveBasicShell() ?? "sh";
}
