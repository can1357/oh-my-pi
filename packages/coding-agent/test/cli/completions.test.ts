import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { buildSpec, type CompletionSpec, generateCompletion } from "@oh-my-pi/pi-coding-agent/cli/completion-gen";
import { generateLiveCompletion } from "@oh-my-pi/pi-coding-agent/commands/completions";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import type { CliConfig, CommandCtor } from "@oh-my-pi/pi-utils/cli";

type Flag = CompletionSpec["root"]["flags"][number];
const flag = (name: string, description: string, value: Flag["value"], extra: Partial<Flag> = {}): Flag => ({
	name,
	description,
	value,
	repeatable: false,
	...extra,
});

// A compact spec exercising every value-source kind and an aliased subcommand; the generators are
// pure functions of it, so this pins the bytes each shell parses without booting the CLI.
const spec: CompletionSpec = {
	bin: "omp",
	root: {
		flags: [
			flag("model", "Model to use", { kind: "models", multiple: false }),
			flag("models", "Model list", { kind: "models", multiple: true }),
			flag("thinking", "Effort", { kind: "enum", values: ["low", "high"] }),
			flag("tools", "Tools", { kind: "list", values: ["read", "bash"] }),
			flag("resume", "Resume", { kind: "sessions" }, { char: "r" }),
			flag("print", "Print", { kind: "flag" }, { char: "p" }),
			flag("extension", "Ext", { kind: "file" }, { char: "e", repeatable: true }),
			flag("trusted-extension", "Trusted", { kind: "file", absolute: true }, { repeatable: true }),
			flag("session-dir", "Dir", { kind: "dir" }),
		],
		args: [],
	},
	commands: [
		{ name: "commit", aliases: [], description: "Commit", flags: [flag("push", "Push", { kind: "flag" })], args: [] },
		{
			name: "worktree",
			aliases: ["wt"],
			description: "Worktrees",
			flags: [],
			args: [{ name: "action", description: "Action", value: { kind: "enum", values: ["list", "clear"] } }],
		},
	],
};

describe("generateCompletion", () => {
	it.each([
		[
			"bash",
			[
				"complete -F _omp omp",
				// An alias dispatches to the canonical handler.
				"worktree|wt)",
				'--thinking)\n\t\t\tCOMPREPLY=( $(compgen -W "low high"',
				'--model)\n\t\t\tCOMPREPLY=( $(compgen -W "$(command omp __complete models -- "$cur"',
				"--resume|-r)",
				"command omp __complete sessions",
				// Static comma lists and multi-value models go through the comma-aware helper.
				'--tools)\n\t\t\t_omp_comma "read bash"',
				"--models)\n\t\t\t_omp_comma",
				"_omp_cmd_worktree()",
				'compgen -W "list clear"',
				"_omp_cmd_commit()",
				'compgen -W "--push"',
			],
		],
		[
			"zsh",
			[
				'if [ "$funcstack[1]" = "_omp" ]; then',
				"compdef _omp omp",
				"'--model[Model to use]:model:_omp_call models'",
				"'--models[Model list]:models:_omp_models_list'",
				"'--thinking[Effort]:value:(low high)'",
				"'--tools[Tools]:value:_omp_tools'",
				"'(-r --resume)'{-r,--resume}'[Resume]:session:_omp_call sessions'",
				"'--session-dir[Dir]:dir:_files -/'",
				// A repeatable short+long flag uses the `*{...}` form.
				"'*'{-e,--extension}'[Ext]:file:_files'",
				"_omp_tools() { _values -s , 'tools' read bash }",
				"worktree|wt) _omp_cmd_worktree ;;",
				"':action:(list clear)'",
			],
		],
		[
			"fish",
			[
				"function __fish_omp_no_subcommand",
				"if contains -- $i commit worktree wt",
				"-a 'commit' -d 'Commit'",
				"-a 'wt' -d 'Worktrees'",
				"-l model -d 'Model to use' -x -a '(command omp __complete models -- (commandline -ct))'",
				"-l thinking -d 'Effort' -x -a 'low high'",
				"-l tools -d 'Tools' -x -a 'read bash'",
				"-s r -l resume -d 'Resume' -x -a '(command omp __complete sessions",
				"-s p -l print -d 'Print'",
				"-n '__fish_seen_subcommand_from worktree wt' -a 'list clear'",
			],
		],
	] as const)("renders %s value sources, subcommands, and aliases", (shell, fragments) => {
		const out = generateCompletion(shell, spec);
		for (const fragment of fragments) expect(out).toContain(fragment);
	});

	it("emits shell-specific structure that substring checks cannot express", () => {
		// bash offers subcommand names and root flags at the top level.
		expect(generateCompletion("bash", spec)).toMatch(/compgen -W "commit worktree wt [^"]*--model/);
		expect(generateCompletion("zsh", spec).startsWith("#compdef omp")).toBe(true);
		// A bare boolean fish flag takes no value.
		expect(generateCompletion("fish", spec)).not.toContain("-l print -d 'Print' -x");
	});
});

