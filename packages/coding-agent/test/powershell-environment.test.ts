import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import {
	applyPowerShellEnvironmentRecords,
	createPowerShellEnvironmentJournal,
	parseClaudeEnvironmentFile,
	parsePowerShellEnvironmentJsonl,
	POWERSHELL_ENV_JOURNAL_VARIABLE,
} from "../src/exec/powershell-environment";
import type { PowerShellEnvironmentJournal } from "../src/exec/powershell-environment";

interface PowerShellSpec {
	readonly edition: string;
	readonly executable: string;
	readonly majorVersion: number;
}

interface PowerShellResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

const POWER_SHELLS: readonly PowerShellSpec[] = [
	{ edition: "pwsh 7", executable: "pwsh", majorVersion: 7 },
	{ edition: "powershell 5.1", executable: "powershell", majorVersion: 5 },
];

function encodePowerShellCommand(script: string): string {
	return Buffer.from(script, "utf16le").toString("base64");
}

function inheritedEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) env[name] = value;
	}
	return { ...env, ...extra };
}

function powerShellUtf8Expression(value: string): string {
	const encoded = Buffer.from(value, "utf8").toString("base64");
	return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}'))`;
}

function writeEnvValueScript(name: string): string {
	return `if ($null -eq $env:${name}) { [Console]::WriteLine('<absent>') } else { [Console]::WriteLine([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$env:${name}))) }`;
}

function decodeEnvValueOutput(stdout: string): string | null {
	const encoded = stdout.trim();
	if (encoded === "<absent>") return null;
	return Buffer.from(encoded, "base64").toString("utf8");
}

function journalCommand(journal: PowerShellEnvironmentJournal, shell: PowerShellSpec, body: string): string {
	return `$ProgressPreference = 'SilentlyContinue'\nif ($PSVersionTable.PSVersion.Major -ne ${shell.majorVersion}) { throw 'unexpected PowerShell edition' }\n${journal.script}\n${body}\n`;
}

