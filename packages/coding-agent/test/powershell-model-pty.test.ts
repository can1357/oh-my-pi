import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { POWERSHELL_ENV_JOURNAL_VARIABLE } from "@oh-my-pi/pi-coding-agent/exec/powershell-environment";
import { cfgPowerShellPatterns } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	assertPowerShellOperatorPolicy,
	PowerShellSessionState,
} from "@oh-my-pi/pi-coding-agent/session/powershell-runner";
import { PowerShellTool } from "@oh-my-pi/pi-coding-agent/tools/powershell";
import { ensureTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { createRoot, type UiNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { extensionTheme } from "../src/ui/extensions/render-output";
import { keyEvent } from "./helpers/input-harness";
import { resultText, toolSession } from "./helpers/Ucodingagen5";

type InteractiveUi = Pick<NonNullable<AgentToolContext["ui"]>, "custom">;

/** A UI whose `custom()` builds the console view on a headless 100×30 host and resolves with its result. */
function headlessUi(onView?: (view: UiNode) => void, onCreate?: () => void): InteractiveUi {
	const custom: InteractiveUi["custom"] = async <T>(factory: ExtensionCustomFactory<T>): Promise<T> => {
		onCreate?.();
		const { promise, resolve } = Promise.withResolvers<T>();
		const host: ExtensionUiHost = {
			requestRender() {},
			size: () => ({ columns: 100, rows: 30 }),
			suspend: run => run(),
		};
		ensureTheme();
		const view = await createRoot(() =>
			factory(host, extensionTheme(currentTheme()), KeybindingsManager.inMemory(), resolve),
		);
		if (view && typeof view === "object" && "kind" in view) onView?.(view);
		return promise;
	};
	return { custom };
}

function psSingleQuoted(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function expectSameDirectory(actual: string | undefined, expected: string): Promise<void> {
	expect(actual).toBeDefined();
	const [actualRealPath, expectedRealPath] = await Promise.all([fs.realpath(actual!), fs.realpath(expected)]);
	expect(path.resolve(actualRealPath).toLowerCase()).toBe(path.resolve(expectedRealPath).toLowerCase());
}

async function waitForConsoleView(view: () => UiNode | undefined): Promise<UiNode> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const current = view();
		if (current) return current;
		if (Date.now() > deadline) throw new Error("expected the PowerShell PTY console view");
		await Bun.sleep(10);
	}
}

const ptyAvailable = process.platform === "win32" && Bun.env.PI_NO_PTY !== "1";

describe.skipIf(process.platform !== "win32")("PowerShell operator policy", () => {
	it.each([
		{
			kind: "deny pattern",
			overrides: { "bash.patterns": [{ match: "rm -rf *", approval: "deny" }] },
		},
		{
			kind: "prompt pattern",
			overrides: { "bash.patterns": [{ match: "git push *", approval: "prompt" }] },
		},
		{ kind: "git guard", overrides: { "bash.gitGuard": true } },
	])("refuses native execution while an inherited operator $kind is active", async ({ overrides }) => {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "allow" }] });
		vi.spyOn(settings, "grantAuthority").mockReturnValue(Settings.isolated(overrides));

		await expect(assertPowerShellOperatorPolicy("Write-Output 'ordinary'", settings)).rejects.toThrow(
			"cannot be enforced for native PowerShell",
		);
	});

	it("leaves native execution open when no restrictive operator bash policy exists", async () => {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "*", approval: "allow" }] });

		await expect(assertPowerShellOperatorPolicy("Write-Output 'ordinary'", settings)).resolves.toBeUndefined();
	});

	it("blocks a decoded canonical nested literal even when the outer invocation is dynamic", async () => {
		const settings = Settings.isolated({ "powershell.patterns": ["git status"] });

		await expect(assertPowerShellOperatorPolicy(`Write-Output "$(GiT 'status')"`, settings)).rejects.toThrow(
			"powershell pattern from powershell.patterns",
		);
	});

	it("matches raw invocation syntax inside a multi-statement command", async () => {
		const settings = Settings.isolated({ "powershell.patterns": ["Write-Output 'raw marker'"] });

		await expect(
			assertPowerShellOperatorPolicy("Write-Output 'ordinary'; Write-Output 'raw marker'", settings),
		).rejects.toThrow("powershell pattern from powershell.patterns");
	});

	it("allows a fully static command that matches no operator powershell.patterns", async () => {
		const settings = Settings.isolated({ "powershell.patterns": ["remove-item *"] });

		await expect(assertPowerShellOperatorPolicy("Write-Output 'ordinary'", settings)).resolves.toBeUndefined();
	});

	it.each([
		{ kind: "dynamic command", command: "$name = 'git'; & $name status" },
		{ kind: "unresolved literal", command: "Write-Output 1.5" },
		{ kind: "parse error", command: 'Write-Output "unterminated' },
	])("refuses a $kind while powershell.patterns is active", async ({ command }) => {
		const settings = Settings.isolated({ "powershell.patterns": ["remove-item *"] });

		await expect(assertPowerShellOperatorPolicy(command, settings)).rejects.toThrow("not statically covered");
	});

	it("refuses a truncated invocation analysis while powershell.patterns is active", async () => {
		const settings = Settings.isolated({ "powershell.patterns": ["remove-item *"] });
		const command = Array.from({ length: 300 }, (_, index) => `Write-Output item${index}`).join(";");

		await expect(assertPowerShellOperatorPolicy(command, settings)).rejects.toThrow("not statically covered");
	}, 20_000);

	it("ignores powershell.patterns supplied by project settings", async () => {
		const tempDir = TempDir.createSync("omp-powershell-operator-policy-");
		try {
			const projectConfigDir = path.join(tempDir.path(), ".omp");
			await fs.mkdir(projectConfigDir, { recursive: true });
			await Bun.write(path.join(projectConfigDir, "config.yml"), "powershell:\n  patterns:\n    - git status\n");
			const settings = await Settings.loadIsolated({
				cwd: tempDir.path(),
				agentDir: tempDir.join("agent"),
				inMemory: true,
			});

			expect(cfgPowerShellPatterns.get(settings)).toContain("git status");
			await expect(assertPowerShellOperatorPolicy("GiT status", settings)).resolves.toBeUndefined();
		} finally {
			tempDir.removeSync();
		}
	});
});

