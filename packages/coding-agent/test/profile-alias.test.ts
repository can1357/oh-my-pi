import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	installProfileAlias,
	type ProfileAliasInstallOptions,
	readProfileAliasConfigFile,
	resolveProfileAliasCommandFromProcess,
} from "../src/cli/profile-alias";

/** Install the `omp-work` alias for profile `work` against an in-memory filesystem. */
async function install(options: Partial<ProfileAliasInstallOptions>, initial: Record<string, string> = {}) {
	const files = new Map(Object.entries(initial));
	const result = await installProfileAlias({
		profile: "work",
		aliasName: "omp-work",
		homeDir: "/home/me",
		env: {},
		readFile: async filePath => files.get(filePath) ?? "",
		writeFile: async (filePath, content) => {
			files.set(filePath, content);
		},
		...options,
	});
	return { result, files, content: files.get(result.configPath) ?? "" };
}

const WIN_HOME = "C:\\Users\\me";
const pwshProfile = path.join(WIN_HOME, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1");
const windowsPowerShellProfile = path.join(
	WIN_HOME,
	"Documents",
	"WindowsPowerShell",
	"Microsoft.PowerShell_profile.ps1",
);

describe("profile alias installer", () => {
	it.each([
		{
			label: "a bash function that forwards subcommands through omp",
			options: { shellPath: "/bin/bash", platform: "linux" },
			configPath: "/home/me/.bashrc",
			lines: ["omp-work() {", 'command omp --profile=work "$@"'],
		},
		{
			label: "a zsh alias under ZDOTDIR",
			options: { shellPath: "/bin/zsh", platform: "darwin", env: { ZDOTDIR: "/home/me/.config/zsh" } },
			configPath: "/home/me/.config/zsh/.zshrc",
			lines: ["omp-work() {"],
		},
		{
			label: "a fish function that forwards argv",
			options: { shellPath: "/opt/homebrew/bin/fish", platform: "darwin" },
			configPath: "/home/me/.config/fish/conf.d/omp-profiles.fish",
			lines: ["function omp-work --wraps omp", "command omp --profile=work $argv"],
		},
		{
			label: "a fish function under XDG_CONFIG_HOME",
			options: {
				shellPath: "/usr/bin/fish",
				platform: "linux",
				env: { XDG_CONFIG_HOME: "/home/me/.dotfiles/config" },
			},
			configPath: "/home/me/.dotfiles/config/fish/conf.d/omp-profiles.fish",
			lines: ["function omp-work --wraps omp"],
		},
		// PowerShell aliases cannot carry arguments.
		{
			label: "a PowerShell function",
			options: { shellPath: "pwsh.exe", platform: "win32", homeDir: WIN_HOME },
			configPath: pwshProfile,
			lines: ["function omp-work", "& omp --profile=work @args"],
		},
	] as Array<{ label: string; options: Partial<ProfileAliasInstallOptions>; configPath: string; lines: string[] }>)(
		"writes $label",
		async ({ options, configPath, lines }) => {
			const { result, content } = await install(options);
			expect(result.configPath).toBe(configPath);
			for (const line of lines) expect(content).toContain(line);
		},
	);

	it("reports the forwarded command and can target the current source invocation", async () => {
		expect((await install({ shellPath: "/bin/bash", platform: "linux" })).result.command).toBe("omp --profile=work");

		const script = "/repo/packages/coding-agent/src/cli.ts";
		const { result, content } = await install({
			shellPath: "/bin/zsh",
			platform: "darwin",
			command: {
				display: `bun ${script}`,
				posix: `bun '${script}'`,
				fish: `bun ${script}`,
				powerShell: `bun '${script}'`,
			},
		});
		expect(result.command).toBe(`bun ${script} --profile=work`);
		expect(content).toContain(`command bun '${script}' --profile=work "$@"`);
	});

	it.each([
		{
			label: "detects pwsh from PSModulePath",
			env: {
				PSModulePath: `${WIN_HOME}\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\7\\Modules;${WIN_HOME}\\Documents\\WindowsPowerShell\\Modules`,
			},
			shell: "pwsh",
			configPath: pwshProfile,
		},
		{
			label: "selects Windows PowerShell when only WindowsPowerShell modules are present",
			env: {
				PSModulePath: `${WIN_HOME}\\Documents\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules`,
			},
			shell: "powershell",
			configPath: windowsPowerShellProfile,
		},
		{
			label: "treats POWERSHELL_DISTRIBUTION_CHANNEL as a pwsh hint",
			env: { POWERSHELL_DISTRIBUTION_CHANNEL: "MSI:Windows 10 Pro" },
			shell: "pwsh",
			configPath: pwshProfile,
		},
	])("$label when SHELL is unset on Windows", async ({ env, shell, configPath }) => {
		const { result, content } = await install({ platform: "win32", homeDir: WIN_HOME, env });
		expect(result.shell).toBe(shell);
		expect(result.configPath).toBe(configPath);
		expect(content).toContain("& omp --profile=work @args");
	});

	it.each([
		// posix.join keeps backslashes, which bash/zsh/fish cannot resolve.
		{ shellPath: "/bin/bash", homeDir: WIN_HOME, env: {}, configPath: "C:/Users/me/.bashrc", reload: "." },
		{
			shellPath: "/bin/zsh",
			homeDir: WIN_HOME,
			env: { ZDOTDIR: "D:\\zdotdir" },
			configPath: "D:/zdotdir/.zshrc",
			reload: ".",
		},
		{
			shellPath: "/bin/fish",
			homeDir: WIN_HOME,
			env: { XDG_CONFIG_HOME: "D:\\xdg" },
			configPath: "D:/xdg/fish/conf.d/omp-profiles.fish",
			reload: "source",
		},
		// A UNC root must not collapse to /server/share/me.
		{
			shellPath: "/bin/bash",
			homeDir: "\\\\server\\share\\me",
			env: {},
			configPath: "//server/share/me/.bashrc",
			reload: ".",
		},
	])("normalizes Windows backslashes to $configPath for POSIX shells", async ({ configPath, reload, ...options }) => {
		const { result } = await install({ platform: "win32", ...options });
		expect(result.configPath).toBe(configPath);
		expect(result.reloadedWith).toBe(`${reload} '${configPath}'`);
	});

	it("replaces a previous block for the same alias", async () => {
		const previous = [
			"before",
			"# >>> omp profile alias: omp-work >>>",
			"alias omp-work='command omp --profile=old'",
			"# <<< omp profile alias: omp-work <<<",
			"after",
		].join("\n");
		const { content } = await install({ shellPath: "/bin/zsh", platform: "darwin" }, { "/home/me/.zshrc": previous });
		expect(content).toContain("before");
		expect(content).toContain("after");
		expect(content).toContain('command omp --profile=work "$@"');
		expect(content).not.toContain("--profile=old");
	});

	it("refuses to rewrite a malformed managed block missing its end marker", async () => {
		// An unmatched start marker (interrupted or hand-edited install) would let the next
		// install splice from the stale start through a new end, deleting user config.
		const original = ["# >>> omp profile alias: omp-work >>>", "omp-work() {", "export SECRET=keepme"].join("\n");
		let wrote = false;
		await expect(
			installProfileAlias({
				profile: "work",
				aliasName: "omp-work",
				shellPath: "/bin/zsh",
				platform: "darwin",
				homeDir: "/home/me",
				env: {},
				readFile: async () => original,
				writeFile: async () => {
					wrote = true;
				},
			}),
		).rejects.toThrow(/without a matching/);
		expect(wrote).toBe(false);
	});

	it.each([
		{ options: { aliasName: "omp", shellPath: "/bin/bash" }, error: "Refusing to shadow" },
		{ options: { aliasName: "OMP", shellPath: "/bin/bash" }, error: "Refusing to shadow" },
		{ options: { aliasName: "if", shellPath: "/bin/bash", platform: "linux" }, error: "reserved word" },
		{ options: { aliasName: "end", shellPath: "/opt/homebrew/bin/fish", platform: "linux" }, error: "reserved word" },
		{ options: { aliasName: "foreach", shellPath: "pwsh.exe", platform: "win32" }, error: "reserved word" },
		// POSIX sh does not read bash config files.
		{ options: { shellPath: "/bin/sh", platform: "linux" }, error: 'Unsupported shell "sh"' },
		{
			options: { profile: "work'; touch /tmp/pwn; #", shellPath: "/bin/bash", platform: "linux" },
			error: "Invalid OMP profile",
		},
	] as Array<{ options: Partial<ProfileAliasInstallOptions>; error: string }>)(
		"rejects $options before writing",
		async ({ options, error }) => {
			const files = new Map<string, string>();
			await expect(
				installProfileAlias({
					profile: "work",
					aliasName: "omp-work",
					homeDir: "/home/me",
					writeFile: async (filePath, content) => {
						files.set(filePath, content);
					},
					...options,
				}),
			).rejects.toThrow(error);
			expect(files.size).toBe(0);
		},
	);

	it("treats missing shell config as empty but preserves other read failures", async () => {
		const failWith = (code: string) => async () => {
			throw Object.assign(new Error(code), { code });
		};
		await expect(readProfileAliasConfigFile("/home/me/.bashrc", failWith("ENOENT"))).resolves.toBe("");
		await expect(readProfileAliasConfigFile("/home/me/.bashrc", failWith("EACCES"))).rejects.toThrow("EACCES");
	});
});

describe("resolveProfileAliasCommandFromProcess", () => {
	// path.resolve adds a drive letter on Windows; POSIX shell fields use forward slashes.
	const scriptPath = path.resolve("/repo/packages/coding-agent", "src/cli.ts");
	const posixScript = scriptPath.replace(/\\/g, "/");

	it.each([
		{ runtime: "/bin/bun", posixRuntime: "/bin/bun" },
		// A native Windows argv[0]: POSIX fields get forward slashes, PowerShell keeps the native path.
		{ runtime: "C:\\Users\\me\\.bun\\bin\\bun.exe", posixRuntime: "C:/Users/me/.bun/bin/bun.exe" },
	])("resolves a source invocation by $runtime without forcing the checkout as cwd", ({ runtime, posixRuntime }) => {
		expect(
			resolveProfileAliasCommandFromProcess({ argv: [runtime, "src/cli.ts"], cwd: "/repo/packages/coding-agent" }),
		).toEqual({
			display: `${posixRuntime} ${posixScript}`,
			posix: `'${posixRuntime}' '${posixScript}'`,
			fish: `'${posixRuntime}' '${posixScript}'`,
			powerShell: `'${runtime}' '${scriptPath}'`,
		});
	});

	it("uses the installed command for a compiled standalone invocation", () => {
		expect(
			resolveProfileAliasCommandFromProcess({
				argv: ["bun", "/$bunfs/root/packages/coding-agent/src/cli.js"],
				compiled: true,
			}),
		).toEqual({ display: "omp", posix: "omp", fish: "omp", powerShell: "omp" });
	});
});