async function runPowerShell(
	shell: PowerShellSpec,
	script: string,
	env: Record<string, string>,
): Promise<PowerShellResult> {
	const child = Bun.spawn(
		[shell.executable, "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(script)],
		{ env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

function expectPowerShellSuccess(result: PowerShellResult): void {
	expect(result.stderr).toBe("");
	expect(result.exitCode).toBe(0);
}

async function waitForJournalText(journalPath: string, needle: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const text = await Bun.file(journalPath).text();
		if (text.includes(needle)) return;
		if (Date.now() >= deadline) throw new Error("timed out waiting for the PowerShell environment commit");
		await Bun.sleep(10);
	}
}

describe("PowerShell environment journal data", () => {
	it("accepts independently valid hook JSONL lines and rejects malformed lines without exposing values", () => {
		const secret = "secret-value-with-newline";
		const input = `${[
			JSON.stringify({ v: 1, op: "set", name: "VALID", value: "one" }),
			"not json",
			"",
			JSON.stringify({ v: 1, op: "set", name: POWERSHELL_ENV_JOURNAL_VARIABLE, value: secret }),
			JSON.stringify({ v: 1, op: "set", name: "NUL_TARGET", value: `prefix\0${secret}` }),
			JSON.stringify({ v: 1, op: "set", name: "VALID_UNICODE", value: "\u96ea\u732b\n\u8def\u5f84" }),
		].join("\n")}\n`;

		const parsed = parsePowerShellEnvironmentJsonl(input);

		expect(parsed.records).toEqual([
			{ v: 1, op: "set", name: "VALID", value: "one" },
			{ v: 1, op: "set", name: "VALID_UNICODE", value: "\u96ea\u732b\n\u8def\u5f84" },
		]);
		expect(parsed.issues.map(issue => issue.line)).toEqual([2, 3, 4, 5]);
		expect(parsed.issues.map(issue => issue.reason).join("\n")).not.toContain(secret);
	});

	it("applies records after inherited values using Windows case-insensitive keys", () => {
		const env = applyPowerShellEnvironmentRecords(
			{
				INHERITED_MASK: "inherited",
				MIXED_case: "inherited",
				PATH: String.raw`C:\Windows\System32`,
			},
			[
				{ v: 1, op: "remove", name: "inherited_mask" },
				{ v: 1, op: "set", name: "mixed_CASE", value: "overlay" },
				{ v: 1, op: "set", name: "UNICODE_", value: "line one\nline two" },
			],
		);

		expect(Object.keys(env).filter(name => name.toUpperCase() === "INHERITED_MASK")).toEqual([]);
		expect(Object.keys(env).filter(name => name.toUpperCase() === "MIXED_CASE")).toEqual(["mixed_CASE"]);
		expect(env.mixed_CASE).toBe("overlay");
		expect(env.UNICODE_).toBe("line one\nline two");
		expect(env.PATH).toBe(String.raw`C:\Windows\System32`);
	});
});

describe("Claude environment file compatibility", () => {
	it("parses documented literal assignments as set records", () => {
		const input = `${[
			"",
			" \t ",
			"# session environment",
			"   # indented comments are inert",
			"PLAIN=alpha",
			"export QUOTED='unicode 雪猫 and spaces'",
			`declare -x MIXED=plain" quoted 雪猫"' and spaces'`,
			"export EMPTY=",
			"export PUNCTUAL=letters123_@abc%def+ghi=jkl:mno,pqr.stu/vwx-y",
		].join("\r\n")}\r\n`;

		expect(parseClaudeEnvironmentFile(input)).toEqual([
			{ v: 1, op: "set", name: "PLAIN", value: "alpha" },
			{ v: 1, op: "set", name: "QUOTED", value: "unicode 雪猫 and spaces" },
			{ v: 1, op: "set", name: "MIXED", value: "plain quoted 雪猫 and spaces" },
			{ v: 1, op: "set", name: "EMPTY", value: "" },
			{ v: 1, op: "set", name: "PUNCTUAL", value: "letters123_@abc%def+ghi=jkl:mno,pqr.stu/vwx-y" },
		]);
	});

	it("preserves ordinary double-quoted backslashes and decodes Bash's literal escapes", () => {
		const input = [
			'export ESCAPED="dollar \\$ backtick \\` quote \\" slash \\\\"',
			'export BACKSLASHED="plain\\ntext"',
		].join("\n");

		expect(parseClaudeEnvironmentFile(input)).toEqual([
			{ v: 1, op: "set", name: "ESCAPED", value: 'dollar $ backtick ` quote " slash \\' },
			{ v: 1, op: "set", name: "BACKSLASHED", value: "plain\\ntext" },
		]);
	});

	it.each([
		["unescaped variable expansion", 'export PATH="$PATH:./node_modules/.bin"'],
		["command substitution", "export OUT=$(id)"],
		["backtick command substitution", "export OUT=`id`"],
		["shell code", "source ./setup"],
		["ANSI-C quoting", "export OUT=$'slash\\n'"],
		["a second assignment", "export OUT=ok OTHER=bad"],
		["an inline comment", "export OUT=ok # trailing"],
		["an unterminated quote", "export OUT='unterminated"],
		["leading whitespace before an assignment", " export OUT=ok"],
	])("rejects %s", (_label, line) => {
		expect(() => parseClaudeEnvironmentFile(line)).toThrow("Invalid Claude environment file line 1");
	});

	it("fails closed on one invalid nonempty line without exposing rejected content", () => {
		const secret = "dynamic-secret-never-logged";
		const input = ["export VALID=ok", `export INVALID="${secret}$HOME"`, "export AFTER=ok"].join("\n");

		let message = "";
		try {
			parseClaudeEnvironmentFile(input);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}

		expect(message).toContain("line 2");
		expect(message).not.toContain(secret);
	});

	it.each([
		["a policy control", "export claude_env_file=ok"],
		["session metadata", "export OMP_POWERSHELL_ENV_JOURNAL=ok"],
		["a NUL value", "export NUL='before\0after'"],
		["a non-identifier name", "export 9KEY=ok"],
	])("rejects %s", (_label, line) => {
		expect(() => parseClaudeEnvironmentFile(line)).toThrow("Invalid Claude environment file line 1");
	});

	it("rejects names and values beyond the Windows size bound", () => {
		expect(() => parseClaudeEnvironmentFile(`export TOO_LARGE='${"x".repeat(32768)}'`)).toThrow("size limit");
		expect(() => parseClaudeEnvironmentFile(`export ${"N".repeat(32768)}=ok`)).toThrow("size limit");
	});
});

describe.skipIf(process.platform !== "win32")("PowerShell environment journal on Windows", () => {
	for (const shell of POWER_SHELLS) {
		it(`persists sets and removals across separate ${shell.edition} invocations with literal Unicode values`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const name = "OMP_PSJ_ROUNDTRIP";
			const first = "first value";
			const complex = "line one\nline two \u96ea\u732b " + String.raw`C:\Temp\path with spaces\file.txt`;

			let result = await runPowerShell(
				shell,
				journalCommand(
					journal,
					shell,
					`$value = ${powerShellUtf8Expression(first)}\nSet-OmpEnvironment -Name ${name} -Value $value`,
				),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript(name)),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBe(first);

			result = await runPowerShell(
				shell,
				journalCommand(
					journal,
					shell,
					`$value = ${powerShellUtf8Expression(complex)}\nSet-OmpEnvironment -Name omp_psj_roundtrip -Value $value`,
				),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript(name)),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBe(complex);

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, "Remove-OmpEnvironment -Name OmP_PsJ_RoundTrip"),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript(name)),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBeNull();

			const persisted = parsePowerShellEnvironmentJsonl(await Bun.file(journal.journalPath).text());
			expect(persisted.issues).toEqual([]);
			expect(persisted.records).toEqual([
				{ v: 1, op: "set", name, value: first },
				{ v: 1, op: "set", name: "omp_psj_roundtrip", value: complex },
				{ v: 1, op: "remove", name: "OmP_PsJ_RoundTrip" },
			]);
		}, 30_000);

		it(`never persists ordinary assignments or invalid operations in ${shell.edition}`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const secret = "invalid-secret-value";
			const nulValue = `before\0after`;
			const body = `$secret = ${powerShellUtf8Expression(secret)}
$nul = ${powerShellUtf8Expression(nulValue)}
$messages = @()
try { Set-OmpEnvironment -Name 'BAD=NAME' -Value $secret } catch { $messages += $_.Exception.Message }
try { Set-OmpEnvironment -Name 'NUL_TARGET' -Value $nul } catch { $messages += $_.Exception.Message }
try { Set-OmpEnvironment -Name 'CLAUDE_ENV_FILE' -Value $secret } catch { $messages += $_.Exception.Message }
try { Remove-OmpEnvironment -Name 'C:' } catch { $messages += $_.Exception.Message }
try { Set-OmpEnvironment -Name 'OMP_POWERSHELL_ENV_JOURNAL' -Value $secret } catch { $messages += $_.Exception.Message }
${shell.majorVersion === 5 ? "try { Set-OmpEnvironment -Name 'OMP_PSJ_HOST_LIMIT' -Value ('x' * 32768) } catch { $messages += 'host rejected the oversized variable' }" : ""}
$env:OMP_PSJ_EPHEMERAL = 'ordinary'
[Console]::WriteLine([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]::Join([char]10, $messages))))`;

			const result = await runPowerShell(
				shell,
				journalCommand(journal, shell, body),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);
			const messages = Buffer.from(result.stdout.trim(), "base64").toString("utf8");
			expect(messages).toContain("must not contain an equals sign");
			expect(messages).toContain("must not contain NUL");
			expect(messages).toContain("environment policy control");
			expect(messages).toContain("reserved drive bookkeeping name");
			expect(messages).toContain("reserved for session metadata");
			if (shell.majorVersion === 5) expect(messages).toContain("host rejected the oversized variable");
			expect(messages).not.toContain(secret);
			expect(await Bun.file(journal.journalPath).text()).toBe("");

			const inherited = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript("OMP_PSJ_EPHEMERAL")),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(inherited);
			expect(decodeEnvValueOutput(inherited.stdout)).toBeNull();
		}, 30_000);

		it(`applies the session overlay after inherited values and masks them case-insensitively in ${shell.edition}`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const name = "OMP_PSJ_CASE_OVERLAY";
			const base = inheritedEnv({ [name]: "inherited" });

			let result = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript(name)),
				await journal.childEnv(base),
			);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBe("inherited");

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, "Remove-OmpEnvironment -Name omp_psj_case_overlay"),
				await journal.childEnv(base),
			);
			expectPowerShellSuccess(result);

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript(name)),
				await journal.childEnv(base),
			);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBeNull();

			result = await runPowerShell(
				shell,
				journalCommand(journal, shell, "Set-OmpEnvironment -Name OmP_PsJ_Case_Overlay -Value 'overlay'"),
				await journal.childEnv(base),
			);
			expectPowerShellSuccess(result);

			const overlaidEnv = await journal.childEnv(base);
			result = await runPowerShell(shell, journalCommand(journal, shell, writeEnvValueScript(name)), overlaidEnv);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBe("overlay");
			expect(Object.keys(overlaidEnv).filter(key => key.toUpperCase() === name)).toEqual(["OmP_PsJ_Case_Overlay"]);
			expect(process.env[name]).not.toBe("overlay");
		}, 30_000);

		it(`commits before nonzero exit, crash, or cancellation in ${shell.edition}`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const env = await journal.childEnv(inheritedEnv());

			const nonzero = await runPowerShell(
				shell,
				journalCommand(journal, shell, "Set-OmpEnvironment -Name OMP_PSJ_EXIT -Value 'exit committed'\nexit 7"),
				env,
			);
			expect(nonzero.exitCode).toBe(7);

			const crashed = await runPowerShell(
				shell,
				journalCommand(
					journal,
					shell,
					"Set-OmpEnvironment -Name OMP_PSJ_CRASH -Value 'crash committed'\n[System.Diagnostics.Process]::GetCurrentProcess().Kill()",
				),
				env,
			);
			expect(crashed.exitCode).not.toBe(0);

			const child = Bun.spawn(
				[
					shell.executable,
					"-NoProfile",
					"-NonInteractive",
					"-EncodedCommand",
					encodePowerShellCommand(
						journalCommand(
							journal,
							shell,
							"Set-OmpEnvironment -Name OMP_PSJ_CANCEL -Value 'cancel committed'\nwhile ($true) { Start-Sleep -Milliseconds 100 }",
						),
					),
				],
				{ env, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
			);
			try {
				await waitForJournalText(journal.journalPath, "OMP_PSJ_CANCEL");
			} finally {
				if (child.exitCode === null) child.kill();
				await child.exited;
			}

			const persisted = parsePowerShellEnvironmentJsonl(await Bun.file(journal.journalPath).text());
			expect(persisted.issues).toEqual([]);
			expect(persisted.records).toEqual([
				{ v: 1, op: "set", name: "OMP_PSJ_EXIT", value: "exit committed" },
				{ v: 1, op: "set", name: "OMP_PSJ_CRASH", value: "crash committed" },
				{ v: 1, op: "set", name: "OMP_PSJ_CANCEL", value: "cancel committed" },
			]);
		}, 30_000);

		it(`waits for a previous ${shell.edition} publisher before checking for revocation`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const command = `
$journalPath = $env:OMP_POWERSHELL_ENV_JOURNAL
$previousPath = "$journalPath.replacing"
$publisher = [System.IO.FileStream]::new(
	"$journalPath.lock", [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None
)
try {
	[System.IO.File]::Move($journalPath, $previousPath)
	function Start-Sleep {
		param([int]$Milliseconds)
		if ([System.IO.File]::Exists($previousPath)) {
			[System.IO.File]::Move($previousPath, $journalPath)
			$publisher.Dispose()
		}
		Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds $Milliseconds
	}
	Set-OmpEnvironment -Name OMP_PSJ_REPLACED -Value 'committed after replacement'
} finally {
	$publisher.Dispose()
	if ([System.IO.File]::Exists($previousPath)) { [System.IO.File]::Move($previousPath, $journalPath) }
}`;
			const result = await runPowerShell(
				shell,
				journalCommand(journal, shell, command),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);
			const persisted = parsePowerShellEnvironmentJsonl(await Bun.file(journal.journalPath).text());
			expect(persisted.issues).toEqual([]);
			expect(persisted.records).toEqual([
				{ v: 1, op: "set", name: "OMP_PSJ_REPLACED", value: "committed after replacement" },
			]);
		}, 30_000);

		it(`serializes concurrent ${shell.edition} commits as complete ordered records`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const env = await journal.childEnv(inheritedEnv());
			const values = Array.from({ length: 6 }, (_, index) => `value-${index}-\u96ea`);

			const results = await Promise.all(
				values.map(value =>
					runPowerShell(
						shell,
						journalCommand(
							journal,
							shell,
							`$value = ${powerShellUtf8Expression(value)}\nSet-OmpEnvironment -Name OMP_PSJ_CONCURRENT -Value $value`,
						),
						env,
					),
				),
			);
			for (const result of results) expectPowerShellSuccess(result);

			const persisted = parsePowerShellEnvironmentJsonl(await Bun.file(journal.journalPath).text());
			expect(persisted.issues).toEqual([]);
			expect(persisted.records).toHaveLength(values.length);
			expect(new Set(persisted.records.map(record => (record.op === "set" ? record.value : "")))).toEqual(
				new Set(values),
			);
			const last = persisted.records.at(-1);
			expect(last?.op).toBe("set");

			const result = await runPowerShell(
				shell,
				journalCommand(journal, shell, writeEnvValueScript("OMP_PSJ_CONCURRENT")),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);
			expect(decodeEnvValueOutput(result.stdout)).toBe(last?.op === "set" ? last.value : null);
		}, 30_000);

		it(`keeps committed variables visible while a ${shell.edition} publisher replaces the journal`, async () => {
			await using journal = await createPowerShellEnvironmentJournal({
				initialJsonl: JSON.stringify({ v: 1, op: "set", name: "OMP_PSJ_READER", value: "previous commit" }),
			});
			const command = `
$journalPath = $env:OMP_POWERSHELL_ENV_JOURNAL
$previousPath = "$journalPath.replacing"
$publisher = [System.IO.FileStream]::new(
	"$journalPath.lock", [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None
)
try {
	[System.IO.File]::Move($journalPath, $previousPath)
	[Console]::WriteLine('ready')
	$null = [Console]::In.ReadToEnd()
} finally {
	if ([System.IO.File]::Exists($previousPath)) { [System.IO.File]::Move($previousPath, $journalPath) }
	$publisher.Dispose()
}`;
			const publisher = Bun.spawn(
				[shell.executable, "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(command)],
				{
					env: await journal.childEnv(inheritedEnv()),
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10_000,
				},
			);
			const reader = publisher.stdout.getReader();
			const stderr = new Response(publisher.stderr).text();
			let stdinClosed = false;
			try {
				const ready = await reader.read();
				expect(new TextDecoder().decode(ready.value)).toContain("ready");
				const snapshot = journal.snapshot(inheritedEnv());
				try {
					expect(await Promise.race([snapshot.then(() => "read"), Bun.sleep(50).then(() => "waiting")])).toBe(
						"waiting",
					);
				} finally {
					publisher.stdin.end();
					stdinClosed = true;
				}
				expect((await snapshot).env.OMP_PSJ_READER).toBe("previous commit");
			} finally {
				reader.releaseLock();
				if (!stdinClosed) publisher.stdin.end();
				await publisher.exited;
			}
			expect(publisher.exitCode).toBe(0);
			expect(await stderr).toBe("");
		}, 30_000);

		it(`accepts empty values in ${shell.edition} journals`, async () => {
			await using journal = await createPowerShellEnvironmentJournal();
			const result = await runPowerShell(
				shell,
				journalCommand(journal, shell, "Set-OmpEnvironment -Name OMP_PSJ_EMPTY -Value ''"),
				await journal.childEnv(inheritedEnv()),
			);
			expectPowerShellSuccess(result);

			const persisted = parsePowerShellEnvironmentJsonl(await Bun.file(journal.journalPath).text());
			expect(persisted.issues).toEqual([]);
			expect(persisted.records).toEqual([{ v: 1, op: "set", name: "OMP_PSJ_EMPTY", value: "" }]);
			const snapshot = await journal.snapshot(inheritedEnv());
			expect(snapshot.env.OMP_PSJ_EMPTY).toBe("");
		}, 30_000);
	}

	it("accepts one-session hook JSONL initialization as independently valid records", async () => {
		const initialJsonl = `${[
			JSON.stringify({ v: 1, op: "set", name: "OMP_PSJ_HOOK", value: "initialized" }),
			"not json",
			JSON.stringify({ v: 1, op: "remove", name: "OMP_PSJ_HOOK_INHERITED" }),
			JSON.stringify({ v: 1, op: "set", name: POWERSHELL_ENV_JOURNAL_VARIABLE, value: " attacker controlled " }),
			JSON.stringify({ v: 1, op: "set", name: "OMP_PSJ_HOOK_UNICODE", value: "\u96ea\u732b\n\u8def\u5f84" }),
		].join("\n")}\n`;

		await using journal = await createPowerShellEnvironmentJournal({ initialJsonl });
		expect(journal.initialization.records).toEqual([
			{ v: 1, op: "set", name: "OMP_PSJ_HOOK", value: "initialized" },
			{ v: 1, op: "remove", name: "OMP_PSJ_HOOK_INHERITED" },
			{ v: 1, op: "set", name: "OMP_PSJ_HOOK_UNICODE", value: "\u96ea\u732b\n\u8def\u5f84" },
		]);
		expect(journal.initialization.issues.map(issue => issue.line)).toEqual([2, 4]);
		expect(parsePowerShellEnvironmentJsonl(await Bun.file(journal.journalPath).text()).records).toEqual(
			journal.initialization.records,
		);

		const snapshot = await journal.snapshot({ OMP_PSJ_HOOK_INHERITED: "inherited" });
		expect(snapshot.env.OMP_PSJ_HOOK).toBe("initialized");
		expect(snapshot.env.OMP_PSJ_HOOK_UNICODE).toBe("\u96ea\u732b\n\u8def\u5f84");
		expect(snapshot.env.OMP_PSJ_HOOK_INHERITED).toBeUndefined();
		const childEnv = await journal.childEnv({ OMP_PSJ_HOOK_INHERITED: "inherited" });
		expect(childEnv[POWERSHELL_ENV_JOURNAL_VARIABLE]).toBe(journal.journalPath);
	});

	it("isolates live sessions and revokes an overlay when its journal is deleted", async () => {
		await using first = await createPowerShellEnvironmentJournal({
			initialJsonl: `${JSON.stringify({ v: 1, op: "set", name: "OMP_PSJ_ISOLATED", value: "first" })}\n`,
		});
		await using second = await createPowerShellEnvironmentJournal();
		expect(first.directory).not.toBe(second.directory);
		expect((await first.snapshot({})).env.OMP_PSJ_ISOLATED).toBe("first");
		expect((await second.snapshot({})).env.OMP_PSJ_ISOLATED).toBeUndefined();

		await fs.unlink(first.journalPath);
		const revoked = await first.snapshot({});
		expect(revoked.journalExists).toBe(false);
		expect(revoked.records).toEqual([]);
		expect(revoked.env.OMP_PSJ_ISOLATED).toBeUndefined();
		expect(await Bun.file(second.journalPath).exists()).toBe(true);
	});
});