describe.skipIf(process.platform !== "win32")("PowerShell informative exit handling", () => {
	let tempDir: TempDir;

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-powershell-informative-exit-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	it("reports a real findstr.exe no-match as an informative result with its actual exit code", async () => {
		const haystack = tempDir.join("haystack.txt");
		await Bun.write(haystack, "alpha\nbeta\n");
		const tool = new PowerShellTool(toolSession(tempDir.path(), { settings: Settings.isolated() }));

		const result = await tool.execute("findstr-no-match", {
			command: `findstr.exe /c:missing ${psSingleQuoted(haystack)}`,
			timeout: 10,
		});

		const text = resultText(result);
		expect(result.isError ?? false, text).toBe(false);
		expect(result.details?.exitCode, text).toBe(1);
		expect(text).toContain("No matches found");
		expect(text).toContain("[exit code 1]");
		expect(text).not.toContain("(no output, exit code 0)");
	}, 20_000);

	it("keeps an explicit exit 1 a failure", async () => {
		const tool = new PowerShellTool(toolSession(tempDir.path(), { settings: Settings.isolated() }));

		const result = await tool.execute("explicit-exit", { command: "exit 1", timeout: 10 });

		const text = resultText(result);
		expect(result.isError ?? false, text).toBe(true);
		expect(result.details?.exitCode, text).toBe(1);
		expect(text).toContain("[exit code 1]");
		expect(text).not.toContain("No matches found");
	}, 20_000);

	it("reports ambiguous native failures without mislabeling them as an informative exit", async () => {
		const haystack = tempDir.join("haystack.txt");
		await Bun.write(haystack, "alpha\nbeta\n");
		const redirect = tempDir.join("findstr.out");
		const tool = new PowerShellTool(toolSession(tempDir.path(), { settings: Settings.isolated() }));
		const cases = [
			{ command: `findstr.exe /c:missing ${psSingleQuoted(haystack)} | Out-Null`, exitCode: 1 },
			{ command: `& findstr.exe /c:missing ${psSingleQuoted(haystack)}`, exitCode: 1 },
			{ command: `findstr.exe /c:missing ${psSingleQuoted(haystack)} > ${psSingleQuoted(redirect)}`, exitCode: 1 },
			{
				command: `$commandName = 'findstr.exe'; & $commandName /c:missing ${psSingleQuoted(haystack)}`,
				exitCode: 1,
			},
			{ command: `findstr.exe /c:missing ${psSingleQuoted(haystack)}; exit 0`, exitCode: undefined },
		];

		for (const [index, { command, exitCode }] of cases.entries()) {
			const result = await tool.execute(`ambiguous-exit-${index}`, { command, timeout: 10 });
			const text = resultText(result);
			expect(result.isError ?? false, `${command}\n${text}`).toBe(exitCode !== undefined);
			expect(result.details?.exitCode, `${command}\n${text}`).toBe(exitCode);
			expect(text).not.toContain("No matches found");
		}
	}, 40_000);
});