const hasBash = process.platform !== "win32" && $which("bash") !== null;

describe.skipIf(!hasBash)("Bash path completion", () => {
	const completion = generateCompletion("bash", {
		...spec,
		commands: [
			{
				name: "read",
				aliases: [],
				description: "Read a file",
				flags: [],
				args: [{ name: "path", description: "Path", value: { kind: "file" } }],
			},
		],
	});

	it.each([
		["--session-dir", "Work", "Work Space"],
		["--extension", "Note", "Note Draft.ts"],
		["read", "Note", "Note Draft.ts"],
	])("preserves spaces in a path candidate for %s", async (arg, prefix, expected) => {
		await using dir = await TempDir.create("omp-bash-completion-");
		await fs.promises.mkdir(dir.join("Work Space"));
		await Bun.write(dir.join("Note Draft.ts"), "");
		// Drive the dispatcher with Bash's completion variables; compopt only works on a real Tab.
		const script = `${completion}
compopt() { :; }
COMP_WORDS=(omp "$@")
COMP_CWORD=2
_omp
printf '%s\\n' "\${COMPREPLY[@]}"
`;
		const result = Bun.spawnSync(["bash", "--noprofile", "--norc", "-c", script, "bash", arg, prefix], {
			cwd: dir.path(),
			env: { ...process.env, BASH_ENV: "" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(result.stdout.toString()).toBe(`${expected}\n`);
	});

	it("limits absolute file flags to absolute and tilde-home path candidates", async () => {
		await using dir = await TempDir.create("omp-bash-absolute-completion-");
		const absolute = dir.join("absolute.ts");
		await Bun.write(absolute, "");
		await Bun.write(dir.join("relative.ts"), "");
		await Bun.write(dir.join("~rel.ts"), "");
		const script = `${completion}
compopt() { :; }
COMP_WORDS=(omp --trusted-extension "$1")
COMP_CWORD=2
_omp
for candidate in "\${COMPREPLY[@]}"; do printf '%s\\n' "$candidate"; done
`;
		// Interactive mode initializes readline's tilde expansion inside `compgen -f`.
		const complete = (prefix: string) =>
			Bun.spawnSync(["bash", "--noprofile", "--norc", "-i", "-c", script, "bash", prefix], {
				cwd: dir.path(),
				env: { ...process.env, BASH_ENV: "", HOME: dir.path(), HISTFILE: "" },
			});

		const absoluteResult = complete(`${dir.path()}/absolute`);
		expect(absoluteResult.exitCode, absoluteResult.stderr.toString()).toBe(0);
		expect(absoluteResult.stdout.toString()).toBe(`${absolute}\n`);
		const homeResult = complete("~/absolute");
		expect(homeResult.exitCode, homeResult.stderr.toString()).toBe(0);
		expect(homeResult.stdout.toString()).toBe("~/absolute.ts\n");
		const relativeResult = complete("relative");
		expect(relativeResult.exitCode, relativeResult.stderr.toString()).toBe(0);
		expect(relativeResult.stdout.toString()).toBe("");
		const literalTildeResult = complete("~rel");
		expect(literalTildeResult.exitCode, literalTildeResult.stderr.toString()).toBe(0);
		expect(literalTildeResult.stdout.toString()).toBe("");
	});
});

const hasZsh = process.platform !== "win32" && $which("zsh") !== null;

describe.skipIf(!hasZsh)("zsh action helper under _arguments' calling convention", () => {
	it.each([
		["--model", "provider/mo", "provider/model:free"],
		["--models", "provider/plain,provider/mo", "provider/plain,provider/model:free"],
		["--models", "provider/model:free,provider/", "provider/model:free,provider/plain"],
	])(
		"passes the full argument after Tab on %s %s",
		async (flag, prefix, expected) => {
			await using dir = await TempDir.create("omp-zsh-models-");
			// Completion uses command omp, while the shell function captures the arguments after Enter.
			const backend = `#!/bin/sh
printf '%s\\t%s\\n' 'provider/model:free' 'Provider: label' 'provider/plain' 'Other'
`;
			await Bun.write(dir.join("omp"), backend);
			await fs.promises.chmod(dir.join("omp"), 0o755);
			const setup = `autoload -Uz compinit
compinit -i -D
${generateCompletion("zsh", spec)}
omp() { print -rl -- "$@" >args; exit; }
zle-line-init() { zle -U $'omp ${flag} ${prefix}\\t\\n'; }
zle -N zle-line-init
`;
			await Bun.write(dir.join(".zshrc"), setup);
			await using terminal = new Bun.Terminal({});
			const shell = Bun.spawn(["zsh", "-di"], {
				cwd: dir.path(),
				env: { HOME: dir.path(), PATH: `${dir.path()}:${process.env.PATH}`, TERM: "xterm" },
				terminal,
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			expect(await shell.exited).toBe(0);
			expect(await Bun.file(dir.join("args")).text()).toBe(`${flag}\n${expected}\n`);
		},
		15_000,
	);

	it("reads the completion kind past the compadd options zsh prepends", async () => {
		const script = generateCompletion("zsh", spec);
		const start = script.indexOf("_omp_call() {");
		expect(start).toBeGreaterThanOrEqual(0);
		const fn = script.slice(start, script.indexOf("\n}\n", start) + 3);

		await using dir = await TempDir.create("omp-zsh-action-");
		// `command omp` bypasses shell functions, so the stub must be an executable on PATH.
		fs.writeFileSync(dir.join("omp"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir.join("argv.log")}"\n`, {
			mode: 0o755,
		});
		// _describe only exists inside a completion context.
		await Bun.write(dir.join("harness.zsh"), `_describe() { :; }\n${fn}\n_omp_call -n -J -default- sessions\n`);

		const result = Bun.spawnSync(["zsh", "-f", dir.join("harness.zsh")], {
			cwd: dir.path(),
			env: { ...process.env, PATH: `${dir.path()}:${process.env.PATH}` },
		});
		expect(result.exitCode).toBe(0);
		const argv = fs.existsSync(dir.join("argv.log")) ? fs.readFileSync(dir.join("argv.log"), "utf8") : "";
		// zsh calls `fn <compadd options> <expl> <kind>`; valueless flags and option/value pairs precede the kind.
		expect(argv).toContain("__complete sessions --");
		expect(argv).not.toContain("__complete -n");
	});

	it("allows absolute and tilde-home prefixes in _omp_absolute_files", async () => {
		const script = generateCompletion("zsh", spec);
		const start = script.indexOf("_omp_absolute_files() {");
		expect(start).toBeGreaterThanOrEqual(0);
		const fn = script.slice(start, script.indexOf("\n}\n", start) + 3);

		await using dir = await TempDir.create("omp-zsh-absolute-");
		const harness = `${fn}
_files() { printf 'CALL:%s\\n' "$PREFIX"; }
for PREFIX in "$@"; do
	_omp_absolute_files
done
`;
		const prefixes = ["/abs/ext", "~", "~/ext", "~user/ext", "relative", "~rel.ts", ""];
		const result = Bun.spawnSync(["zsh", "-f", "-c", harness, "zsh", ...prefixes], { cwd: dir.path() });
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(result.stdout.toString()).toBe(["/abs/ext", "~", "~/ext", "~user/ext"].map(p => `CALL:${p}\n`).join(""));
	});
});

describe("buildSpec", () => {
	const config = (commands: Array<[string, Partial<CommandCtor>]>): CliConfig => ({
		bin: "omp",
		version: "0",
		commands: new Map(commands.map(([name, props]) => [name, props as unknown as CommandCtor])),
	});

	it("lifts the root command's flags and excludes root + hidden from subcommands", () => {
		const result = buildSpec(
			config([
				["launch", { hidden: true, flags: { model: { kind: "string" } }, args: {} }],
				["__complete", { hidden: true, flags: {}, args: {} }],
				["config", { description: "Cfg", flags: { json: { kind: "boolean" } }, args: {} }],
			]),
			"launch",
			new Map([["config", ["c"]]]),
		);

		expect(result.root.flags.map(f => f.name)).toContain("model");
		expect(result.commands.map(c => [c.name, c.aliases])).toEqual([["config", ["c"]]]);
	});

	it("classifies flag value sources from descriptor metadata", () => {
		const flags = {
			model: { kind: "string" },
			thinking: { kind: "string", options: ["low", "high"] },
			"no-tools": { kind: "boolean" },
			"session-dir": { kind: "string" },
		} as const;
		const { root } = buildSpec(config([["launch", { hidden: true, flags, args: {} }]]), "launch", new Map());
		expect(Object.fromEntries(root.flags.map(f => [f.name, f.value.kind]))).toMatchObject({
			model: "models",
			thinking: "enum",
			"no-tools": "flag",
			"session-dir": "dir",
		});
	});
});

it("live zsh completion reflects the registered commands and flags", async () => {
	const stdout = await generateLiveCompletion("zsh");
	// Flags with a short char render as `{-r,--resume}`; long-only ones use the bracket form.
	for (const longFlag of ["--model", "--thinking", "--mode", "--approval-mode", "--tools", "--no-tools"]) {
		expect(stdout).toContain(`${longFlag}[`);
	}
	for (const fragment of [
		"{-r,--resume}",
		":value:(off minimal low medium high xhigh max persistent auto)",
		":value:(always-ask always-ask-cached write yolo)",
		"_omp_cmd_commit",
		"'completions:",
		"_omp_call models",
		"_omp_call sessions",
		"command omp __complete $kind",
	]) {
		expect(stdout).toContain(fragment);
	}
	// Hidden/default commands must not surface as completable subcommands.
	expect(stdout).not.toContain("_omp_cmd_launch");
	expect(stdout).not.toContain("_omp_cmd___complete");
}, 30_000);

it("live completions expose every launch flag and its dynamic values", async () => {
	const bash = await generateLiveCompletion("bash");
	const zsh = await generateLiveCompletion("zsh");
	const fish = await generateLiveCompletion("fish");
	for (const name of [
		"fork",
		"session",
		"plugin-dir",
		"trusted-extension",
		"provider-session-id",
		"prompt-cache-key",
	]) {
		expect(bash).toContain(`--${name})`);
		expect(zsh).toContain(`--${name}[`);
		expect(fish).toContain(`-l ${name} `);
	}

	for (const name of ["fork", "session"]) {
		expect(bash).toContain(`--${name})\n\t\t\tCOMPREPLY=( $(compgen -W "$(command omp __complete sessions`);
		const zshLine = zsh.split("\n").find(line => line.includes(`--${name}[`));
		expect(zshLine).toContain(":session:_omp_call sessions");
		const fishLine = fish.split("\n").find(line => line.includes(`-l ${name} `));
		expect(fishLine).toContain("-x");
		expect(fishLine).toContain("command omp __complete sessions");
	}

	expect(bash).toContain("--plugin-dir)\n\t\t\t_omp_path -d; return 0");
	const zshDir = zsh.split("\n").find(line => line.includes("--plugin-dir["));
	expect(zshDir).toContain(":dir:_files -/");
	const fishDir = fish.split("\n").find(line => line.includes("-l plugin-dir "));
	expect(fishDir).toContain("__fish_complete_directories");
	expect(bash).toContain("--trusted-extension)\n\t\t\t_omp_path -f absolute; return 0");
	const zshTrusted = zsh.split("\n").find(line => line.includes("--trusted-extension["));
	expect(zshTrusted).toContain(":file:_omp_absolute_files");
	const fishTrusted = fish.split("\n").find(line => line.includes("-l trusted-extension "));
	expect(fishTrusted).toContain("-r -f -a");
	expect(fishTrusted).toContain("__fish_complete_path");
	expect(fishTrusted).toContain('string match -r -e "^(/|~[^/]*/)"');
}, 30_000);