describe.skipIf(!ptyAvailable)("PowerShell model PTY execution", () => {
	let tempDir: TempDir;

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-powershell-model-pty-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	it("runs an opt-in command on a native PowerShell PTY with real input and snapshot cwd semantics", async () => {
		const moved = tempDir.join("moved");
		await fs.mkdir(moved, { recursive: true });
		const session = toolSession(tempDir.path(), {
			hasUI: true,
			settings: Settings.isolated(),
		});
		const tool = new PowerShellTool(session);
		let view: UiNode | undefined;
		const command = [
			"$line = [Console]::In.ReadLine()",
			`Set-Location ${psSingleQuoted(moved)}`,
			"Set-OmpEnvironment -Name OMP_MODEL_PTY_TEST -Value $line",
			'[Console]::Out.WriteLine("pty-input=" + $line)',
		].join("\n");

		const running = tool.execute("pty-input", { command, pty: true, timeout: 20 }, undefined, undefined, {
			hasUI: true,
			ui: headlessUi(node => {
				view = node;
			}),
		} as unknown as AgentToolContext);
		const consoleView = await waitForConsoleView(() => view);
		for (const key of ["h", "i", "enter"]) expect(consoleView.handlers.onKey?.(keyEvent(key))).toBe(true);

		const result = await running;
		expect(resultText(result)).toContain("pty-input=hi");

		const probe = await tool.execute("after-pty", {
			command: "[Console]::Out.WriteLine((Get-Location).Path)\n[Console]::Out.WriteLine($env:OMP_MODEL_PTY_TEST)",
			timeout: 10,
		});
		const probeLines = resultText(probe).split(/\r?\n/);
		await expectSameDirectory(probeLines[0], tempDir.path());
		expect(probeLines).toContain("hi");
	}, 30_000);

	it("prepares an interactive launch snapshot with a scoped journal environment and trusted prelude", async () => {
		const settings = Settings.isolated();
		vi.spyOn(settings, "getShellConfig").mockReturnValue({
			shell: "powershell",
			args: [],
			env: {},
			prefix: undefined,
		});
		const state = new PowerShellSessionState({
			cwd: tempDir.path(),
			approvedRoots: () => [tempDir.path()],
			settings,
		});
		const inheritedName = "OMP_MODEL_PTY_INHERITED_TEST";
		const inheritedBefore = Bun.env[inheritedName];
		Bun.env[inheritedName] = "inherited";
		try {
			const snapshot = await state.prepareInteractiveLaunch("Write-Output 'snapshot'", {
				env: { OMP_MODEL_PTY_SNAPSHOT: "scoped" },
			});
			try {
				expect(snapshot.executable).toBe(snapshot.launch.argv[0]);
				expect(snapshot.launch.argv).not.toContain("-NonInteractive");
				await expectSameDirectory(snapshot.cwd, tempDir.path());
				expect(snapshot.launch.cwd).toBe(snapshot.cwd);
				expect(snapshot.launch.env.OMP_MODEL_PTY_SNAPSHOT).toBe("scoped");
				expect(snapshot.launch.env[inheritedName]).toBeUndefined();
				expect(snapshot.launch.env[POWERSHELL_ENV_JOURNAL_VARIABLE]).toEndWith("environment.jsonl");
				const preludePath = path.join(path.dirname(snapshot.launch.metadataPath), "trusted-prelude.ps1data");
				expect(await Bun.file(preludePath).text()).toContain("function Set-OmpEnvironment");
			} finally {
				await snapshot.launch.dispose();
			}
		} finally {
			if (inheritedBefore === undefined) delete Bun.env[inheritedName];
			else Bun.env[inheritedName] = inheritedBefore;
			await state.dispose();
		}
	});

	it("applies operator policy before the interactive UI can create a PTY", async () => {
		const settings = Settings.isolated({
			"bash.patterns": [{ match: "*blocked-marker*", approval: "deny" }],
		});
		const session = toolSession(tempDir.path(), { hasUI: true, settings });
		const tool = new PowerShellTool(session);
		let customCalls = 0;

		await expect(
			tool.execute("blocked", { command: "Write-Output 'blocked-marker'", pty: true }, undefined, undefined, {
				hasUI: true,
				ui: headlessUi(undefined, () => {
					customCalls++;
				}),
			} as unknown as AgentToolContext),
		).rejects.toThrow("PowerShell command blocked by bash pattern");
		expect(customCalls).toBe(0);
	}, 20_000);

	it("reports PTY unavailability instead of silently using the ordinary path", async () => {
		const tool = new PowerShellTool(toolSession(tempDir.path(), { settings: Settings.isolated() }));

		const result = await tool.execute("fallback", {
			command: "[Console]::Out.WriteLine('ordinary-powershell')",
			pty: true,
			timeout: 10,
		});

		const text = resultText(result);
		expect(text).toContain("ordinary-powershell");
		expect(text).toContain("[pty unavailable; ran without]");
	}, 20_000);
});
